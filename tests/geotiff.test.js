import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { writeArrayBuffer } from 'geotiff';
import { getGeoTiffPolicy, validateGeoTiffFile } from '../src/services/geotiff-policy.js';
import { openGeoTiff, readGeoTiffTile } from '../src/services/geotiff-reader.js';
import { planGeoTiffStripPyramid, prepareGeoTiffStripPyramid, readPreparedGeoTiffTile } from '../src/services/geotiff-strip-pyramid.js';
import { readRasterCrs } from '../src/services/geotiff-crs.js';
import { openGeoTiffReader } from '../src/services/geotiff-worker-client.js';
import { createGeoTiffTileLoader } from '../src/services/geotiff-tile-cache.js';
import { beginGeoTiffOutputFrame, planGeoTiffFrames, releaseGeoTiffFrame, reserveGeoTiffCanvases } from '../src/services/geotiff-render-budget.js';

const desktop = getGeoTiffPolicy({ platform: 'Win32', maxTouchPoints: 0 });
const constrained = getGeoTiffPolicy({ platform: 'Win32', maxTouchPoints: 5 });
const fixture = name => readFile(new URL(`./fixtures/geotiff/${name}.tif`, import.meta.url));
const file = (bytes, name = 'raster.tif') => new File([bytes], name);
const pixel = (data, width, x, y) => [...data.subarray((y * width + x) * 4, (y * width + x + 1) * 4)];

test('GeoTIFF source requests share one worker read and cancel independently', async () => {
    const reads = [];
    const reader = {
        read(request) { return new Promise(resolve => reads.push({ ...request, resolve })); },
        close() {}
    };
    const tiles = createGeoTiffTileLoader(reader, desktop, [8]);
    try {
        const first = new AbortController();
        const queued = new AbortController();
        const live = tiles.load(0, 0, 0, [1, 1], first.signal);
        const output = tiles.load(0, 0, 0, [1, 1], new AbortController().signal);
        const stale = tiles.load(0, 1, 0, [1, 1], queued.signal);
        first.abort();
        queued.abort();
        await assert.rejects(live, { name: 'AbortError' });
        await assert.rejects(stale, { name: 'AbortError' });
        const data = new Uint8Array([4, 3, 2, 1]);
        reads[0].resolve(data);
        assert.equal(await output, data);
        assert.equal(await tiles.load(0, 0, 0, [1, 1], new AbortController().signal), data);
        assert.equal(reads.length, 1);
    } finally {
        tiles.close();
    }
});

test('GeoTIFF decoded arrays have a shared byte limit and are released with their dataset', async () => {
    const policy = { ...desktop, sourceCacheBytes: 8 };
    const create = () => createGeoTiffTileLoader({ async read() { return new Uint8Array(4); }, close() {} }, policy, [8]);
    const left = create();
    const right = create();
    const signal = new AbortController().signal;
    try {
        const a = await left.load(0, 0, 0, [1, 1], signal);
        const b = await right.load(0, 0, 0, [1, 1], signal);
        assert.notEqual(a, b);
        assert.equal(await left.load(0, 0, 0, [1, 1], signal), a);
        await left.load(0, 1, 0, [1, 1], signal);
        assert.equal(await left.load(0, 0, 0, [1, 1], signal), a);
        assert.notEqual(await right.load(0, 0, 0, [1, 1], signal), b);
        left.close();
        await assert.rejects(left.load(0, 0, 0, [1, 1], signal), { name: 'AbortError' });
    } finally {
        left.close();
        right.close();
    }
});

test('GeoTIFF live frames preempt an over-budget output and release reservations', () => {
    const policy = { ...desktop, projectedBytes: 100, liveProjectedReserve: 25, surfaceBytes: 100 };
    const live = {}, output = {};
    const layout = (layer, frameBytes, retainedBytes) =>
        new Map([[layer, { frameBytes, retainedBytes, surfaceBytes: 20 }]]);
    const scope = beginGeoTiffOutputFrame(policy);
    const release = reserveGeoTiffCanvases(50, policy);
    try {
        assert.equal(planGeoTiffFrames([live], layout(live, 25, 35), policy), true);
        const requested = layout(output, 60, 95);
        assert.equal(planGeoTiffFrames([output], requested, policy, scope), true);
        assert.equal(requested.get(output).retainedBytes, 60);
        assert.throws(() => reserveGeoTiffCanvases(11, policy), { name: 'RasterBudgetError' });
        assert.equal(planGeoTiffFrames([live], layout(live, 45, 45), policy), true);
        assert.equal(scope.signal.reason.name, 'RasterBudgetError');
    } finally {
        scope.close();
        releaseGeoTiffFrame(live);
        release();
    }
    reserveGeoTiffCanvases(100, policy)();
});

test('GeoTIFF checks encoded limits before accessing data', async () => {
    assert.equal(desktop.fileMiB, 512);
    assert.equal(constrained.fileMiB, 128);
    for (const policy of [desktop, constrained]) {
        const size = policy.fileMiB * 1024 ** 2;
        assert.doesNotThrow(() => validateGeoTiffFile({ name: 'scene.TIFF', size }, policy));
        await assert.rejects(openGeoTiff({ name: 'scene.tif', size: size + 1, slice: () => assert.fail('Unexpected read') }, policy), { code: 'limit', message: /Clip the raster/ });
    }
    assert.throws(() => validateGeoTiffFile({ name: 'scene.png', size: 10 }, desktop), { code: 'format', message: /\.tif/ });
});

test('admission rejects dimensions, area, strip bytes, directory and overview limits', async () => {
    const gray = file(await fixture('gray-utm-lzw'));
    const cog = file(await fixture('rgba-cog'));
    for (const override of [{ axis: 127 }, { pixels: 16383 }]) {
        await assert.rejects(openGeoTiff(gray, { ...constrained, ...override }), { code: 'limit', message: /Raster dimensions are 128/ });
    }
    await assert.rejects(openGeoTiff(gray, { ...constrained, blockBytes: 4095 }), /decoded block/);
    await assert.rejects(openGeoTiff(gray, { ...constrained, noOverviewPixels: 16000 }), /internal tiled overviews/);
    await assert.rejects(openGeoTiff(cog, { ...constrained, noOverviewPixels: 100000, overviewAxis: 128 }), /internal tiled overviews/);
    await assert.rejects(openGeoTiff(cog, { ...constrained, directories: 2 }), /directory chain/);
    await assert.rejects(openGeoTiff(cog, { ...constrained, metadataBytes: 1000 }), /metadata exceeds/);
});

test('metadata is bounded and TIFF arrays and formats are validated before decode', async () => {
    const source = await fixture('gray-utm-lzw');
    function edit(callback) {
        const bytes = Buffer.from(source);
        const start = bytes.readUInt32LE(4);
        const entries = Array.from({ length: bytes.readUInt16LE(start) }, (_, i) => start + 2 + i * 12);
        callback(bytes, id => entries.find(offset => bytes.readUInt16LE(offset) === id));
        return file(bytes);
    }
    await assert.rejects(openGeoTiff(file(Buffer.alloc(20)), desktop), { code: 'format', message: /TIFF signature/ });
    await assert.rejects(openGeoTiff(edit(bytes => bytes.writeUInt16LE(43, 2)), desktop), { code: 'format', message: /BigTIFF/ });
    await assert.rejects(openGeoTiff(edit(bytes => bytes.writeUInt32LE(bytes.length, 4)), desktop), { code: 'corrupt', message: /points outside the file/ });
    await assert.rejects(openGeoTiff(edit((bytes, tag) => bytes.writeUInt16LE(16, tag(258) + 8)), desktop), { code: 'format', message: /unsigned 8-bit/ });
    await assert.rejects(openGeoTiff(edit((bytes, tag) => bytes.writeUInt16LE(7, tag(259) + 8)), desktop), /LZW, or Deflate/);
    await assert.rejects(openGeoTiff(edit((bytes, tag) => bytes.writeUInt16LE(65000, tag(34735))), desktop), { code: 'crs', message: /embedded CRS/ });
    const prs92 = edit((bytes, tag) => {
        const entry = tag(34735);
        const offset = bytes.readUInt32LE(entry + 8);
        const count = bytes.readUInt16LE(offset + 6);
        for (let key = offset + 8; key < offset + 8 + count * 8; key += 8) {
            const value = { 2048: 4683, 2050: 6683, 3072: 32767 }[bytes.readUInt16LE(key)];
            if (value) bytes.writeUInt16LE(value, key + 6);
        }
    });
    await assert.rejects(openGeoTiff(prs92, desktop), { code: 'crs', message: /GeoKeys do not establish PRS92/ });
    await assert.rejects(openGeoTiff(edit((bytes, tag) => bytes.writeDoubleLE(5000, bytes.readUInt32LE(tag(33550) + 8))), desktop), /Resample to square pixels/);
    await assert.rejects(openGeoTiff(edit((bytes, tag) => bytes.writeUInt32LE(0xfffffff0, tag(273) + 4)), desktop), /metadata exceeds/);
    await assert.rejects(openGeoTiff(edit((bytes, tag) => bytes.writeUInt32LE(1, tag(279) + 4)), desktop), { code: 'corrupt', message: /block index/ });
    const rgba = Buffer.from(await fixture('rgba-cog'));
    const ifd = rgba.readUInt32LE(4);
    for (let i = 0; i < rgba.readUInt16LE(ifd); i++) {
        const entry = ifd + 2 + i * 12;
        if (rgba.readUInt16LE(entry) === 338) rgba.writeUInt16LE(1, entry + 8);
    }
    await assert.rejects(openGeoTiff(file(rgba), desktop), { code: 'format', message: /matching tiled internal overviews/ });
});

test('LZW grayscale and RGB preserve NoData while retaining valid partial-channel values', async () => {
    for (const [name, epsg, valid, width] of [
        ['gray-utm-lzw', 32651, [180, 180, 180, 255], 128],
        ['rgb-mercator', 3857, [0, 200, 40, 255], 32]
    ]) {
        const { metadata, levels } = await openGeoTiff(file(await fixture(name)), desktop);
        assert.equal(metadata.projectionCode, `EPSG:${epsg}`);
        const data = await readGeoTiffTile(levels[0], 0, 0, width, width);
        assert.deepEqual(pixel(data, width, width / 4, width / 2), valid);
        assert.deepEqual(pixel(data, width, width * 3 / 4, width / 2), [0, 0, 0, 0]);
    }
});

test('PRS92 requires a verified UTM conversion and consistent GeoKeys', () => {
    const base = {
        GTModelTypeGeoKey: 1, GeographicTypeGeoKey: 4683, GeogGeodeticDatumGeoKey: 6683,
        GeogEllipsoidGeoKey: 7008, GeogAngularUnitsGeoKey: 9102, ProjLinearUnitsGeoKey: 9001,
        ProjectedCSTypeGeoKey: 32767, ProjectionGeoKey: 16051
    };
    const numeric = { ProjectionGeoKey: 32767, ProjCoordTransGeoKey: 1, ProjNatOriginLongGeoKey: 123,
        ProjNatOriginLatGeoKey: 0, ProjFalseEastingGeoKey: 500000, ProjFalseNorthingGeoKey: 0, ProjScaleAtNatOriginGeoKey: 0.9996 };
    const read = (overrides, directory = [1, 1, 0, 0]) => readRasterCrs({
        fileDirectory: { getValue: () => directory }, getGeoKeys: () => ({ ...base, ...overrides })
    });
    assert.equal(read().code, 'PRS92:UTM51N');
    assert.equal(read({ ...numeric, GeographicTypeGeoKey: 32767 }).code, 'PRS92:UTM51N');
    for (const contradictory of [
        { ProjectedCSTypeGeoKey: 3124 }, { ProjectedCSTypeGeoKey: 32651 }, { GeographicTypeGeoKey: 4326 },
        { GeographicTypeGeoKey: 32767, GeogGeodeticDatumGeoKey: undefined }, { ProjectionGeoKey: 16151 },
        { ...numeric, ProjFalseNorthingGeoKey: undefined }, { ...numeric, ProjScaleAtNatOriginGeoKey: 0.99995 },
        { ProjScaleAtNatOriginGeoKey: 0.99995 }, { ProjCenterLongGeoKey: 124 }, { GeogEllipsoidGeoKey: 7030 },
        { GeogPrimeMeridianLongGeoKey: 1 }, { ProjLinearUnitSizeGeoKey: 2 }, { GeogTOWGS84GeoKey: [0, 0, 0] },
        { VerticalDatumGeoKey: 5100 },
        { ProjectionGeoKey: undefined, PCSCitationGeoKey: 'PRS_1992_UTM_Zone_51N' }
    ]) assert.throws(() => read(contradictory), { code: 'crs' });
    assert.throws(() => read({}, [1, 1, 0, 2, 3074, 0, 1, 16051, 3074, 0, 1, 16151]), /duplicate keys/);
});

test('local file I/O errors preserve their cause both at the header and during TIFF parsing', async () => {
    const cause = new DOMException('The file was moved.', 'NotReadableError');
    for (const failAfter of [0, 2]) {
        const tif = file(await fixture('rgb-mercator'));
        const slice = tif.slice.bind(tif);
        let calls = 0;
        tif.slice = (...args) => ++calls > failAfter ? { arrayBuffer: () => Promise.reject(cause) } : slice(...args);
        await assert.rejects(openGeoTiff(tif, desktop), error => error.code === 'file' && error.cause === cause);
    }
});

test('reader timeout, failure and cancellation settle requests and terminate their worker', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const diagnostics = t.mock.method(console, 'error', () => {});
    const original = globalThis.Worker;
    const workers = [];
    globalThis.Worker = class {
        constructor() { workers.push(this); }
        postMessage(message) { this.sent = message; }
        terminate() { this.terminated = true; }
        reply(data) { this.onmessage?.({ data }); }
    };
    t.after(() => { globalThis.Worker = original; });

    const start = () => {
        const reader = openGeoTiffReader('/worker.js');
        return { reader, worker: workers.at(-1), read: reader.read({ file: {} }) };
    };
    const startup = start();
    assert.equal(startup.worker.sent, undefined);
    t.mock.timers.tick(15000);
    await assert.rejects(startup.read, { code: 'timeout', message: /did not start/ });
    assert.ok(startup.worker.terminated);
    const reading = start();
    reading.worker.reply({ type: 'ready' });
    assert.equal(reading.worker.sent.id, 1);
    t.mock.timers.tick(15000);
    await assert.rejects(reading.read, { code: 'timeout', message: /No read completed/ });
    assert.ok(reading.worker.terminated);

    const unexpected = start();
    unexpected.worker.reply({ type: 'ready' });
    unexpected.worker.reply({ id: 1, error: { code: 'worker', detail: 'Retry.' }, diagnostic: { name: 'TypeError' } });
    await assert.rejects(unexpected.read, { code: 'worker' });
    assert.ok(unexpected.worker.terminated);
    assert.throws(() => unexpected.reader.assertOpen(), { code: 'worker' });

    const cancelled = start();
    cancelled.worker.reply({ type: 'ready' });
    const late = cancelled.worker.onmessage;
    cancelled.reader.close();
    late({ data: { id: 1, value: { extent: [0, 0, 1, 1] } } });
    await assert.rejects(cancelled.read, { name: 'AbortError' });
    assert.ok(cancelled.worker.terminated);
    assert.equal(cancelled.worker.onmessage, null);

    const structured = start();
    structured.worker.reply({ type: 'ready' });
    structured.worker.reply({ id: 0, value: 'stale' });
    structured.worker.reply({ id: 1, error: { code: 'limit', detail: 'Clip the raster.' } });
    await assert.rejects(structured.read, { code: 'limit', detail: 'Clip the raster.' });
    structured.reader.close();
    assert.ok(structured.worker.terminated);
    t.mock.timers.tick(15000);

    const preparing = openGeoTiffReader('/worker.js');
    const worker = workers.at(-1);
    worker.reply({ type: 'ready' });
    const progress = [];
    const pending = preparing.read({ prepare: true }, percent => progress.push(percent));
    worker.reply({ id: 0, progress: 95 });
    worker.reply({ id: 1, progress: 5 });
    t.mock.timers.tick(15000);
    assert.equal(worker.terminated, undefined);
    assert.deepEqual(progress, [5]);
    t.mock.timers.tick(45000);
    await assert.rejects(pending, { code: 'timeout', message: /within 60 seconds/ });
    assert.ok(worker.terminated);
    assert.deepEqual(diagnostics.mock.calls.map(call => call.arguments[1].phase), ['startup', 'metadata', 'metadata', 'preparation']);
});

test('Deflate COG reads only the requested overview tile and preserves straight alpha', async () => {
    const tif = file(await fixture('rgba-cog'));
    const ranges = [];
    const slice = tif.slice.bind(tif);
    tif.slice = (start, end) => { ranges.push([start, end]); return slice(start, end); };
    tif.arrayBuffer = () => assert.fail('Unexpected full-file read');
    const { metadata, levels } = await openGeoTiff(tif, desktop);
    assert.deepEqual(metadata.dimensions, [[256, 256], [512, 512], [1024, 1024]]);
    const reads = ranges.length;
    const data = await readGeoTiffTile(levels[0], 0, 0, 256, 256);
    assert.equal(ranges.length - reads, 1);
    assert.ok(ranges.at(-1)[1] - ranges.at(-1)[0] < tif.size / 3);
    assert.deepEqual(pixel(data, 256, 64, 128), [220, 45, 28, 128]);
    assert.deepEqual(pixel(data, 256, 192, 128), [0, 0, 0, 0]);
});

test('associated alpha converts only the output tile and tests NoData on the stored samples', async () => {
    const stored = new Uint8Array([192, 64, 32, 255, 96, 32, 16, 128, 10, 15, 20, 0, 60, 60, 60, 128, 250, 0, 12, 128]);
    const tiff = writeArrayBuffer(stored, {
        width: 5, height: 1, ExtraSamples: [1], PhotometricInterpretation: 2, GDAL_NODATA: '60',
        GeographicTypeGeoKey: 4326, GTModelTypeGeoKey: 2, ModelTiepoint: [0, 0, 0, 121, 15, 0], ModelPixelScale: [0.001, 0.001, 0]
    });
    const { levels } = await openGeoTiff(file(tiff), desktop);
    const rgba = await readGeoTiffTile(levels[0], 0, 0, 5, 1);
    assert.deepEqual([...rgba], [192, 64, 32, 255, 191, 64, 32, 128, 0, 0, 0, 0, 0, 0, 0, 0, 255, 0, 24, 128]);
});

test('prepared strips preserve native RGBA and use aligned nearest-neighbor overviews', async () => {
    const layout = {
        width: 3, height: 3, widthPerBlock: 3, heightPerBlock: 1, samples: 4,
        alphaMode: 1, compression: 5, predictor: 1, noData: null, tiled: false
    };
    const packCodes = codes => {
        const bits = codes.map(code => code.toString(2).padStart(9, '0')).join('');
        return Uint8Array.from(bits.match(/.{1,8}/g), chunk => parseInt(chunk.padEnd(8, '0'), 2)).buffer;
    };
    const rows = [
        [100, 50, 25, 255, 96, 32, 16, 128, 10, 15, 20, 0],
        [32, 48, 64, 255, 255, 224, 192, 255, 4, 8, 12, 255],
        [16, 24, 48, 255, 24, 48, 96, 255, 255, 224, 0, 255]
    ];
    const base = {
        layout, maxEncoded: 16,
        image: {
            async getTileOrStrip(_x, y, _sample, { decode }) {
                decode(packCodes([256, ...rows[y], 257]));
            }
        }
    };
    const crs = { code: 'PRS92:UTM51N' };
    const qualified = getGeoTiffPolicy({ platform: 'Win32', maxTouchPoints: 0, deviceMemory: 8 });
    const input = { size: 1000 };
    for (const policy of [desktop, getGeoTiffPolicy({ platform: 'Win32', maxTouchPoints: 5, deviceMemory: 8 })]) {
        assert.equal(planGeoTiffStripPyramid([base], crs, input, policy), null);
    }
    assert.equal(planGeoTiffStripPyramid([base], { code: 'EPSG:32651' }, input, qualified), null);
    assert.equal(planGeoTiffStripPyramid([{ ...base, maxEncoded: 65537 }], crs, input, qualified), null);
    const plan = planGeoTiffStripPyramid([base], crs, input, { ...qualified, overviewAxis: 2 });
    const progress = [];
    const prepare = () => prepareGeoTiffStripPyramid(base, plan, (channel, alpha) => Math.round(channel * 255 / alpha),
        percent => progress.push(percent));
    const [native, overview] = await prepare();
    const source = await readPreparedGeoTiffTile(native, 0, 0);
    assert.deepEqual(pixel(source, 256, 1, 0), [191, 64, 32, 128]);
    assert.deepEqual(pixel(source, 256, 2, 0), [0, 0, 0, 0]);
    assert.deepEqual(pixel(source, 256, 0, 2), rows[2].slice(0, 4));
    const reduced = await readPreparedGeoTiffTile(overview, 0, 0);
    assert.deepEqual(pixel(reduced, 256, 1, 1), rows[2].slice(8, 12));
    assert.deepEqual(pixel(reduced, 256, 2, 1), [0, 0, 0, 0]);
    assert.equal(progress.at(-1), 100);

    for (const codes of [[256, 0, 260, 257], [256, ...rows[0], 0, 257], [256, ...rows[0]]]) {
        base.image.getTileOrStrip = async (_x, _y, _sample, { decode }) => decode(packCodes(codes));
        await assert.rejects(prepare(), { code: 'corrupt', message: /invalid/ });
    }
});

test('large strip preparation requires reported capacity or the explicit desktop deployment opt-in', () => {
    const missingMemory = { platform: 'Win32', maxTouchPoints: 0 };
    assert.equal(getGeoTiffPolicy(missingMemory).prepareStrips, false);
    assert.equal(getGeoTiffPolicy(missingMemory).stripPreparationUnavailable, true);
    assert.equal(getGeoTiffPolicy(missingMemory, { allowUnknownMemoryStripPreparation: true }).prepareStrips, true);
    assert.equal(getGeoTiffPolicy({ ...missingMemory, deviceMemory: 4 }, { allowUnknownMemoryStripPreparation: true }).prepareStrips, false);
    assert.equal(getGeoTiffPolicy({ platform: 'Win32', maxTouchPoints: 5 }, { allowUnknownMemoryStripPreparation: true }).prepareStrips, false);
    assert.equal(getGeoTiffPolicy({ platform: 'Win32', maxTouchPoints: 0, deviceMemory: 8 }).prepareStrips, true);
});
