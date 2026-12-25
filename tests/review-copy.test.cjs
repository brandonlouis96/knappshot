const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the actual inline app functions with a fake clipboard.
const source = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const functions = ['reviewImageToDataUrl', 'planReviewSheet', 'buildReviewSheet', 'copyReviewImages', 'copyAllReview', 'copySelectedReview', 'copyAllReviewAsSheet', 'copySelectedReviewAsSheet', 'toggleReviewItemSelection', 'handleReviewImageClick', 'clearReviewSelection'].map(name => {
    const match = source.match(new RegExp(`^        (?:async )?function ${name}\\([\\s\\S]*?^        }`, 'm'));
    assert.ok(match, `Missing app function ${name}`);
    return match[0];
}).join('\n');

const png = name => `data:image/png;base64,${name}`;

function harness(items) {
    const writes = [], statuses = [], opened = [], drawn = [], texts = [];
    const selectBtn = { textContent: 'Select' };
    const app = {
        state: { reviewSelectMode: false, reviewItems: items.map((item, i) => ({ id: `r${i}`, src: png(`img${i}`), selected: false, ...item })) },
        reviewCopying: false,
        copyAllReviewBtn: { textContent: 'Copy All' },
        copySelectedReviewBtn: { textContent: 'Copy Selected' },
        copyAllSheetBtn: { textContent: 'Copy All as 1 Picture' },
        copySelectedSheetBtn: { textContent: 'Copy as 1 Picture' },
        document: { createElement: () => ({
            getContext: () => ({
                fillRect() {}, measureText: text => ({ width: text.length * 15 }),
                drawImage: img => drawn.push(img.src), fillText: text => texts.push(text)
            }),
            toBlob: done => done('sheet')
        }) },
        console: { error() {} },
        Blob,
        Image: class { naturalWidth = 1024; naturalHeight = 1024; async decode() { if (this.src.includes('broken')) throw new Error('damaged'); } },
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
    return { app, writes, statuses, opened, selectBtn, drawn, texts };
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

test('Copy as 1 Picture draws the chosen images on one numbered picture', async () => {
    const { app, writes, statuses, drawn, texts } = harness([
        { selected: true, fileLabel: 'hero' }, {}, { selected: true, fileLabel: 'x'.repeat(500) }
    ]);
    await app.copySelectedReviewAsSheet();
    assert.deepEqual(writes, [{ type: 'image/png', content: 'sheet' }]);
    assert.deepEqual(drawn, [png('img0'), png('img2')]);
    assert.deepEqual(texts.slice(0, 3), ['#1', 'hero', '#2']);
    assert.match(texts[3], /^x{5,100}…$/);
    assert.equal(statuses.at(-1).type, 'success');
    assert.equal(app.copySelectedSheetBtn.textContent, 'Copy as 1 Picture');
});

test('a sheet skips unreadable images and numbers the rest without gaps', async () => {
    const { app, statuses, texts } = harness([{}, { src: png('broken') }, {}]);
    await app.copyAllReviewAsSheet();
    assert.deepEqual(texts.filter(Boolean), ['#1', '#2']);
    assert.match(statuses.at(-1).message, /Copied 2 of 3/);
});

test('sheets fit every image inside the size limit for any count and shape', () => {
    const { app } = harness([]);
    for (const [width, height] of [[1024, 1024], [2048, 1152], [1152, 2048], [4096, 512], [512, 4096], [64, 64]]) {
        for (let n = 1; n <= 60; n++) {
            const plan = app.planReviewSheet(Array(n).fill({ width, height }));
            assert.ok(plan.width <= 2401 && plan.height <= 2430, `${n} at ${width}x${height}: ${plan.width}x${plan.height}`);
            assert.ok(plan.cols * plan.rows >= n);
            assert.ok(plan.cellW <= width);
        }
    }
    assert.equal(app.planReviewSheet(Array(4).fill({ width: 1024, height: 1024 })).cols, 2);
    assert.throws(() => app.planReviewSheet(Array(5000).fill({ width: 1024, height: 1024 })), /Select fewer/);
});
