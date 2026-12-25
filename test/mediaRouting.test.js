import assert from 'node:assert/strict';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import * as fileExpiryHelpers from '../functions/utils/fileExpiryHelpers.js';
import {
    createEmptyMediaRouting,
    normalizeMediaRouting,
    resolveUploadChannelRoute,
    toInternalUploadChannel,
    validateMediaRouting,
} from '../functions/utils/mediaRouting.js';

describe('media routing', () => {
    it('normalizes persisted routing and validates new configuration', () => {
        const normalized = normalizeMediaRouting({
            image: { channel: 'HuggingFace', channelName: '  hf-main  ' },
            video: { channel: 'telegram', channelName: null },
            audio: { channel: 'unsupported', channelName: 'ignored' },
            file: null,
        });
        assert.deepEqual(normalized, {
            image: { channel: 'huggingface', channelName: 'hf-main' },
            video: { channel: 'telegram', channelName: '' },
            audio: { channel: '', channelName: '' },
            file: { channel: '', channelName: '' },
        });
        assert.deepEqual(createEmptyMediaRouting(), {
            image: { channel: '', channelName: '' },
            video: { channel: '', channelName: '' },
            audio: { channel: '', channelName: '' },
            file: { channel: '', channelName: '' },
        });

        assert.equal(validateMediaRouting({
            image: { channel: 'huggingface', channelName: 'hf-main' },
        }).config.image.channelName, 'hf-main');
        assert.ok(validateMediaRouting({ video: { channel: 'ftp' } }).error);
        assert.ok(validateMediaRouting({ audio: { channel: '', channelName: 'missing' } }).error);
        assert.ok(validateMediaRouting([]).error);
    });

    it('prefers a configured usable channel and falls back when it is unavailable', () => {
        const uploadConfig = {
            telegram: { channels: [{ name: 'tg-main', enabled: true }] },
            cfr2: { channels: [{ name: 'r2-main', enabled: true }] },
            s3: { channels: [{ name: 's3-main', enabled: true }] },
            discord: { channels: [] },
            huggingface: { channels: [{ name: 'hf-main', enabled: true }] },
            webdav: { channels: [{ name: 'dav-main', enabled: true }] },
            mediaRouting: {
                image: { channel: 'huggingface', channelName: 'hf-main' },
                video: { channel: 'telegram', channelName: '' },
                audio: { channel: '', channelName: '' },
                file: { channel: 'webdav', channelName: 'missing-channel' },
            },
        };

        assert.deepEqual(
            resolveUploadChannelRoute(uploadConfig, 'image/png', 'telegram', 'tg-main'),
            { category: 'image', channel: 'huggingface', channelName: 'hf-main', routed: true }
        );
        assert.deepEqual(
            resolveUploadChannelRoute(uploadConfig, 'video/mp4', 'cfr2', 'r2-main'),
            { category: 'video', channel: 'telegram', channelName: '', routed: true }
        );
        assert.deepEqual(
            resolveUploadChannelRoute(uploadConfig, 'audio/mpeg', 'cfr2', 'r2-main'),
            { category: 'audio', channel: 'cfr2', channelName: 'r2-main', routed: false }
        );
        assert.deepEqual(
            resolveUploadChannelRoute(uploadConfig, 'application/pdf', 's3', 's3-main'),
            { category: 'file', channel: 's3', channelName: 's3-main', routed: false }
        );
        assert.deepEqual(
            resolveUploadChannelRoute(uploadConfig, 'image/png', 'external', ''),
            { category: 'image', channel: 'external', channelName: '', routed: false }
        );

        uploadConfig.huggingface.channels[0].enabled = false;
        assert.deepEqual(
            resolveUploadChannelRoute(uploadConfig, 'image/png', 'cfr2', 'r2-main'),
            { category: 'image', channel: 'cfr2', channelName: 'r2-main', routed: false }
        );
        assert.equal(toInternalUploadChannel('huggingface'), 'HuggingFace');
        assert.equal(toInternalUploadChannel('external'), 'External');
        assert.equal(toInternalUploadChannel('unknown'), 'TelegramNew');
    });

    it('persists media routing in upload settings and exposes it to the client', async () => {
        const db = memoryDatabase();
        const route = await loadFunction('functions/api/manage/sysConfig/upload.js', {
            getDatabase: () => db,
            normalizeWebDAVHeaders: headers => headers,
            normalizeS3UserAgent: value => value,
            ...fileExpiryHelpers,
        });
        const current = await route.getUploadConfig(db, {});
        current.mediaRouting.image = { channel: 'huggingface', channelName: 'hf-main' };

        const saved = await route.onRequest({
            request: new Request('https://test/api/manage/sysConfig/upload', {
                method: 'POST',
                body: JSON.stringify(current),
            }),
            env: {},
        });
        assert.equal(saved.status, 200);
        const stored = JSON.parse(await db.get('manage@sysConfig@upload'));
        assert.deepEqual(stored.mediaRouting.image, { channel: 'huggingface', channelName: 'hf-main' });

        const userConfigRoute = await loadFunction('functions/api/userConfig.js', {
            fetchPageConfig: async () => ({ config: [] }),
            fetchUploadConfig: async () => ({
                fileExpiry: { enabled: false },
                mediaRouting: stored.mediaRouting,
            }),
            checkDatabaseConfig: () => ({ usingKV: false, usingD1: true }),
        });
        const response = await userConfigRoute.onRequest({ env: {} });
        const body = await response.json();
        assert.deepEqual(body.mediaRouting.image, { channel: 'huggingface', channelName: 'hf-main' });
        assert.deepEqual(body.mediaRouting.video, { channel: '', channelName: '' });
    });
});
