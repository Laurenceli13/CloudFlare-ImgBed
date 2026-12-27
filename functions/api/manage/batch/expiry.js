import { getDatabase } from '../../../utils/databaseAdapter.js';
import { batchAddFilesToIndex } from '../../../utils/indexManager.js';
import { getExpiresAt, isExpired, isMissingRecord } from '../../../utils/fileExpiryHelpers.js';
import { buildExpiryMarkerKey } from '../../../utils/database/kv/expiry.js';
import { isTrashed } from '../../../utils/fileOrganization.js';
import { purgeCFCacheBatch, purgePublicFileListCache, purgeRandomFileListCache } from '../../../utils/purgeCache.js';

const MAX_BATCH = 15;
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
    const { request, env } = context;
    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method !== 'POST') {
        return jsonResponse({ success: false, error: 'Method not allowed' }, 405);
    }

    try {
        const payload = await request.json();
        const fileIds = [...new Set((Array.isArray(payload?.fileIds) ? payload.fileIds : [])
            .filter(fileId => typeof fileId === 'string')
            .map(fileId => fileId.trim())
            .filter(Boolean))];
        const expiresAt = payload?.expiresAt;

        if (fileIds.length === 0) {
            return jsonResponse({ success: false, error: 'fileIds is required' }, 400);
        }
        if (fileIds.length > MAX_BATCH) {
            return jsonResponse({ success: false, error: `At most ${MAX_BATCH} files are allowed per request` }, 400);
        }
        if (expiresAt !== null && !(Number.isSafeInteger(expiresAt) && expiresAt > Date.now())) {
            return jsonResponse({ success: false, error: 'expiresAt must be a future timestamp in milliseconds, or null' }, 400);
        }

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
                if (isTrashed(record.metadata)) {
                    results.push({ fileId, success: false, error: 'Trashed files cannot change expiry; restore them first' });
                    continue;
                }
                if (isExpired(record.metadata, now)) {
                    results.push({ fileId, success: false, error: 'File has expired and is waiting for cleanup' });
                    continue;
                }

                const oldExpiresAt = getExpiresAt(record.metadata);
                const metadata = { ...record.metadata };
                if (expiresAt === null) {
                    delete metadata.ExpiresAt;
                } else {
                    metadata.ExpiresAt = expiresAt;
                }
                await db.put(fileId, record.value, { metadata });
                updated.push({ fileId, metadata });
                markerCleanup.push({ fileId, oldExpiresAt, newExpiresAt: getExpiresAt(metadata) });
                results.push({ fileId, success: true });
            } catch (error) {
                results.push({ fileId, success: false, error: error.message || String(error) });
            }
        }

        if (updated.length > 0) {
            await batchAddFilesToIndex(context, updated);
        }
        if (typeof db.listExpiredFiles !== 'function') {
            for (const item of markerCleanup) {
                if (item.oldExpiresAt === null || item.oldExpiresAt === item.newExpiresAt) continue;
                try {
                    await db.delete(buildExpiryMarkerKey(item.oldExpiresAt, item.fileId));
                } catch (error) {
                    console.warn(`Failed to remove old expiry marker for ${item.fileId}:`, error);
                }
            }
        }

        const url = new URL(request.url);
        const cdnUrls = updated.map(item => `${url.origin}/file/${item.fileId.split('/').map(encodeURIComponent).join('/')}`);
        await purgeCFCacheBatch(env, cdnUrls);
        const dirs = [...new Set(updated.map(item => item.fileId.split('/').slice(0, -1).join('/')))];
        if (dirs.length > 0) {
            await purgeRandomFileListCache(url.origin, ...dirs);
            await purgePublicFileListCache(url.origin, ...dirs);
        }

        const failed = results.filter(item => !item.success);
        return jsonResponse({
            success: failed.length === 0,
            updated: results.filter(item => item.success && !item.missing).map(item => item.fileId),
            missing: results.filter(item => item.missing).map(item => item.fileId),
            failed: failed.map(item => ({ fileId: item.fileId, error: item.error })),
            results,
        });
    } catch (error) {
        console.error('Batch expiry update failed:', error);
        return jsonResponse({ success: false, error: error.message || 'Batch expiry update failed' }, 500);
    }
}

function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
}
