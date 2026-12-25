import assert from 'node:assert/strict';
import {
    addFileToIndex,
    getDirectoryTree,
    getIndexInfo,
    getIndexMeta,
    readIndex,
} from '../functions/utils/indexManager.js';
import { sqliteDatabase } from './helpers/database.js';

describe('D1 direct file queries', () => {
    let sqlite;
    let db;
    let context;

    beforeEach(async () => {
        ({ sqlite, db } = await sqliteDatabase());
        context = {
            env: { img_d1: sqlite },
            request: new Request('https://test/api/manage/list'),
            waitUntil: () => {},
        };
        const now = Date.now();
        const files = [
            {
                id: 'fashion-resource-library/sole/a.webp',
                metadata: {
                    FileName: 'a.webp', FileType: 'image/webp', FileSize: '1', FileSizeBytes: 1048576,
                    TimeStamp: 5000, Directory: 'fashion-resource-library/sole/', Channel: 'Telegram',
                    ChannelName: '图床', ListType: 'None', Label: 'None', Tags: ['Shoe', 'New'],
                },
            },
            {
                id: 'fashion-resource-library/sole/sub/b.webp',
                metadata: {
                    FileName: 'b.webp', FileType: 'image/webp', FileSize: '2', FileSizeBytes: 2097152,
                    TimeStamp: 4000, Directory: 'fashion-resource-library/sole/sub/', Channel: 'Telegram',
                    ChannelName: '图床', ListType: 'None', Label: 'None', Tags: ['Shoe'],
                },
            },
            {
                id: 'muse2api/video.mp4',
                metadata: {
                    FileName: 'video.mp4', FileType: 'video/mp4', FileSize: '3', FileSizeBytes: 3145728,
                    TimeStamp: 3000, Directory: 'muse2api/', Channel: 'HuggingFace',
                    ChannelName: 'HF-1', ListType: 'Block', Label: 'adult', Tags: [], ExpiresAt: now + 1000,
                },
            },
            {
                id: 'muse2api/trashed.jpg',
                metadata: {
                    FileName: 'trashed.jpg', FileType: 'image/jpeg', FileSize: '1', FileSizeBytes: 1048576,
                    TimeStamp: 2000, Directory: 'muse2api/', Channel: 'HuggingFace',
                    ChannelName: 'HF-1', ListType: 'None', Label: 'None', Tags: [],
                    Trash: { DeletedAt: now, DeleteAfter: now + 100000 },
                },
            },
            {
                id: 'root.bin',
                metadata: {
                    FileName: 'root.bin', FileType: 'application/octet-stream', FileSize: '1', FileSizeBytes: 1048576,
                    TimeStamp: 1000, Directory: '', Channel: 'S3', ChannelName: 'S3-1',
                    ListType: 'None', Label: 'None', Tags: '',
                },
            },
        ];
        for (const file of files) await db.put(file.id, '', { metadata: file.metadata });
    });

    afterEach(() => sqlite.db.close());

    it('filters, sorts and paginates directly from the files table', async () => {
        const root = await readIndex(context, { count: -1 });
        assert.equal(root.success, true);
        assert.equal(root.totalCount, 4);
        assert.equal(root.directFileCount, 1);
        assert.deepEqual(root.files.map(file => file.id), ['root.bin']);
        assert.deepEqual(root.directories, ['fashion-resource-library', 'muse2api']);

        const recursive = await readIndex(context, {
            directory: 'fashion-resource-library/', includeSubdirFiles: true, count: -1,
        });
        assert.deepEqual(recursive.files.map(file => file.id), [
            'fashion-resource-library/sole/a.webp',
            'fashion-resource-library/sole/sub/b.webp',
        ]);
        assert.deepEqual(recursive.directories, ['fashion-resource-library/sole']);
        assert.equal(recursive.totalCount, 2);
        assert.equal(recursive.directFileCount, 0);

        const page = await readIndex(context, {
            directory: 'fashion-resource-library/', includeSubdirFiles: true, start: 1, count: 1,
        });
        assert.deepEqual(page.files.map(file => file.id), ['fashion-resource-library/sole/sub/b.webp']);

        assert.deepEqual((await readIndex(context, { fileType: ['image'], includeSubdirFiles: true, count: -1 })).files.map(file => file.id), [
            'fashion-resource-library/sole/a.webp',
            'fashion-resource-library/sole/sub/b.webp',
        ]);
        assert.deepEqual((await readIndex(context, { channel: ['telegram'], includeSubdirFiles: true, count: -1 })).files.map(file => file.id), [
            'fashion-resource-library/sole/a.webp',
            'fashion-resource-library/sole/sub/b.webp',
        ]);
        assert.deepEqual((await readIndex(context, { includeTags: ['shoe', 'new'], includeSubdirFiles: true, count: -1 })).files.map(file => file.id), [
            'fashion-resource-library/sole/a.webp',
        ]);
        assert.deepEqual((await readIndex(context, { sourceApp: ['Muse2API'], includeSubdirFiles: true, count: -1 })).files.map(file => file.id), [
            'muse2api/video.mp4',
        ]);
        assert.deepEqual((await readIndex(context, { search: 'B.WEBP', includeSubdirFiles: true, count: -1 })).files.map(file => file.id), [
            'fashion-resource-library/sole/sub/b.webp',
        ]);
        assert.equal((await readIndex(context, { trash: true, includeSubdirFiles: true, count: -1 })).totalCount, 1);
        assert.equal((await readIndex(context, { expiry: ['soon'], includeSubdirFiles: true, count: -1 })).totalCount, 1);
        assert.equal((await readIndex(context, { minSize: 2.5, includeSubdirFiles: true, count: -1 })).totalCount, 1);
        assert.equal((await readIndex(context, { untagged: true, includeSubdirFiles: true, count: -1 })).totalCount, 2);
        assert.equal((await readIndex(context, { accessStatus: ['blocked'], includeSubdirFiles: true, count: -1 })).totalCount, 1);
        assert.equal((await readIndex(context, { label: ['adult'], includeSubdirFiles: true, count: -1 })).totalCount, 1);
        assert.equal((await readIndex(context, { channelName: ['HuggingFace:HF-1'], includeSubdirFiles: true, count: -1 })).totalCount, 1);
        assert.equal((await readIndex(context, { countOnly: true })).totalCount, 4);
    });

    it('computes metadata, dashboard stats and directory tree without an index', async () => {
        const meta = await getIndexMeta(context);
        assert.equal(meta.success, true);
        assert.equal(meta.totalCount, 5);
        assert.equal(meta.channelStats['Telegram:图床'].fileCount, 2);
        assert.equal(meta.channelStats['HuggingFace:HF-1'].fileCount, 2);
        assert.equal(meta.channelStats['S3:S3-1'].fileCount, 1);
        assert.equal(meta.totalSizeMB, 8);

        const info = await getIndexInfo(context, {});
        assert.equal(info.success, true);
        assert.equal(info.totalFiles, 4);
        assert.equal(info.channelStats.Telegram, 2);
        assert.equal(info.channelStats.HuggingFace, 1);
        assert.equal(info.typeStats.Block, 1);
        assert.equal(info.directoryStats['fashion-resource-library/sole/'], 1);
        assert.equal(info.uploadTrend.total.reduce((sum, value) => sum + value, 0), 4);
        assert.equal(info.newestFile.id, 'fashion-resource-library/sole/a.webp');
        assert.equal(info.oldestFile.id, 'root.bin');

        const tree = await getDirectoryTree(context);
        const flatten = nodes => nodes.flatMap(node => [node.path, ...flatten(node.children || [])]);
        const paths = flatten(tree.children || []);
        assert.ok(paths.includes('fashion-resource-library/'));
        assert.ok(paths.includes('fashion-resource-library/sole/'));
        assert.ok(paths.includes('fashion-resource-library/sole/sub/'));
        assert.ok(paths.includes('muse2api/'));
    });

    it('skips writing index operations in D1 mode', async () => {
        sqlite.exec('CREATE TABLE index_operations (id TEXT PRIMARY KEY)');
        await db.put('new.png', '', {
            metadata: { FileName: 'new.png', FileType: 'image/png', TimeStamp: 6000 },
        });
        const result = await addFileToIndex(context, 'new.png', { FileName: 'new.png' });
        assert.equal(result.success, true);
        const row = sqlite.db.prepare('SELECT COUNT(*) AS count FROM index_operations').get();
        assert.equal(row.count, 0);
    });
});
