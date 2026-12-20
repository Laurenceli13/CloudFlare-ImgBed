import assert from 'node:assert/strict';
import { loadFunction, memoryDatabase } from './helpers/loadFunction.js';
import { createContext } from './helpers/context.js';

describe('API token management', () => {
    let db;
    let route;

    beforeEach(async () => {
        db = memoryDatabase();
        route = await loadFunction('functions/api/manage/apiTokens.js', {
            getDatabase: () => db,
            filterAutoDeleteTokens: tokens => ({ toDelete: [], toKeep: tokens }),
        });
    });

    it('returns the full token in the admin list so existing tokens can be copied again', async () => {
        const createResponse = await route.onRequest(createContext('https://test/api/manage/apiTokens', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: 'existing',
                owner: 'admin',
                permissions: ['upload', 'list'],
            }),
        }));
        const created = await createResponse.json();
        assert.match(created.token, /^imgbed_[0-9a-f]{64}$/);

        const listResponse = await route.onRequest(createContext('https://test/api/manage/apiTokens'));
        const { tokens } = await listResponse.json();
        assert.equal(tokens.length, 1);
        assert.equal(tokens[0].id, created.id);
        assert.equal(tokens[0].token, created.token);
    });
});
