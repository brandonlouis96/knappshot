const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

// Exercise the actual inline app functions with fake network and UI boundaries.
// No API keys or paid requests are needed.
const source = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const names = [
    'getOpenAIModelCapabilities', 'getOpenAIQuality', 'getOpenAISize',
    'base64ToBlob', 'estimateOpenAICost', 'openAIGenerate',
    'enqueueOpenAIImages', 'removeFromQueue', 'moveQueueItem',
    'clearFinishedQueue', 'pauseQueue', 'resumeQueue', 'retryQueueItem',
    'isOpenAIQuotaError', 'generateQueuedImage', 'processQueue'
];
const functions = names.map(name => {
    const match = source.match(new RegExp(`^        (?:async )?function ${name}\\([\\s\\S]*?^        }`, 'm'));
    assert.ok(match, `Missing app function ${name}`);
    return match[0];
}).join('\n');

function successfulResponse() {
    return new Response(JSON.stringify({
        data: [{ b64_json: 'dGVzdA==' }],
        usage: { input_tokens_details: { image_tokens: 200, text_tokens: 100 }, output_tokens: 1000 }
    }), { headers: { 'Content-Type': 'application/json' } });
}

function apiError(status, code, message = code) {
    return new Response(JSON.stringify({ error: { code, message } }), {
        status, headers: { 'Content-Type': 'application/json' }
    });
}

function harness() {
    const fields = {
        openaiApiKey: { value: 'test-key' },
        batchLabelInput: { value: 'Product shots' },
        fileLabelInput: { value: 'hero' }
    };
    const requests = [], review = [], waits = [];
    const app = {
        state: { queue: [], isProcessing: false, queuePauseRequested: false, referenceImages: [],
            selectedQuality: 'max', selectedAspectRatio: '4:5', selectedResolution: '2K' },
        apiEndpointInput: { value: 'gpt-image-2.5-flare' },
        $: id => fields[id], crypto: webcrypto, FormData, Blob, Response, atob,
        queueCredentials: new Map(), queueRetryWake: null,
        queuePanel: { classList: { remove() {} } },
        buildFullPrompt: prompt => `Captured instructions: ${prompt}`,
        updateQueueUI() {}, showQueuePanel() {}, showStatus() {},
        addNotification() {}, pulseReviewBadge() {},
        addToReview: async (...args) => review.push(args),
        fetch: async (url, init) => { requests.push({ url, ...init }); return successfulResponse(); },
        waitForQueueRetry: async ms => { waits.push(ms); },
    };
    vm.createContext(app);
    vm.runInContext(functions, app);
    return { app, fields, requests, review, waits };
}

test('queued edits retain model, quality, images and labels after editor changes', async () => {
    const { app, requests, review } = harness();
    const input = { base64: 'bWFpbg==', mimeType: 'image/png' };
    app.state.referenceImages = [{ base64: 'cmVm', mimeType: 'image/jpeg' }];
    app.enqueueOpenAIImages('Keep the logo', [input], 2, { start: false });
    app.apiEndpointInput.value = 'gpt-image-2.5-sunburst';
    app.state.selectedQuality = 'low';
    app.state.selectedAspectRatio = '1:1';
    input.base64 = 'changed';
    app.state.referenceImages[0].base64 = 'changed';
    await app.processQueue();
    assert.equal(requests.length, 2);
    for (const request of requests) {
        assert.ok(request.url.endsWith('/images/edits'));
        assert.equal(request.body.get('model'), 'gpt-image-2.5-flare');
        assert.equal(request.body.get('quality'), 'max');
        assert.equal(request.body.get('n'), '1');
        assert.equal(request.body.get('size'), '1632x2048');
        assert.equal(request.body.getAll('image[]').length, 2);
        assert.equal(await request.body.getAll('image[]')[0].text(), 'main');
        assert.equal(await request.body.getAll('image[]')[1].text(), 'ref');
    }
    assert.equal(review.length, 2);
    assert.equal(review[0][1], 'Keep the logo');
    assert.equal(review[0][3], 'Product shots');
    assert.equal(review[0][4], 'hero');
    assert.ok(Math.abs(app.state.queue[0].cost.total - 0.0321) < 1e-10, 'Standard pricing, without a batch discount');
    assert.equal(app.queueCredentials.size, 0, 'Completed credentials released');
});

test('pause finishes the current image and resume does not regenerate completed images', async () => {
    const { app, review, fields } = harness();
    let completeFirst;
    const calls = [];
    app.fetch = async (url, init) => {
        calls.push(init);
        if (calls.length === 1) return new Promise(resolve => { completeFirst = resolve; });
        return successfulResponse();
    };
    app.enqueueOpenAIImages('New image', [], 3, { start: false });
    const run = app.processQueue();
    app.pauseQueue();
    completeFirst(successfulResponse());
    await run;
    assert.equal(calls.length, 1);
    assert.equal(review.length, 1);
    assert.equal(app.state.queue.filter(i => i.status === 'pending').length, 2);
    fields.openaiApiKey.value = 'updated-test-key';
    await app.resumeQueue();
    assert.equal(calls.length, 3);
    assert.equal(review.length, 3);
    assert.equal(calls[1].headers.Authorization, 'Bearer updated-test-key');
});

test('rate limits retry with backoff, while quota failures pause immediately', async () => {
    const { app, waits, review } = harness();
    let calls = 0;
    app.fetch = async () => ++calls === 1 ? apiError(429, 'rate_limit_exceeded') : successfulResponse();
    app.enqueueOpenAIImages('Draft', [], 1, { start: false });
    await app.processQueue();
    assert.equal(calls, 2);
    assert.deepEqual(waits, [5000]);
    assert.equal(review.length, 1);

    app.fetch = async () => { calls++; return apiError(429, 'insufficient_quota'); };
    app.enqueueOpenAIImages('More drafts', [], 3, { start: false });
    await app.processQueue();
    assert.equal(calls, 3);
    assert.equal(waits.length, 1);
    assert.equal(app.state.queue.filter(i => i.status === 'pending').length, 2);
    assert.equal(app.state.queuePauseRequested, true);
});

test('authentication and ambiguous network failures are never retried automatically', async () => {
    for (const response of [() => apiError(401, 'invalid_api_key'), () => { throw new TypeError('Failed to fetch'); }]) {
        const { app, waits } = harness();
        let calls = 0;
        app.fetch = async () => { calls++; return response(); };
        app.enqueueOpenAIImages('Draft', [], 2, { start: false });
        await app.processQueue();
        assert.equal(calls, 1);
        assert.equal(waits.length, 0);
        assert.equal(app.state.queue[0].status, 'failed');
        assert.equal(app.state.queue[1].status, 'pending');
    }
});

test('temporary API failures have a bounded retry count', async () => {
    const { app, waits } = harness();
    let calls = 0;
    app.fetch = async () => { calls++; return apiError(503, 'server_is_overloaded'); };
    app.enqueueOpenAIImages('Draft', [], 2, { start: false });
    await app.processQueue();
    assert.equal(calls, 3);
    assert.deepEqual(waits, [5000, 10000]);
    assert.equal(app.state.queue[1].status, 'pending');
});

test('retrying a save failure reuses the generated image without another charge', async () => {
    const { app, requests } = harness();
    app.addToReview = async () => { throw new Error('Storage full'); };
    const [id] = app.enqueueOpenAIImages('Draft', [], 1, { start: false });
    await app.processQueue();
    assert.equal(requests.length, 1);
    assert.equal(app.state.queue[0].status, 'failed');
    app.clearFinishedQueue();
    assert.equal(app.state.queue.length, 1, 'Unstored output remains recoverable');
    let saves = 0;
    app.addToReview = async () => { saves++; };
    app.retryQueueItem(id);
    await app.resumeQueue();
    assert.equal(requests.length, 1);
    assert.equal(saves, 1);
    assert.equal(app.state.queue[0].status, 'completed');
});

test('removing/reordering pending work does not skip other requests', async () => {
    const { app, requests } = harness();
    const ids = app.enqueueOpenAIImages('Draft', [], 3, { start: false });
    app.moveQueueItem(ids[2], 'up');
    app.removeFromQueue(ids[0]);
    await app.processQueue();
    assert.equal(requests.length, 2);
    assert.equal(app.state.queue.every(i => i.status === 'completed'), true);
});

test('invalid counts/models fail before queuing any paid work', () => {
    const { app, requests } = harness();
    for (const count of [0, -1, 1.5, 51, NaN]) assert.throws(() => app.enqueueOpenAIImages('Draft', [], count), /whole number/);
    app.apiEndpointInput.value = 'gemini-3-pro';
    assert.throws(() => app.enqueueOpenAIImages('Draft', [], 1), /OpenAI image model/);
    assert.equal(requests.length, 0);
    assert.equal(app.state.queue.length, 0);
});
