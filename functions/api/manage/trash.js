import { getDatabase } from '../../utils/databaseAdapter.js';
import { batchAddFilesToIndex, batchRemoveFilesFromIndex, readIndex } from '../../utils/indexManager.js';
import { fetchUploadConfig } from '../../utils/sysConfig.js';
import { getExpiresAt, isExpired, isMissingRecord } from '../../utils/fileExpiryHelpers.js';
import { buildExpiryMarkerKey } from '../../utils/database/kv/expiry.js';
import {
    buildTrashedMetadata,
    isTrashed,
    normalizeTrashRetentionDays,
    restoreTrashedMetadata,
} from '../../utils/fileOrganization.js';
import { purgeCFCacheBatch, purgePublicFileListCache, purgeRandomFileListCache } from '../../utils/purgeCache.js';
import { deleteFile } from './delete/[[path]].js';

const MAX_TRASH_BATCH = 15;
const MAX_PERMANENT_BATCH = 5;

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    const { request } = context;
    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method === 'GET') {
        return getTrashSummary(context);
    }
    if (request.method !== 'POST') {
        return jsonResponse({ success: false, error: 'Method not allowed' }, 405);
    }

    try {
        const payload = await request.json();
        const action = payload?.action;
        const fileIds = normalizeFileIds(payload?.fileIds);
        if (!['trash', 'restore', 'delete'].includes(action)) {
            return jsonResponse({ success: false, error: 'action must be trash, restore or delete' }, 400);
        }
        if (fileIds.length === 0) {
            return jsonResponse({ success: false, error: 'fileIds is required' }, 400);
        }
        const maxBatch = action === 'delete' ? MAX_PERMANENT_BATCH : MAX_TRASH_BATCH;
        if (fileIds.length > maxBatch) {
            return jsonResponse({ success: false, error: `At most ${maxBatch} files are allowed per request` }, 400);
        }

        if (action === 'delete') {
            return permanentDeleteFiles(context, fileIds);
        }
        if (action === 'trash') {
            return trashFiles(context, fileIds);
        }
        return restoreFiles(context, fileIds);
    } catch (error) {
        console.error('Trash API failed:', error);
        return jsonResponse({ success: false, error: error.message || 'Trash operation failed' }, 500);
    }
}

async function getTrashSummary(context) {
    try {
        const [result, uploadConfig] = await Promise.all([
            readIndex(context, { trash: true, count: -1, includeSubdirFiles: true }),
            fetchUploadConfig(context.env),
        ]);
        const files = result.files || [];
        const totalBytes = files.reduce((sum, file) => sum + getSizeBytes(file.metadata), 0);
        return jsonResponse({
            success: true,
            count: files.length,
            totalBytes,
            retentionDays: normalizeTrashRetentionDays(uploadConfig.trashRetentionDays),
        });
    } catch (error) {
        return jsonResponse({ success: false, error: error.message }, 500);
    }
}

async function trashFiles(context, fileIds) {
    const { env, request } = context;
    const db = getDatabase(env);
    const uploadConfig = await fetchUploadConfig(env);
    const retentionDays = normalizeTrashRetentionDays(uploadConfig.trashRetentionDays);
    const now = Date.now();
    const results = [];
    const updated = [];
    const markerCleanup = [];

    for (const fileId of fileIds) {
        try {
            const record = await db.getWithMetadata(fileId);
            if (isMissingRecord(record)) {
                results.push({ fileId, success: true, missing: true });
                continue;
            }
            if (isTrashed(record.metadata)) {
                results.push({ fileId, success: true, already: true });
                continue;
            }
            if (isExpired(record.metadata, now)) {
                results.push({ fileId, success: false, error: 'File has expired and is waiting for cleanup' });
                continue;
            }

            const oldExpiresAt = getExpiresAt(record.metadata);
            const metadata = buildTrashedMetadata(record.metadata, now, retentionDays);
            await db.put(fileId, record.value, { metadata });
            updated.push({ fileId, metadata });
            markerCleanup.push({ fileId, oldExpiresAt, newExpiresAt: getExpiresAt(metadata) });
            results.push({ fileId, success: true });
        } catch (error) {
            results.push({ fileId, success: false, error: error.message || String(error) });
        }
    }

    await finalizeMetadataUpdate(context, updated, markerCleanup);
    const url = new URL(request.url);
    await purgeBatchCaches(env, url, updated.map(item => item.fileId));
    return jsonResponse(buildBatchResponse('trash', results));
}

async function restoreFiles(context, fileIds) {
    const { env, request } = context;
    const db = getDatabase(env);
    const now = Date.now();
    const results = [];
    const updated = [];
    const markerCleanup = [];

    for (const fileId of fileIds) {
        try {
            const record = await db.getWithMetadata(fileId);
            if (isMissingRecord(record)) {
                results.push({ fileId, success: true, missing: true });
                continue;
            }
            if (!isTrashed(record.metadata)) {
                results.push({ fileId, success: true, already: true });
                continue;
            }
            const restored = restoreTrashedMetadata(record.metadata, now);
            if (restored.error) {
                results.push({ fileId, success: false, error: restored.error });
                continue;
            }

            const oldExpiresAt = getExpiresAt(record.metadata);
            await db.put(fileId, record.value, { metadata: restored.metadata });
            updated.push({ fileId, metadata: restored.metadata });
            markerCleanup.push({ fileId, oldExpiresAt, newExpiresAt: getExpiresAt(restored.metadata) });
            results.push({ fileId, success: true });
        } catch (error) {
            results.push({ fileId, success: false, error: error.message || String(error) });
        }
    }

    await finalizeMetadataUpdate(context, updated, markerCleanup);
    const url = new URL(request.url);
    await purgeBatchCaches(env, url, updated.map(item => item.fileId));
    return jsonResponse(buildBatchResponse('restore', results));
}

async function permanentDeleteFiles(context, fileIds) {
    const { env, request } = context;
    const db = getDatabase(env);
    const url = new URL(request.url);
    const results = [];
    const deleted = [];

    for (const fileId of fileIds) {
        try {
            const record = await db.getWithMetadata(fileId);
            if (isMissingRecord(record)) {
                results.push({ fileId, success: true, missing: true });
                continue;
            }
            if (!isTrashed(record.metadata)) {
                results.push({
                    fileId,
                    success: false,
                    error: 'Only trashed files can be permanently deleted',
                });
                continue;
            }

            const encodedId = fileId.split('/').map(encodeURIComponent).join('/');
            const cdnUrl = `${url.origin}/file/${encodedId}`;
            const result = await deleteFile(env, fileId, cdnUrl, url);
            const success = Boolean(result?.deleted);
            if (success) deleted.push(fileId);
            results.push({
                fileId,
                success,
                existed: Boolean(result?.existed),
                error: success ? '' : 'Delete file failed',
            });
        } catch (error) {
            results.push({ fileId, success: false, error: error.message || String(error) });
        }
    }

    if (deleted.length > 0) {
        context.waitUntil(batchRemoveFilesFromIndex(context, deleted));
    }
    return jsonResponse(buildBatchResponse('delete', results));
}

async function finalizeMetadataUpdate(context, updated, markerCleanup) {
    if (updated.length > 0) {
        await batchAddFilesToIndex(context, updated);
    }

    const db = getDatabase(context.env);
    if (typeof db.listExpiredFiles === 'function') return;

    for (const item of markerCleanup) {
        if (item.oldExpiresAt === null || item.oldExpiresAt === item.newExpiresAt) continue;
        try {
            await db.delete(buildExpiryMarkerKey(item.oldExpiresAt, item.fileId));
        } catch (error) {
            console.warn(`Failed to remove old expiry marker for ${item.fileId}:`, error);
        }
    }
}

async function purgeBatchCaches(env, url, fileIds) {
    if (!fileIds.length) return;
    const cdnUrls = fileIds.map(fileId => {
        const encodedId = fileId.split('/').map(encodeURIComponent).join('/');
        return `${url.origin}/file/${encodedId}`;
    });
    await purgeCFCacheBatch(env, cdnUrls);
    const dirs = [...new Set(fileIds.map(fileId => fileId.split('/').slice(0, -1).join('/')))];
    await purgeRandomFileListCache(url.origin, ...dirs);
    await purgePublicFileListCache(url.origin, ...dirs);
}

function buildBatchResponse(action, results) {
    const failed = results.filter(item => !item.success);
    return {
        success: failed.length === 0,
        action,
        processed: results.filter(item => item.success && !item.missing && !item.already).map(item => item.fileId),
        missing: results.filter(item => item.missing).map(item => item.fileId),
        already: results.filter(item => item.already).map(item => item.fileId),
        failed: failed.map(item => ({ fileId: item.fileId, error: item.error })),
        results,
    };
}

function normalizeFileIds(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value
        .filter(fileId => typeof fileId === 'string')
        .map(fileId => fileId.trim())
        .filter(Boolean))];
}

function getSizeBytes(metadata = {}) {
    const bytes = Number(metadata.FileSizeBytes);
    if (Number.isFinite(bytes) && bytes > 0) return bytes;
    const mb = Number(metadata.FileSize);
    return Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 0;
}

function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
}
