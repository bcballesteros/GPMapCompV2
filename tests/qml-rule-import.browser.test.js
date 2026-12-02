import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { browserSession } from './helpers/browser-session.js';

const base = '/GPMapCompV2';
const artifacts = resolve('.ai/reviews/batch-d');
const elumFile = join(artifacts, 'ELUM_symbology_v2024.qml');
const sldFile = resolve('tests/fixtures/basic-polygon.sld');

function ruleFixture() {
    const layer = (color, style = 'solid', pass = 0) => `<layer class="SimpleFill" pass="${pass}">
        <prop k="style" v="${style}"/><prop k="color" v="${color}"/><prop k="outline_style" v="no"/>
    </layer>`;
    const symbols = [
        layer('#FF0000'), layer('0,0,0,128', 'diagonal_x', 1) + layer('#00FF00'), layer('#FFFFFF'),
        layer('#0000FF'), layer('#FFFFFF'), layer('#FFFFFF')
    ];
    return `<qgis><renderer-v2 type="RuleRenderer"><rules>
        <rule key="parent" label="Parent" filter="&quot;kind&quot; = 'A'" symbol="0">
            <rule key="child" label="Child" filter="&quot;zone&quot; = 'North'" symbol="1"/>
            <rule key="contradiction" label="Contradiction" filter="&quot;kind&quot; = 'B'" symbol="2"/>
        </rule>
        <rule key="sibling" label="Sibling" filter="&quot;kind&quot; = 'A'" symbol="3"/>
        <rule key="hidden" label="Disabled group" checkstate="0">
            <rule key="hidden-child" label="Hidden child" filter="&quot;kind&quot; = 'B'" symbol="4"/>
        </rule>
        <rule key="quoted" label="Escaped quotes" filter="&quot;part &quot;&quot;name&quot;&quot;&quot; = 'it''s'" symbol="5"/>
    </rules><symbols>${symbols.map((symbol, i) => `<symbol type="fill" name="${i}">${symbol}</symbol>`).join('')}
    </symbols></renderer-v2><layerGeometryType>2</layerGeometryType></qgis>`;
}

async function setup(xml, synthetic, sld) {
    const load = path => import('/GPMapCompV2/src/' + path + '.js');
    const modules = await Promise.all(['map/qml-importer', 'map/polygon-symbology', 'map/style-factory', 'map/polygon-patterns',
        'map/layer-manager', 'map/overlay-order', 'ui/layers-panel', 'state/store', 'tools/export-share',
        'services/output-legend', 'services/output-legend-layout', 'lib/ol'].map(load));
    const api = Object.assign({}, ...modules);
    const { parseQml, applyImportedPolygonStyle, getPolygonLegendDescriptors, createManagedFeatureStyles,
        addVectorLayer, addLayerItem, getMap } = api;
    const fail = message => { throw new Error(message); };
    const check = (condition, message) => { if (!condition) fail(message); };
    const parsed = parseQml(synthetic);
    const features = [
        { kind: 'A', zone: 'North' }, { kind: 'A', zone: 'South' }, { kind: 'B', zone: 'North' }, { zone: 'North' },
        { 'part "name"': "it's" }, { kind: 'a', zone: 'North' }
    ].map(properties => ({ properties }));
    const record = { isPolygonLayer: true, color: '#777777', opacity: 1, features };
    const report = applyImportedPolygonStyle(record, parsed);
    const descriptors = getPolygonLegendDescriptors(record, 'Synthetic');
    check(report.matchedFeatures === 3 && report.unmatchedFeatures === 3 && report.unmatchedRules === 3,
        'Overall statistics must count each feature once, including multiple rules');
    check(descriptors.map(entry => entry.count).join() === '2,1,0,2,0,0,1', 'Individual rule counts or rule order differ');
    check(descriptors[2].reachable === false && descriptors[5].active === false && descriptors[5].enabled === true,
        'Contradiction and disabled ancestry must remain distinct');
    check(descriptors[1].parentId === descriptors[0].id && descriptors[1].depth === 1, 'Lost rule hierarchy');
    const styles = createManagedFeatureStyles(record, features[0]);
    check(styles.map(style => style.getZIndex()).join() === '0,1,0,0'
        && styles[0].getFill().getColor() === 'rgba(255, 0, 0, 1)'
        && styles[2].getFill().getColor() === 'rgba(0, 255, 0, 1)'
        && styles[3].getFill().getColor() === 'rgba(0, 0, 255, 1)', 'Layer and rule order within each pass');
    check(styles[0] === createManagedFeatureStyles(record, features[1])[0]
        && createManagedFeatureStyles(record, features[2]).length === 0
        && createManagedFeatureStyles(record, features[3]).length === 0, 'Shared style cache or ancestor matching failed');
    for (const [mutated, expected] of [
        [synthetic.replace('&quot;kind&quot; = \'A\'', 'ELSE'), /Use "field" = 'text'/],
        [synthetic.replace('checkstate="0"', 'checkstate="0" scalemindenom="1000"'), /scale range/],
        [synthetic.replace('symbol="4"', 'symbol="20"'), /symbol reference/],
        [synthetic.replace('v="diagonal_x"', 'v="dense4"'), /fill style/],
        [synthetic.replace('pass="1"', 'pass="-1"'), /nonnegative integers/],
        [synthetic.replace('pass="1"', 'pass="2000"'), /drawing pass.*range/],
        [synthetic.replace('key="sibling"', 'key="parent"'), /Duplicate QML rule key/],
        [synthetic.replace(/(<layer[^>]*>[\s\S]*?<\/layer>)/, '$1'.repeat(9)), /symbol layer limit/],
        [synthetic.replace('</rules>', '<rule/>'.repeat(500) + '</rules>'), /up to 500 rules/]
    ]) {
        let message = '';
        try { parseQml(mutated); } catch (error) { message = error.message; }
        check(expected.test(message), 'Expected ' + expected + ', received ' + message);
    }
    const onlyUnknown = { ...record, symbology: undefined, features: [{ properties: { kind: '', zone: '', 'part "name"': '' } }] };
    check(applyImportedPolygonStyle(onlyUnknown, parsed).matchedFeatures === 0
        && getPolygonLegendDescriptors(onlyUnknown, 'Unknown').length === 7, 'A valid all-zero rule set lost its entries');

    const map = getMap();
    for (const layer of map.getLayers().getArray().slice()) map.removeLayer(layer);
    const view = map.getView();
    const origin = view.getCenter().slice();
    const resolution = view.getResolution();
    const coordinate = (x, y) => [origin[0] + x * resolution, origin[1] - y * resolution];
    const reader = new api.default.format.GeoJSON();
    const rectangle = (x, y, width, height, multi = false) => {
        const ring = [coordinate(x - width, y - height), coordinate(x + width, y - height),
            coordinate(x + width, y + height), coordinate(x - width, y + height), coordinate(x - width, y - height)];
        return reader.readGeometry({ type: multi ? 'MultiPolygon' : 'Polygon', coordinates: multi ? [[ring]] : [ring] });
    };
    const cases = [
        ['CR', 58, 0, 7, 22], ['RI', 0, 0, 40, 24], ['CRO', 0, 0, 70, 32], ['CRO', 0, 90, 70, 32], ['RI', 0, 90, 40, 24],
        ['CR', -145, 0, 36, 30], ['SH', 145, 0, 36, 30], ['IS', -145, 90, 36, 30], ['SAFDZ', 145, 90, 36, 30],
        ['unknown', 0, -90, 36, 30], [null, 145, -90, 36, 30]
    ];
    const createFeatures = cases => cases.map(([code, x, y, width, height], i) => new api.default.Feature({
            geometry: rectangle(x, y, width, height, i % 2 === 1), CODE_SELU: code, kind: code === 'RI' ? 'Water' : 'Forest'
    }));
    const add = (name, color, cases) => {
        const features = createFeatures(cases);
        const geojson = { features: features.map(feature => ({ geometry: { type: feature.getGeometry().getType() } })) };
        const layer = addVectorLayer(name, color, geojson, features, { sourceFormat: 'geojson' });
        addLayerItem(name, color, features.length);
        layer.opacity = 1;
        return layer;
    };
    const layer = add('ELUM', '#665544', cases);
    const item = document.querySelector('[data-layer-name="ELUM"]');
    if (item.classList.contains('collapsed')) item.querySelector('.layer-expand-btn').click();
    const input = item.querySelector('.polygon-sld-input');
    const status = item.querySelector('.polygon-sld-status');
    const mode = item.querySelector('.polygon-style-mode');
    const choose = (contents, name) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([contents], name));
        input.files = transfer.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const waitFor = async predicate => {
        const deadline = performance.now() + 10000;
        while (performance.now() < deadline) {
            const result = predicate();
            if (result) return result;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        fail('Timed out waiting for ' + predicate);
    };
    const waitImport = () => waitFor(() => !item.querySelector('.polygon-sld-import').hasAttribute('aria-busy') && status.textContent);
    const select = value => {
        mode.value = value;
        mode.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const pixelPatch = (canvas, x, y, size) => {
        const rgba = canvas.getContext('2d').getImageData(Math.round(x - size / 2), Math.round(y - size / 2), size, size).data;
        const pixels = [];
        for (let i = 0; i < rgba.length; i += 4) pixels.push(rgba.slice(i, i + 4));
        return pixels;
    };
    const live = () => {
        map.renderSync();
        return layer.layer.getRenderer().context.canvas;
    };
    const at = (canvas, x, y, size = 12) => pixelPatch(canvas, ...map.getPixelFromCoordinate(coordinate(x, y)), size);
    const near = (pixel, color, epsilon = 2) => color.every((value, index) => Math.abs(pixel[index] - value) <= epsilon);
    const hasBrush = (pixels, base, brush) => {
        const distance = color => Math.hypot(...brush.map((value, index) => value - color[index]));
        return pixels.some(pixel => distance(pixel) < distance(base) * 0.6);
    };
    const colors = { river: [175, 200, 225], crops: [0, 150, 0], civil: [0, 100, 0], yellow: [255, 255, 0],
        red: [255, 0, 0], black: [0, 0, 0], cover: [238, 68, 170] };
    window.d3 = { api, map, view, origin, resolution, coordinate, add, createFeatures, item, xml, sld, layer,
        choose, waitFor, waitImport, select, pixelPatch, live, at, near, hasBrush, colors, check };
}

async function verifyElum() {
    const { api, map, view, origin, resolution, add, item, layer, choose, waitFor, waitImport, select, live, at, near, hasBrush, colors, check, sld, xml } = window.d3;
    const text = await waitImport();
    check(/65 rules · 9 matched/.test(text) && /2 unmatched features/.test(text), text);
    const descriptors = api.getManagedLayerLegendDescriptors('ELUM');
    const [nested, crops] = descriptors.filter(entry => entry.label === 'Crops');
    const safdz = descriptors.find(entry => entry.label.startsWith('Strategic Agriculture'));
    const rivers = descriptors.find(entry => entry.label === 'Rivers');
    check(descriptors.length === 65 && new Set(descriptors.map(entry => entry.id)).size === 65, 'Incomplete ELUM legend');
    check(nested.count === 0 && !nested.reachable && nested.depth === 1 && nested.parentId === safdz.id
        && crops.count === 2 && crops.reachable && crops.parentId === null && safdz.count === 1, 'ELUM Crops and SAFDZ tree or counts');
    check(rivers.count === 2 && rivers.symbols.map(symbol => symbol.pass).join() === '1,1'
        && rivers.symbols[0].stroke.width === 0.4 && rivers.symbols[0].stroke.enabled && !rivers.symbols[1].stroke.enabled,
        'Rivers drawing pass, count or independent outline');
    const rows = [...item.querySelectorAll('.polygon-legend-entry')];
    check(rows.length === 65 && rows[nested.order].style.paddingInlineStart === '12px'
        && rows[rivers.order].querySelectorAll('svg polygon').length === 2, 'Layers legend lost hierarchy or layered swatches');
    const diagonal = descriptors[0].symbols[1].pattern;
    const cross = descriptors.find(entry => entry.label === 'Socialized Housing').symbols[1].pattern;
    for (const [pattern, count] of [[diagonal, 32], [cross, 64]]) {
        const tile = api.getPolygonPattern(pattern).canvas;
        const rgba = tile.getContext('2d').getImageData(0, 0, 16, 16).data;
        check(rgba.filter((channel, index) => index % 4 === 3 && channel === 255).length === count, 'Incorrect Qt brush coverage');
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
            const painted = x + y === 7 || count === 64 && x === y;
            check(Boolean(rgba[(y * 2 * 16 + x * 2) * 4 + 3]) === painted, 'Incorrect Qt brush orientation');
        }
    }
    const before = [layer.symbology, layer.layer.getStyle(), item.querySelector('.polygon-legend-entries').innerHTML];
    choose(xml.replace('value="b_diagonal"', 'value="dense4"'), 'unsupported.qml');
    check(/fill style.*Existing styling preserved/.test(await waitImport())
        && before[0] === layer.symbology && before[1] === layer.layer.getStyle()
        && before[2] === item.querySelector('.polygon-legend-entries').innerHTML, 'Failed import replaced style or legend');
    select('single');
    check(layer.symbology.mode === 'single' && layer.polygonFillColor === '#665544', 'Manual fill was not restored');
    select('imported');
    check(api.getManagedLayerLegendDescriptors('ELUM').length === 65, 'Saved ELUM rules were not restored');
    choose(sld, 'basic-polygon.sld');
    check(/Imported SLD/.test(await waitImport()) && api.getManagedLayerLegendDescriptors('ELUM').length === 2, 'SLD did not replace rule tree');
    const original = File.prototype.text;
    let finish;
    File.prototype.text = function () {
        if (this.name !== 'stale.qml') return original.call(this);
        return new Promise(resolve => { finish = () => original.call(this).then(resolve); });
    };
    try {
        choose(xml, 'stale.qml');
        await waitFor(() => finish);
        choose(xml, 'ELUM_symbology_v2024.qml');
        check(/65 rules/.test(await waitImport()), 'ELUM QML did not replace SLD');
        const current = layer.symbology;
        await finish();
        await new Promise(resolve => setTimeout(resolve, 40));
        check(layer.symbology === current, 'Stale QML replaced the active tree');
    } finally {
        File.prototype.text = original;
    }
    await Promise.all(layer.features.flatMap(feature => layer.layer.getStyleFunction()(feature).map(style => style.getFill()?.ready())));
    layer.layer.changed();
    for (const [x, y, base, overlay] of [[0, 0, colors.river, colors.black], [0, 90, colors.river, colors.black],
        [-145, 0, colors.civil, colors.black], [145, 0, colors.yellow, colors.black], [-145, 90, colors.yellow, colors.red],
        [145, 90, colors.crops, colors.black]]) {
        const pixels = at(live(), x, y);
        check(pixels.some(pixel => near(pixel, base)) && hasBrush(pixels, base, overlay),
            'Wrong base/brush or pass at ' + [x, y] + ': ' + [...new Set(pixels.map(pixel => pixel.join()))]);
    }
    check(at(live(), 58, 0).every(pixel => near(pixel, colors.crops)) && at(live(), 0, -90).every(pixel => pixel[3] === 0),
        'Solid Crops or unmatched map pixels differ');
    const cover = add('Cover', '#EE44AA', [['cover', 0, 0, 14, 14]]);
    view.setCenter(origin); view.setResolution(resolution);
    api.applyOverlayOrder(map, [layer.layer, cover.layer], [cover.layer, layer.layer]);
    const top = () => [...map.getViewport().querySelectorAll('.ol-layer canvas')].at(-1);
    map.renderSync();
    check((cover.layer.getZIndex() ?? 0) >= (layer.layer.getZIndex() ?? 0) && at(top(), 0, 0).every(pixel => near(pixel, colors.cover)),
        'Pass 1 escaped the managed ELUM layer');
    check(api.applyOverlayOrder(map, [layer.layer, cover.layer], [layer.layer, cover.layer]), 'Managed order did not change');
    map.renderSync();
    check(at(top(), 0, 0).some(pixel => near(pixel, colors.river)), 'Managed reordering did not move the complete ELUM layer');
    api.removeManagedLayer('Cover');
    document.querySelector('[data-layer-name="Cover"]').remove();
    item.querySelectorAll('.polygon-legend-entry')[safdz.order].scrollIntoView({ block: 'center' });
    return { status: text, crops: crops.count, nested: nested.count, safdz: safdz.count, rivers: rivers.count };
}

async function verifyOutputs() {
    const { api, map, pixelPatch, near, hasBrush, colors, waitFor, check } = window.d3;
    const [width, height] = map.getSize();
    const scale = 2560 / Math.max(width, height);
    const mapWidth = Math.round(width * scale), mapHeight = Math.round(height * scale);
    const groups = api.captureOutputLegend(map, api.getState().uploadedLayers);
    const measure = document.createElement('canvas').getContext('2d');
    const layout = api.layoutOutputLegend(groups, mapWidth, mapHeight, Math.max(24, Math.round(mapHeight * 0.025)),
        (text, bold) => {
            measure.font = api.legendFont(bold);
            return measure.measureText(text).width;
        });
    const rows = layout.columns.flatMap((column, index) => column.map(row => ({ ...row, column: index })));
    check(rows.filter(row => row.type === 'entry').length === 65 && rows.filter(row => row.label === 'Crops').length === 2,
        'Output legend lost unused rules or duplicate labels');
    check(rows.find(row => row.label === 'Crops').indent === 12, 'Nested output legend was not indented');

    function verify(canvas, lossy) {
        const epsilon = lossy ? 38 : 6;
        check(canvas.width === layout.width && canvas.height === layout.height, 'Unexpected output size');
        for (const [x, y, base, overlay] of [[0, 0, colors.river, colors.black], [0, 90, colors.river, colors.black],
            [145, 0, colors.yellow, colors.black], [-145, 90, colors.yellow, colors.red], [58, 0, colors.crops, null]]) {
            const pixels = pixelPatch(canvas, mapWidth / 2 + x * scale, mapHeight / 2 + y * scale, 16);
            check(pixels.some(pixel => near(pixel, base, epsilon)) && (!overlay || hasBrush(pixels, base, overlay)),
                'Output map lost drawing order or brush at ' + [x, y]);
            if (!overlay) check(pixels.every(pixel => near(pixel, base, epsilon)), 'Snapshot changed feature order within pass 0');
        }
        for (const [label, base] of [['Civil Reservation', colors.civil], ['Socialized Housing', colors.yellow]]) {
            const row = rows.find(entry => entry.label === label);
            const center = mapWidth + row.column * layout.columnWidth + 44;
            const pixels = pixelPatch(canvas, center, row.y + 20, 13);
            check(pixels.some(pixel => near(pixel, base, epsilon)) && hasBrush(pixels, base, colors.black),
                'Output legend swatch lost layered paint for ' + label);
        }
    }

    async function verifyBlob(blob, format) {
        if (format === 'pdf') {
            const header = await blob.slice(0, 1024).text();
            const jpeg = /\/DCTDecode \/Length (\d+) >>\nstream\n/.exec(header);
            check(header.startsWith('%PDF-') && jpeg, 'PDF map image missing');
            const start = jpeg.index + jpeg[0].length;
            blob = blob.slice(start, start + Number(jpeg[1]), 'image/jpeg');
        }
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width; canvas.height = bitmap.height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        bitmap.close();
        verify(canvas, format !== 'png');
        canvas.width = canvas.height = 0;
    }

    const verifyPreview = async kind => {
        window.openModal(kind + 'Modal');
        const canvas = await waitFor(() => document.querySelector('#' + kind + 'Modal canvas[role="img"]'));
        verify(canvas, false);
        return [canvas.width, canvas.height];
    };
    const request = window.fetch;
    const submissions = [];
    window.fetch = (url, options) => {
        if (!String(url).includes('/api/share')) return request(url, options);
        submissions.push(JSON.parse(options.body));
        return Promise.resolve({ ok: true, json: async () => ({ success: true, message: 'Test delivery intercepted' }) });
    };
    try {
        const exportPreview = await verifyPreview('export');
        window.closeModal('exportModal');
        const sharePreview = await verifyPreview('share');
        const formats = {};
        for (const format of ['png', 'jpeg', 'pdf']) {
            const output = await api.generateMapOutput(format);
            await verifyBlob(output.blob, format);
            formats[format] = output.blob.size;
        }
        document.getElementById('recipientEmail').value = 'qa@example.test';
        document.getElementById('shareFormat').value = 'png';
        check(await window.sendMap() && submissions.length === 1, 'Share interception failed');
        const { imageData, format } = submissions[0];
        const bytes = Uint8Array.from(atob(imageData.split(',').at(-1)), value => value.charCodeAt(0));
        await verifyBlob(new Blob([bytes], { type: 'image/png' }), format);
        return { exportPreview, sharePreview, formats, interceptedShares: submissions.length };
    } finally {
        window.closeModal('exportModal');
        window.closeModal('shareModal');
        window.fetch = request;
    }
}

async function benchmark() {
    const { api, map, view, coordinate, resolution, createFeatures, choose, waitImport, select, layer, xml } = window.d3;
    const values = ['RI', 'CRO', 'CR', 'SH', 'IS', 'SAFDZ', 'C', 'WGD', 'B', 'unknown'];
    const cases = Array.from({ length: 30000 }, (_, i) => [values[i % values.length],
        i % 200 * 3.1 - 310, Math.floor(i / 200) * 3.1 - 232, 1.6, 1.6]);
    const features = createFeatures(cases);
    layer.source.clear();
    layer.source.addFeatures(features);
    layer.features = features;
    const fit = () => {
        view.setCenter(coordinate(0, 0));
        view.setResolution(resolution * 1.12);
        map.renderSync();
    };
    fit();
    const start = performance.now();
    choose(xml, 'ELUM-benchmark.qml');
    const status = await waitImport();
    const importMs = performance.now() - start;
    if (!/27000 matched/.test(status)) throw new Error(status);
    const timeFrames = async () => {
        fit();
        const frames = [];
        for (let i = 0; i < 12; i++) {
            await new Promise(resolve => requestAnimationFrame(resolve));
            const start = performance.now();
            view.setCenter(coordinate((i % 4 - 2) * 12, (i % 3 - 1) * 8));
            view.setResolution(resolution * (i % 2 ? 0.67 : 1.12));
            map.renderSync();
            frames.push(performance.now() - start);
        }
        frames.sort((a, b) => a - b);
        return { medianMs: (frames[5] + frames[6]) / 2, worstMs: frames.at(-1) };
    };
    const styleStart = performance.now();
    const style = layer.layer.getStyleFunction();
    for (const feature of features) style(feature, resolution);
    const styleLookupMs = performance.now() - styleStart;
    const qmlFrames = await timeFrames();
    fit();
    const elapsed = performance.now();
    const output = await api.generateMapOutput('png');
    const outputMs = performance.now() - elapsed;
    select('single');
    const solidFrames = await timeFrames();
    return { features: features.length, importMs, styleLookupMs, qmlFrames, solidFrames, outputMs, outputBytes: output.blob.size };
}

test('ELUM QML rule import, rendering passes, and the managed Layers legend', {
    skip: !process.env.TEST_QML_RULE_BROWSER, timeout: 120000
}, async t => {
    const [xml, sld] = await Promise.all([readFile(elumFile, 'utf8'), readFile(sldFile, 'utf8')]);
    const server = await createServer({ server: { host: '127.0.0.1', port: 0 } });
    try {
        await server.listen();
        await browserSession(async call => {
            const evaluate = async expression => (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value;
            const viewport = (width, height, mobile = false) => call('Emulation.setDeviceMetricsOverride', {
                width, height, mobile, deviceScaleFactor: 1, screenOrientation: { type: width > height ? 'landscapePrimary' : 'portraitPrimary',
                    angle: width > height ? 90 : 0 }
            });
            const screenshot = async name => {
                if (!process.env.QML_RULE_SCREENSHOTS) return;
                const { data } = await call('Page.captureScreenshot', { format: 'png' });
                await writeFile(join(artifacts, name + '.png'), Buffer.from(data, 'base64'));
            };
            await call('Network.enable');
            await call('Network.setBlockedURLs', { urls: ['*://basemapserver.geoportal.gov.ph/*', '*://*.tile.openstreetmap.org/*',
                '*://fonts.googleapis.com/*', '*://fonts.gstatic.com/*', '*/api/share'] });
            await viewport(1366, 768);
            await call('Page.navigate', { url: 'http://127.0.0.1:' + server.httpServer.address().port + base + '/' });
            await evaluate(`(async () => {
                for (let i = 0; i < 300 && !document.body?.classList.contains('app-ready'); i++)
                    await new Promise(resolve => setTimeout(resolve, 25));
                await (${setup})(${JSON.stringify(xml)}, ${JSON.stringify(ruleFixture())}, ${JSON.stringify(sld)});
            })()`);
            const { root } = await call('DOM.getDocument');
            const { nodeId } = await call('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-layer-name="ELUM"] .polygon-sld-input' });
            assert.ok(nodeId);
            await call('DOM.setFileInputFiles', { nodeId, files: [elumFile] });
            t.diagnostic(JSON.stringify(await evaluate(`(${verifyElum})()`)));
            await screenshot('d3-elum-desktop');
            t.diagnostic(JSON.stringify(await evaluate(`(${verifyOutputs})()`)));
            await evaluate(`d3.waitFor(() => !document.querySelector('.toast') && !document.querySelector('#shareModal:is(.visible,.active)'))`);
            await viewport(390, 844, true);
            await evaluate(`(async () => {
                await d3.waitFor(() => innerWidth === 390 && innerHeight === 844 && document.querySelector('#layersSidebar[role="dialog"]')?.inert);
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                document.querySelector('[aria-controls="layersSidebar"]').click();
                await d3.waitFor(() => document.querySelector('#layersSidebar[aria-modal="true"]:not([inert])'));
                const rows = [...d3.item.querySelectorAll('.polygon-legend-entry')];
                const nested = rows.find(row => row.style.paddingInlineStart);
                nested.scrollIntoView({ block: 'center' });
                const bounds = nested.getBoundingClientRect();
                d3.check(rows.length === 65 && bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight,
                    'ELUM legend is clipped in the phone drawer');
            })()`);
            await screenshot('d3-elum-phone');
            if (process.env.QML_RULE_BENCHMARK) {
                await viewport(1366, 768);
                await evaluate(`d3.waitFor(() => !document.querySelector('#layersSidebar[aria-modal="true"]'))`);
                t.diagnostic(JSON.stringify(await evaluate(`(${benchmark})()`)));
            }
        });
    } finally {
        await server.close();
    }
});
