import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { D1Database } from '../functions/utils/database/d1/adapter.js';
import { getDatabase, checkDatabaseConfig, createDatabaseAdapter, readBackupSettings } from '../functions/utils/databaseAdapter.js';
import { exceedsKVLimit } from '../functions/utils/metadata/fileUpdates.js';
import { prepareDatabase } from '../deploy/common/schema.js';
import { sqliteDatabase } from './helpers/database.js';

describe('D1 database adapter', () => {
    it('replaces legacy indexes once and preserves files and unrelated settings', async () => {
        const { sqlite, db } = await sqliteDatabase();
        try {
            const migration = await readFile('database/migrations/v2.8.0_use_native_file_indexes.sql', 'utf8');
            const fileIndexes = sqlite.db.prepare(`
                SELECT indexes.name, columns.name AS field, columns.desc AS descending
                FROM pragma_index_list('files') AS indexes, pragma_index_xinfo(indexes.name) AS columns
                WHERE columns.key = 1 ORDER BY indexes.name, columns.seqno
            `);
            const expected = fileIndexes.all();
            sqlite.exec(`
                DROP INDEX idx_files_timestamp_id;
                DROP INDEX idx_files_directory_timestamp_id;
                CREATE INDEX idx_files_timestamp ON files(timestamp DESC);
                CREATE INDEX idx_files_directory ON files(directory);
                CREATE TABLE index_metadata (key TEXT PRIMARY KEY);
                CREATE TABLE index_operations (id TEXT PRIMARY KEY);
            `);
            const obsolete = ['manage@index', 'manage@indexMeta', 'manage@index@meta', 'manage@index_12', 'manage@index@operation_1'];
            const retained = ['manage@sysConfig@upload', 'manage@index_12_backup', 'manage@indexX12'];
            for (const key of [...obsolete, ...retained]) await db.put(key, 'value');
            await db.put('photos/a.jpg', 'file', { metadata: { TimeStamp: 1 } });

            // Routine deployment adds missing objects but leaves legacy data for the explicit migration.
            sqlite.exec('DROP TRIGGER update_files_updated_at; DROP INDEX idx_files_expires');
            await prepareDatabase(sqlite);
            for (const key of obsolete) assert.equal(await db.get(key), 'value');
            assert.equal(await sqlite.prepare('SELECT COUNT(*) AS n FROM index_operations').first('n'), 0);
            await sqlite.prepare('UPDATE files SET updated_at = NULL').run();
            assert.ok(await sqlite.prepare('SELECT updated_at FROM files').first('updated_at'));

            sqlite.exec('DROP INDEX idx_files_timestamp_id; DROP INDEX idx_files_directory_timestamp_id');
            sqlite.exec(migration);
            assert.deepEqual(fileIndexes.all(), expected);
            const legacyTables = sqlite.db.prepare(`
                SELECT name FROM sqlite_schema WHERE name IN ('index_metadata', 'index_operations')
            `).all();
            assert.deepEqual(legacyTables, []);
            for (const key of obsolete) assert.equal(await db.get(key), null);
            for (const key of retained) assert.equal(await db.get(key), 'value');
            assert.equal(await db.get('photos/a.jpg'), 'file');

            const version = sqlite.db.pragma('schema_version', { simple: true });
            sqlite.exec(migration);
            assert.equal(await prepareDatabase(sqlite), 0);
            assert.equal(sqlite.db.pragma('schema_version', { simple: true }), version);
        } finally {
            sqlite.db.close();
        }
    });
    it('uses D1 when both D1 and KV bindings are present', async () => {
        const { sqlite } = await sqliteDatabase();
        try {
            const env = {
                img_url: { get: () => assert.fail('KV should not be used when D1 is bound') },
                img_d1: sqlite,
            };
            assert.deepEqual(checkDatabaseConfig(env), {
                hasD1: true,
                hasKV: true,
                usingD1: true,
                usingKV: false,
                configured: true,
                capabilities: {
                    indexRebuild: false,
                    duplicateScan: false,
                },
            });

            const adapter = createDatabaseAdapter(env);
            assert.ok(adapter instanceof D1Database);
            await adapter.put('file-1', '', { metadata: { FileName: 'test.png' } });
            const saved = await adapter.getWithMetadata('file-1');
            assert.equal(saved.metadata.FileName, 'test.png');
        } finally {
            sqlite.db.close();
        }
    });

    it('pages through settings with a cursor instead of stopping at the limit', async () => {
        const { db } = await sqliteDatabase();
        // Session keys sort before sysConfig keys, so a single capped page would miss them.
        for (let i = 0; i < 5; i++) {
            await db.put(`manage@session@${i}`, '{}');
        }
        await db.put('manage@sysConfig@upload', '{"ok":true}');

        const names = [];
        let cursor = null;
        let pages = 0;
        do {
            const result = await db.list({ prefix: 'manage@', limit: 2, cursor });
            names.push(...result.keys.map(key => key.name));
            assert.equal(result.list_complete, !result.cursor);
            cursor = result.cursor;
            pages++;
        } while (cursor);

        assert.equal(pages, 3);
        assert.deepEqual(names.slice(-1), ['manage@sysConfig@upload']);
        assert.equal(new Set(names).size, 6);
    });

    it('does not apply the KV metadata limit while D1 is the active database', async () => {
        const { sqlite } = await sqliteDatabase();
        try {
            const metadata = { Description: 'x'.repeat(2048) };
            assert.equal(exceedsKVLimit({ img_url: {}, img_d1: sqlite }, metadata), false);
            assert.equal(exceedsKVLimit({ img_url: {} }, metadata), true);
            assert.equal(exceedsKVLimit({ img_d1: sqlite }, metadata), false);
        } finally {
            sqlite.db.close();
        }
    });
});

describe('D1 literal prefix listing', () => {
    for (const kind of ['files', 'settings']) {
        it(`paginates ${kind} using a case-sensitive literal prefix`, async () => {
            const { sqlite, db } = await sqliteDatabase();
            try {
                const suffix = 'Case_%';
                const prefix = (kind === 'settings' ? 'manage@session@' : 'blobs/') + suffix;
                const expected = [prefix, `${prefix}/0`, `${prefix}/1`];
                for (const key of [...expected, `${prefix.slice(0, -1)}!unrelated`, prefix.toLowerCase().replace('%', 'wildcard')]) {
                    await db.put(key, 'value');
                }
                const names = [];
                let cursor = null;
                do {
                    const result = await db.list({ prefix, limit: 2, cursor });
                    names.push(...result.keys.map(key => key.name));
                    assert.equal(result.list_complete, !result.cursor);
                    cursor = result.cursor;
                } while (cursor);
                assert.deepEqual(names, expected);
                assert.deepEqual((await db.list({ prefix: `${prefix}/missing` })).keys, []);
            } finally {
                sqlite.db.close();
            }
        });
    }

    it('paginates long prefixes and queries files and upload IPs on the Cloudflare D1 runtime', async function() {
        this.timeout(30000);
        const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };', d1Databases: ['DB'] });
        try {
            const binding = await mf.getD1Database('DB');
            await binding.prepare('CREATE TABLE files (id TEXT)').run();
            await assert.rejects(prepareDatabase(binding), /No compatible migration/);
            assert.equal(await binding.prepare("SELECT name FROM sqlite_master WHERE name = 'settings'").first(), null);
            await binding.prepare('DROP TABLE files').run();
            await prepareDatabase(binding);
            const env = { img_d1: binding, SERVER_RUNTIME: 'worker' };
            const db = getDatabase(env);
            assert.equal(checkDatabaseConfig(env).capabilities.duplicateScan, false);
            const metadata = { FileName: 'a.png', Directory: 'album/', UploadIP: '192.0.2.1', TimeStamp: 10, IsChunked: true };
            await db.put('album/a.png', 'file', { metadata });
            await db.putUploadChunk('chunk_pending', new ArrayBuffer(1024), { status: 'uploading' });
            assert.equal(await db.get('chunk_pending'), '');
            const page = await db.queryFiles({ directory: 'album/' });
            assert.deepEqual(page.files, [{ id: 'album/a.png', metadata }]);
            assert.equal((await db.getFileStats()).totalFiles, 1);
            assert.equal((await db.listUploadIPs(0, 1))[0].ip, metadata.UploadIP);
            assert.equal((await db.listFilesByIP(metadata.UploadIP, 0, 1)).files[0].id, 'album/a.png');
            await db.put('manage@sysConfig@upload', '{}');
            assert.deepEqual(Object.keys(await readBackupSettings(db)), ['sysConfig@upload']);

            for (const prefix of [`blobs/ab/${'a'.repeat(64)}.tmp-`, `manage@session@${'会话'.repeat(20)}`]) {
                await db.put(`${prefix}0`, 'zero');
                await db.put(`${prefix}1`, 'one');
                const first = await db.list({ prefix, limit: 1 });
                assert.deepEqual(first.keys.map(key => key.name), [`${prefix}0`]);
                const next = await db.list({ prefix, limit: 1, cursor: first.cursor });
                assert.deepEqual(next.keys.map(key => key.name), [`${prefix}1`]);
                assert.equal(next.list_complete, true);
            }
        } finally {
            await mf.dispose();
        }
    });
});
