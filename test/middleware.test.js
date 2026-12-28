import assert from 'node:assert/strict';
import { loadFunction } from './helpers/loadFunction.js';

describe('telemetry middleware', () => {
    let telemetryData;

    before(async () => {
        ({ telemetryData } = await loadFunction('functions/utils/middleware.js', {
            fetchOthersConfig: async () => ({}),
            checkDbConfig: () => ({}),
        }));
    });

    function context(next, sentryOverrides = {}) {
        let finished = 0;
        const sentry = {
            setTag() {},
            setContext() {},
            startTransaction() {
                return { finish() { finished += 1; } };
            },
            ...sentryOverrides,
        };
        return {
            request: new Request('https://test/upload', { method: 'POST' }),
            data: { telemetry: true, sentry },
            next,
            finished: () => finished,
        };
    }

    it('does not call next twice when the route handler throws', async () => {
        let calls = 0;
        const ctx = context(async () => {
            calls += 1;
            throw new Error('invalid form body');
        });

        const originalError = console.error;
        console.error = () => {};
        try {
            await assert.rejects(() => telemetryData(ctx), /invalid form body/);
        } finally {
            console.error = originalError;
        }
        assert.equal(calls, 1);
        assert.equal(ctx.finished(), 1);
    });

    it('still continues once when telemetry setup fails before the handler', async () => {
        let calls = 0;
        const ctx = context(async () => {
            calls += 1;
            return new Response('ok');
        }, {
            setTag() {
                throw new Error('sentry unavailable');
            },
        });

        const originalError = console.error;
        console.error = () => {};
        try {
            const response = await telemetryData(ctx);
            assert.equal(response.status, 200);
        } finally {
            console.error = originalError;
        }
        assert.equal(calls, 1);
        assert.equal(ctx.finished(), 0);
    });
});
