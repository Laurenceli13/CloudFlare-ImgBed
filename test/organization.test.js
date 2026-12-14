import assert from 'node:assert/strict';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import { createContext } from './helpers/context.js';
import * as fileOrganization from '../functions/utils/fileOrganization.js';
import * as fileExpiryHelpers from '../functions/utils/fileExpiryHelpers.js';
import { extractUploadedFileId } from '../functions/utils/davUploadResponse.js';

const DAY = 24 * 60 * 60 * 1000;

describe('file organization', () => {
    it('infers source applications from stable path prefixes', () => {
        assert.equal(fileOrganization.inferSourceApp('muse2api/a.png'), 'Muse2API');
        assert.equal(fileOrganization.inferSourceApp('dola-pool/2026/a.png'), 'Dola-Pool');
        assert.equal(fileOrganization.inferSourceApp('open-ai-canvas/run/a.png'), 'Open AI Canvas');
        assert.equal(fileOrganization.inferSourceApp('misc/a.png'), '其他');
        assert.equal(
            fileOrganization.inferSourceApp('misc/a.png', { SourceApp: 'Custom App' }),
            'Custom App'
        );
    });

    it('trashes and restores metadata without losing the original expiry', () => {
        const now = Date.UTC(2026, 11, 15);
        const originalExpiresAt = now + 120 * DAY;
        const metadata = { ExpiresAt: originalExpiresAt, FileName: 'a.png' };

        const trashed = fileOrganization.buildTrashedMetadata(metadata, now, 7);
        assert.equal(trashed.Trash.DeletedAt, now);
        assert.equal(trashed.Trash.DeleteAfter, now + 7 * DAY);
        assert.equal(trashed.Trash.OriginalExpiresAt, originalExpiresAt);
        assert.equal(trashed.ExpiresAt, now + 7 * DAY);

        const restored = fileOrganization.restoreTrashedMetadata(trashed, now + DAY);
        assert.equal(restored.restored, true);
        assert.equal(restored.metadata.ExpiresAt, originalExpiresAt);
        assert.equal(restored.metadata.Trash, undefined);
        assert.ok(fileOrganization.restoreTrashedMetadata(trashed, now + 8 * DAY).error);
    });

    it('keeps an earlier original expiry when moving a file to trash', () => {
        const now = Date.UTC(2026, 11, 15);
        const originalExpiresAt = now + 2 * DAY;
        const trashed = fileOrganization.buildTrashedMetadata({ ExpiresAt: originalExpiresAt }, now, 14);
        assert.equal(trashed.ExpiresAt, originalExpiresAt);
        assert.equal(trashed.Trash.DeleteAfter, now + 14 * DAY);
    });

    it('normalizes and validates directory lifecycle rules', () => {
        const policies = fileOrganization.normalizeDirectoryPolicies([
            { prefix: '/muse2api', retention: '90d', enabled: true },
            { prefix: 'dola-pool/', retention: '30d', enabled: false },
            { prefix: 'muse2api/', retention: '1d', enabled: true },
        ]);
        assert.deepEqual(policies, [
            { prefix: 'dola-pool/', retention: '30d', enabled: false },
            { prefix: 'muse2api/', retention: '90d', enabled: true },
        ]);
        assert.deepEqual(fileOrganization.findMatchingDirectoryPolicy(policies, 'muse2api/a/b'), policies[1]);
        assert.equal(fileOrganization.findMatchingDirectoryPolicy(policies, 'dola-pool/a'), null);
        assert.ok(fileOrganization.validateDirectoryPolicies([{ prefix: '', retention: '30d' }]).error);
        assert.ok(fileOrganization.validateDirectoryPolicies([
            { prefix: 'a/', retention: '30d' },
            { prefix: '/a', retention: '7d' },
        ]).error);
    });

    it('applies the longest directory policy before global expiry and WebDAV skip', async () => {
        const uploadConfig = {
            fileExpiry: {
                enabled: true,
                defaultExpire: '7d',
                allowCustom: true,
                options: ['7d', 'forever'],
            },
            directoryPolicies: [
                { prefix: 'muse2api/', retention: '90d', enabled: true },
                { prefix: 'muse2api/keep/', retention: 'forever', enabled: true },
            ],
        };
        const service = await loadFunction('functions/utils/fileExpiryService.js', {
            getDatabase: () => ({}),
            fetchOthersConfig: async () => ({ webDAV: { internalToken: 'internal' } }),
            fetchUploadConfig: async () => uploadConfig,
            batchRemoveFilesFromIndex: async () => ({ success: true }),
            deleteStoredFile: async () => true,
            ...fileExpiryHelpers,
            ...fileOrganization,
        });
        const env = {};
        const before = Date.now();
        const result = await service.resolveUploadExpiry(createContext(
            'https://test/upload?uploadFolder=muse2api/run',
            { method: 'POST', env }
        ));
        assert.ok(result.expiresAt >= before + 90 * DAY);
        assert.ok(result.expiresAt <= Date.now() + 90 * DAY);

        const forever = await service.resolveUploadExpiry(createContext(
            'https://test/upload?uploadFolder=muse2api/keep/run',
            { method: 'POST', env }
        ));
        assert.deepEqual(forever, { expiresAt: null });

        const fallback = await service.resolveUploadExpiry(createContext(
            'https://test/upload?uploadFolder=misc',
            { method: 'POST', env }
        ));
        assert.ok(fallback.expiresAt >= before + 7 * DAY);
    });

    it('extracts the real WebDAV file id from upload responses', () => {
        assert.equal(
            extractUploadedFileId({ src: '/file/muse2api/run/a%20b(1).png' }),
            'muse2api/run/a b(1).png'
        );
        assert.equal(extractUploadedFileId({ src: 'https://example.com/file/dola-pool/x.mp4' }), 'dola-pool/x.mp4');
        assert.equal(extractUploadedFileId({ fileId: 'explicit/file.png' }), 'explicit/file.png');
    });
});

describe('trash API', () => {
    async function fixture() {
        const db = memoryDatabase();
        const added = [];
        const removed = [];
        const deleted = [];
        const purged = [];
        const readOptions = [];
        const index = {
            batchAddFilesToIndex: async (context, files) => { added.push(...files); return { success: true }; },
            batchRemoveFilesFromIndex: async (context, ids) => { removed.push(...ids); return { success: true }; },
            readIndex: async (context, options) => {
                readOptions.push(options);
                return {
                    files: options.trash
                        ? [...db.records.entries()]
                            .filter(([, record]) => record.metadata?.Trash)
                            .map(([id, record]) => ({ id, metadata: record.metadata }))
                        : [],
                };
            },
        };
        const route = await loadFunction('functions/api/manage/trash.js', {
            getDatabase: () => db,
            ...index,
            fetchUploadConfig: async () => ({ trashRetentionDays: 7 }),
            ...fileExpiryHelpers,
            ...fileOrganization,
            purgeCFCacheBatch: async (env, urls) => { purged.push(...urls); },
            purgePublicFileListCache: async () => {},
            purgeRandomFileListCache: async () => {},
            deleteFile: async (env, fileId) => { deleted.push(fileId); return { deleted: true, existed: true }; },
        });
        return { db, added, removed, deleted, purged, readOptions, route };
    }

    it('moves files into trash, restores them, and reports trash totals', async () => {
        const { db, added, purged, readOptions, route } = await fixture();
        const originalExpiresAt = Date.now() + 30 * DAY;
        await db.put('muse2api/a.png', 'value', {
            metadata: {
                FileName: 'a.png',
                FileSizeBytes: 2048,
                TimeStamp: Date.now(),
                ExpiresAt: originalExpiresAt,
            },
        });
        const env = {};

        let response = await route.onRequest(createContext('https://test/api/manage/trash', {
            method: 'POST',
            body: JSON.stringify({ action: 'trash', fileIds: ['muse2api/a.png'] }),
            env,
        }));
        let data = await response.json();
        assert.equal(response.status, 200);
        assert.equal(data.success, true);
        const trashed = await db.getWithMetadata('muse2api/a.png');
        assert.ok(trashed.metadata.Trash);
        assert.ok(trashed.metadata.Trash.DeleteAfter > Date.now());
        assert.ok(added.some(item => item.fileId === 'muse2api/a.png'));
        assert.ok(purged.includes('https://test/file/muse2api/a.png'));

        response = await route.onRequest(createContext('https://test/api/manage/trash', { env }));
        data = await response.json();
        assert.equal(data.count, 1);
        assert.equal(data.totalBytes, 2048);
        assert.equal(readOptions[0].includeSubdirFiles, true);

        response = await route.onRequest(createContext('https://test/api/manage/trash', {
            method: 'POST',
            body: JSON.stringify({ action: 'restore', fileIds: ['muse2api/a.png'] }),
            env,
        }));
        data = await response.json();
        assert.equal(data.success, true);
        const restored = await db.getWithMetadata('muse2api/a.png');
        assert.equal(restored.metadata.Trash, undefined);
        assert.equal(restored.metadata.ExpiresAt, originalExpiresAt);
    });

    it('permanently deletes only through the explicit delete action', async () => {
        const { db, deleted, removed, route } = await fixture();
        await db.put('dola-pool/a.mp4', 'value', {
            metadata: { FileName: 'a.mp4', TimeStamp: Date.now() },
        });

        let response = await route.onRequest(createContext('https://test/api/manage/trash', {
            method: 'POST',
            body: JSON.stringify({ action: 'delete', fileIds: ['dola-pool/a.mp4'] }),
            env: {},
        }));
        let data = await response.json();
        assert.equal(data.success, false);
        assert.equal(data.failed[0].error, 'Only trashed files can be permanently deleted');
        assert.deepEqual(deleted, []);

        response = await route.onRequest(createContext('https://test/api/manage/trash', {
            method: 'POST',
            body: JSON.stringify({ action: 'trash', fileIds: ['dola-pool/a.mp4'] }),
            env: {},
        }));
        assert.equal((await response.json()).success, true);

        response = await route.onRequest(createContext('https://test/api/manage/trash', {
            method: 'POST',
            body: JSON.stringify({ action: 'delete', fileIds: ['dola-pool/a.mp4'] }),
            env: {},
        }));
        data = await response.json();
        assert.equal(data.success, true);
        assert.deepEqual(deleted, ['dola-pool/a.mp4']);
        assert.deepEqual(removed, ['dola-pool/a.mp4']);
    });
});

describe('batch expiry API', () => {
    it('updates expiry for active files and rejects trashed files', async () => {
        const db = memoryDatabase();
        const added = [];
        const route = await loadFunction('functions/api/manage/batch/expiry.js', {
            getDatabase: () => db,
            batchAddFilesToIndex: async (context, files) => { added.push(...files); return { success: true }; },
            ...fileExpiryHelpers,
            purgeCFCacheBatch: async () => {},
            purgePublicFileListCache: async () => {},
            purgeRandomFileListCache: async () => {},
        });
        await db.put('muse2api/a.png', 'value', {
            metadata: { FileName: 'a.png', TimeStamp: Date.now() },
        });
        await db.put('muse2api/b.png', 'value', {
            metadata: { FileName: 'b.png', TimeStamp: Date.now(), Trash: { DeleteAfter: Date.now() + DAY } },
        });

        const expiresAt = Date.now() + 10 * DAY;
        const response = await route.onRequest(createContext('https://test/api/manage/batch/expiry', {
            method: 'POST',
            body: JSON.stringify({ fileIds: ['muse2api/a.png', 'muse2api/b.png'], expiresAt }),
            env: {},
        }));
        const data = await response.json();
        assert.equal(response.status, 200);
        assert.equal(data.success, false);
        assert.deepEqual(data.updated, ['muse2api/a.png']);
        assert.equal(data.failed[0].fileId, 'muse2api/b.png');
        assert.equal((await db.getWithMetadata('muse2api/a.png')).metadata.ExpiresAt, expiresAt);
        assert.ok(added.some(item => item.fileId === 'muse2api/a.png'));

        const clearResponse = await route.onRequest(createContext('https://test/api/manage/batch/expiry', {
            method: 'POST',
            body: JSON.stringify({ fileIds: ['muse2api/a.png'], expiresAt: null }),
            env: {},
        }));
        assert.equal((await clearResponse.json()).success, true);
        assert.equal((await db.getWithMetadata('muse2api/a.png')).metadata.ExpiresAt, undefined);
    });
});
