const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the actual inline app functions with a fake clipboard.
const source = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const functions = ['reviewImageToDataUrl', 'copyReviewImages', 'copyAllReview', 'copySelectedReview', 'toggleReviewItemSelection', 'handleReviewImageClick', 'clearReviewSelection'].map(name => {
    const match = source.match(new RegExp(`^        (?:async )?function ${name}\\([\\s\\S]*?^        }`, 'm'));
    assert.ok(match, `Missing app function ${name}`);
    return match[0];
}).join('\n');

const png = name => `data:image/png;base64,${name}`;

function harness(items) {
    const writes = [], statuses = [], opened = [];
    const selectBtn = { textContent: 'Select' };
    const app = {
        state: { reviewSelectMode: false, reviewItems: items.map((item, i) => ({ id: `r${i}`, src: png(`img${i}`), selected: false, ...item })) },
        reviewCopying: false,
        copyAllReviewBtn: { textContent: 'Copy All' },
        copySelectedReviewBtn: { textContent: 'Copy Selected' },
        console: { error() {} },
        Blob,
        Image: class { async decode() { if (this.src.includes('broken')) throw new Error('damaged'); } },
        ClipboardItem: class { constructor(data) { this.data = data; } },
        navigator: { clipboard: { write: async ([item]) => {
            const [[type, value]] = Object.entries(item.data);
            const blob = await value;
            writes.push({ type, content: typeof blob === 'string' ? blob : await blob.text() });
        } } },
        convertImageToBlob: async src => { if (src.includes('broken')) throw new Error('Failed to load image'); return src; },
        openReviewLightbox: id => opened.push(id),
        showReviewStatus: (message, type) => statuses.push({ message, type }),
        updateReviewUI() {},
        $: () => selectBtn
    };
    vm.createContext(app);
    vm.runInContext(functions, app);
    return { app, writes, statuses, opened, selectBtn };
}

test('Copy All puts every image in one copy, in the order shown, and keeps them in Review', async () => {
    const { app, writes, statuses } = harness([{}, {}, {}]);
    await app.copyAllReview();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].type, 'text/html');
    assert.deepEqual([...writes[0].content.matchAll(/base64,(\w+)"/g)].map(m => m[1]), ['img0', 'img1', 'img2']);
    assert.equal(app.state.reviewItems.length, 3);
    assert.equal(statuses.at(-1).type, 'success');
    assert.equal(app.copyAllReviewBtn.textContent, 'Copy All');
    assert.equal(app.reviewCopying, false);
});

test('Copy Selected copies only the selection, and a single image as a real picture', async () => {
    const { app, writes } = harness([{}, { selected: true }, { selected: true }]);
    await app.copySelectedReview();
    assert.doesNotMatch(writes[0].content, /img0/);
    assert.match(writes[0].content, /img1[\s\S]*img2/);
    app.toggleReviewItemSelection('r2');
    await app.copySelectedReview();
    assert.deepEqual(writes[1], { type: 'image/png', content: png('img1') });
});

test('unreadable images are skipped and reported', async () => {
    const { app, writes, statuses } = harness([{}, { src: png('broken') }, {}]);
    await app.copyAllReview();
    assert.doesNotMatch(writes[0].content, /broken/);
    assert.equal(statuses.at(-1).type, 'error');
    assert.match(statuses.at(-1).message, /Copied 2 of 3/);
});

test('failed copies are reported and unlock the buttons', async () => {
    const { app, writes, statuses } = harness([{ src: png('broken') }, { src: png('broken') }]);
    await app.copyAllReview();
    assert.equal(writes.length, 0);
    assert.match(statuses.at(-1).message, /Copy failed: None/);
    app.navigator = {};
    await app.copyAllReview();
    assert.match(statuses.at(-1).message, /cannot copy images/);
    assert.equal(app.reviewCopying, false);
});

test('ticking a box starts Select mode, where clicking an image picks it instead of opening it', () => {
    const { app, opened, selectBtn } = harness([{}, {}]);
    app.handleReviewImageClick('r0');
    assert.deepEqual(opened, ['r0']);
    app.toggleReviewItemSelection('r0');
    assert.equal(app.state.reviewSelectMode, true);
    assert.equal(selectBtn.textContent, 'Cancel');
    app.handleReviewImageClick('r1');
    assert.equal(opened.length, 1);
    assert.deepEqual(app.state.reviewItems.map(i => i.selected), [true, true]);
    app.clearReviewSelection();
    assert.deepEqual(app.state.reviewItems.map(i => i.selected), [false, false]);
});
