const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the actual inline app functions with fake image, ZIP and gallery boundaries.
const source = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const functions = ['buildReviewZip', 'downloadAndSaveAllReview', 'buildReviewFilename'].map(name => {
    const match = source.match(new RegExp(`^        (?:async )?function ${name}\\([\\s\\S]*?^        }`, 'm'));
    assert.ok(match, `Missing app function ${name}`);
    return match[0];
}).join('\n');

function harness(items) {
    const events = [], downloads = [], statuses = [], zips = [];
    const app = {
        state: { reviewItems: items.map((item, i) => ({ id: `r${i}`, src: `data:${i}`, generatedAt: i, ...item })) },
        reviewBulkSaving: false,
        downloadSaveAllBtn: { textContent: 'Download All + Save to Gallery' },
        console: { error() {} },
        JSZip: class {
            constructor() { this.files = {}; zips.push(this.files); }
            file(name, blob) { this.files[name] = blob; }
            async generateAsync() { return this.files; }
        },
        convertImageToBlob: async src => { if (src === 'broken') throw new Error('Failed to load image'); return src; },
        triggerDownload: (blob, name) => { events.push('download'); downloads.push({ blob, name }); },
        approveReviewItem: async id => {
            events.push(`save ${id}`);
            app.state.reviewItems = app.state.reviewItems.filter(i => i.id !== id);
            return true;
        },
        showReviewStatus: (message, type) => statuses.push({ message, type }),
        updateReviewUI() {}
    };
    vm.createContext(app);
    vm.runInContext(functions, app);
    return { app, events, downloads, statuses, zips };
}

test('downloads everything before moving anything to the gallery', async () => {
    const { app, events, downloads, statuses } = harness([
        { batchLabel: 'Summer', fileLabel: 'hero' }, { batchLabel: 'Summer', fileLabel: 'side view' }
    ]);
    await app.downloadAndSaveAllReview();
    assert.deepEqual(events, ['download', 'save r0', 'save r1']);
    assert.equal(downloads[0].name, 'Summer.zip');
    assert.deepEqual(Object.keys(downloads[0].blob), ['hero.png', 'side-view.png']);
    assert.equal(app.state.reviewItems.length, 0);
    assert.equal(statuses.at(-1).type, 'success');
    assert.equal(statuses.at(-1).message, 'Downloaded 2 and saved 2 of 2 images to gallery!');
    assert.equal(app.reviewBulkSaving, false);
    assert.equal(app.downloadSaveAllBtn.textContent, 'Download All + Save to Gallery');
});

test('images with clashing names all make it into the ZIP', async () => {
    const { app, downloads } = harness([
        { fileLabel: 'hero' }, { fileLabel: 'hero' }, { batchLabel: 'hero 2' }, { fileLabel: 'Hero' }
    ]);
    await app.downloadAndSaveAllReview();
    assert.equal(Object.keys(downloads[0].blob).length, 4);
});

test('unreadable images stay in Review and are reported', async () => {
    const { app, downloads, statuses } = harness([{ fileLabel: 'good' }, { fileLabel: 'bad', src: 'broken' }]);
    await app.downloadAndSaveAllReview();
    assert.deepEqual(Object.keys(downloads[0].blob), ['good.png']);
    assert.deepEqual(app.state.reviewItems.map(i => i.fileLabel), ['bad']);
    assert.equal(statuses.at(-1).type, 'error');
});

test('a failed ZIP leaves every image in Review', async () => {
    const { app, events, statuses } = harness([{}, {}]);
    app.JSZip = class { file() {} async generateAsync() { throw new Error('out of memory'); } };
    await app.downloadAndSaveAllReview();
    assert.deepEqual(events, []);
    assert.equal(app.state.reviewItems.length, 2);
    assert.equal(statuses.at(-1).type, 'error');
    assert.equal(app.reviewBulkSaving, false);
});

test('gallery save failures are reported, and new arrivals and repeat clicks are left alone', async () => {
    const { app, downloads, statuses } = harness([{}, {}]);
    const approve = app.approveReviewItem;
    app.approveReviewItem = async id => {
        if (id === 'r0') { app.state.reviewItems.unshift({ id: 'new' }); return false; }
        return approve(id);
    };
    await Promise.all([app.downloadAndSaveAllReview(), app.downloadAndSaveAllReview()]);
    assert.equal(downloads.length, 1);
    assert.deepEqual(app.state.reviewItems.map(i => i.id), ['new', 'r0']);
    assert.match(statuses.at(-1).message, /saved 1 of 2.*1 could not be saved/);
});
