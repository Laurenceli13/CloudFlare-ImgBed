import assert from 'node:assert/strict';
import { queryIndexFiles } from '../functions/utils/database/queryIndexFiles.js';

describe('custom KV file filters', () => {
    const now = Date.now();
    const files = [
        {
            id: 'fashion/sole/a.webp',
            metadata: {
                FileName: 'a.webp', FileType: 'image/webp', FileSize: '1', FileSizeBytes: 1048576,
                TimeStamp: 5000, Directory: 'fashion/sole/', Channel: 'Telegram',
                ChannelName: '图床', ListType: 'None', Label: 'None', Tags: ['Shoe', 'New'],
            },
        },
        {
            id: 'muse2api/video.mp4',
            metadata: {
                FileName: 'video.mp4', FileType: 'video/mp4', FileSize: '3', FileSizeBytes: 3145728,
                TimeStamp: 3000, Directory: 'muse2api/', Channel: 'HuggingFace',
                ChannelName: 'HF-1', ListType: 'Block', Label: 'adult', Tags: [], ExpiresAt: now + 60 * 60 * 1000,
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

    const query = options => queryIndexFiles(files, {
        count: -1,
        includeSubdirFiles: true,
        ...options,
    });

    it('excludes trashed files by default and lists only them in trash view', () => {
        assert.deepEqual(query({}).files.map(file => file.id), [
            'fashion/sole/a.webp', 'muse2api/video.mp4', 'root.bin',
        ]);
        assert.deepEqual(query({ trash: true }).files.map(file => file.id), ['muse2api/trashed.jpg']);
    });

    it('keeps source, expiry, size and untagged filters aligned with native queries', () => {
        assert.deepEqual(query({ sourceApp: ['Muse2API'] }).files.map(file => file.id), ['muse2api/video.mp4']);
        assert.equal(query({ expiry: ['soon'] }).totalCount, 1);
        assert.equal(query({ minSize: 2.5 }).totalCount, 1);
        assert.equal(query({ untagged: true }).totalCount, 2);
    });
});
