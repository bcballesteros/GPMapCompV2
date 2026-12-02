import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { browserSession } from './helpers/browser-session.js';

const base = '/GPMapCompV2';
const baseUrl = `${base}/`;
const point = { type: 'marker', className: 'SimpleMarker', props: {
    name: 'square', size: '12', size_unit: 'Point', color: '235,20,90,128,rgb:0.9215686,0.0784314,0.3529412,0.5',
    outline_style: 'solid', outline_width: '0', outline_width_unit: 'Pixel', outline_color: '35,12,55,255', joinstyle: 'round', cap_style: 'flat'
} };
const line = { type: 'line', className: 'SimpleLine', props: {
    line_style: 'solid', line_color: '16,70,220,255', line_width: '0.0625', line_width_unit: 'Inch',
    joinstyle: 'round', capstyle: 'flat', customdash: '5;2', customdash_unit: 'MapUnit', use_custom_dash: '0'
} };
const polygon = { type: 'fill', className: 'SimpleFill', props: {
    style: 'solid', color: '18,154,80,255', outline_style: 'solid', outline_color: '7,55,28,128',
    outline_width: '0.75', outline_width_unit: 'MM', joinstyle: 'miter'
} };
const specifications = { Point: point, Line: line, Polygon: polygon };
const standardDoctype = `<!DOCTYPE qgis PUBLIC 'http://mrcc.com/qgis.dtd' 'SYSTEM'>`;
const inactiveProperties = '<data_defined_properties><Option type="Map"><Option name="properties" type="Map"><Option name="size" type="Map"><Option name="active" value="false"/><Option name="expression" value="unused"/></Option></Option></Option></data_defined_properties>';
const inactiveEffect = '<effect type="effectStack" enabled="0"><effect type="dropShadow" enabled="1"/></effect>';

function qml(specification, categories, { field = 'kind', legacy = false, alpha = 0.5, properties = specification.props } = {}) {
    const option = ([key, value]) => legacy ? `<prop k="${key}" v="${value}"/>` : `<Option name="${key}" value="${value}" type="QString"/>`;
    const serialized = Object.entries(properties).map(option).join('');
    const symbol = (_, index) => `<symbol type="${specification.type}" alpha="${alpha}" name="${index}">
        <layer class="${specification.className}" enabled="1">${legacy ? serialized : `<Option type="Map">${serialized}</Option>`}
        ${inactiveEffect}${inactiveProperties}</layer></symbol>`;
    const rules = categories?.map(({ value, type, label, enabled = true }, index) =>
        `<category value="${value}"${type ? ` type="${type}"` : ''} label="${label}" render="${enabled}" symbol="${index}"/>`).join('');
    return `${standardDoctype}
        <qgis version="3.44.0" labelsEnabled="1"><labeling type="simple"/>
        <layerGeometryType>${['marker', 'line', 'fill'].indexOf(specification.type)}</layerGeometryType>
        <renderer-v2 type="${categories ? 'categorizedSymbol' : 'singleSymbol'}" referencescale="-1"${categories ? ` attr="${field}"` : ''}>
        ${rules === undefined ? '' : `<categories>${rules}</categories>`}<symbols>${(categories || [null]).map(symbol).join('')}</symbols>
        ${inactiveEffect}</renderer-v2><layerOpacity>1</layerOpacity><blendMode>0</blendMode><featureBlendMode>0</featureBlendMode></qgis>`;
}

const categories = [
    { value: 'NULL', type: 'string', label: 'Literal NULL' },
    { value: 'B', type: 'string', label: 'Hidden B', enabled: false },
    { value: 'NULL', type: 'NULL', label: 'Default symbol' }
];

function verifyQmlParser({ parseQml, applyImportedVectorStyle, applyImportedPolygonStyle, getImportedVectorLegendDescriptors,
    getPolygonLegendDescriptors, resolveCategory, createManagedFeatureStyles }, fixtures) {
    const check = (condition, explanation) => { if (!condition) throw new Error(explanation); };
    const close = (actual, expected, name) => check(Math.abs(actual - expected) < 1e-7, `${name}: ${actual} instead of ${expected}`);
    const reject = (action, pattern) => {
        let error;
        try { action(); } catch (caught) { error = caught; }
        check(pattern.test(error?.message || ''), `Expected ${pattern}, got ${error?.message}`);
    };
    const { pointSingle, pointCategories, lineSingle, polygonSingle, numeric, boolean, fallback, unmatched, ambiguousEmpty,
        disabledPaint, repeatedPoints, oversizedPoints, tooManyRules } = fixtures;
    const pointSymbol = parseQml(pointSingle).rules[0].symbolizers[0];
    close(pointSymbol.size, 16, 'Point to CSS pixels');
    close(pointSymbol.fill.opacity, 0.25, 'Modern RGB channel alpha times symbol alpha');
    close(pointSymbol.stroke.opacity, 0.5, 'Marker outline opacity');
    check(pointSymbol.stroke.width === 1 && pointSymbol.shape === 'square', 'Cosmetic pen and square');
    const lineSymbol = parseQml(lineSingle).rules[0].symbolizers[0];
    check(lineSymbol.stroke.width === 6 && lineSymbol.stroke.lineCap === 'butt' && lineSymbol.stroke.lineJoin === 'round', 'Inch units and native caps and joins');
    const polygonSymbol = parseQml(polygonSingle).rules[0].symbolizers[0];
    close(polygonSymbol.stroke.width, 0.75 * 96 / 25.4, 'Millimeters to CSS pixels');
    check(polygonSymbol.opacity === 0.5 && polygonSymbol.stroke.lineJoin === 'miter', 'Polygon alpha and join');
    const noPaint = parseQml(disabledPaint).rules[0].symbolizers[0];
    check(!noPaint.fill.enabled && !noPaint.stroke.enabled, 'Disabled polygon paint');
    check(parseQml(repeatedPoints).rules.length === 60, 'Repeated markers share the point raster budget');
    check(parseQml(`<?xml version="1.0"?>\n${pointSingle}`).geometryType === 'point', 'Standard DOCTYPE after XML declaration');
    check(parseQml(pointSingle.replace('</Option>\n        <effect', '</Option><prop k="name" v="other"/>\n        <effect')).geometryType === 'point',
        'Option representation takes precedence over compatibility props');
    const vector = (values, type = 'point') => ({ isPointLayer: type === 'point', isLineLayer: type === 'line', opacity: 0.8,
        features: values.map(kind => ({ properties: { kind } })) });
    const record = vector(['NULL', 'B', null, 'other']);
    const report = applyImportedVectorStyle(record, parseQml(pointCategories), 'point.qml');
    check(report.matchedFeatures === 4 && report.disabledFeatures === 1 && report.unmatchedFeatures === 0, 'Explicit fallback counts');
    check(record.features.map(feature => resolveCategory(record, feature).id).join('|') ===
        'string:"NULL"|string:"B"|qml:default|qml:default', 'Literal NULL, disabled exact value and default match separately');
    check(getImportedVectorLegendDescriptors(record, 'Point').map(entry => entry.label).join('|') === 'Literal NULL|Default symbol',
        'Effective legend excludes hidden category and preserves order');
    check(createManagedFeatureStyles(record, record.features[1]).length === 0, 'Disabled match never falls through');
    const image = createManagedFeatureStyles(record, record.features[0])[0].getImage();
    check(image.getOpacity() === 0.8 && image.getFill().getColor() === 'rgba(235, 20, 90, 0.25)', 'Application opacity stays separate from marker paints');
    const original = record.symbology;
    reject(() => applyImportedVectorStyle(record, parseQml(lineSingle)), /geometry is incompatible/);
    reject(() => applyImportedVectorStyle(record, { ...parseQml(pointCategories), attribute: 'upper("kind")' }), /existing dataset field/);
    reject(() => applyImportedVectorStyle(vector(['different']), parseQml(pointCategories)), /No QML category values/);
    reject(() => applyImportedVectorStyle(vector([true]), parseQml(numeric)), /incompatible/);
    reject(() => applyImportedVectorStyle(vector([1, '1']), parseQml(numeric)), /mixed/);
    reject(() => applyImportedVectorStyle(vector([[]]), parseQml(pointCategories)), /scalar/);
    reject(() => applyImportedVectorStyle(record, parseQml(pointCategories.replace('value="B"', 'value="NULL"'))), /Duplicate/);
    reject(() => applyImportedVectorStyle(vector(['', null]), parseQml(ambiguousEmpty)), /Duplicate or ambiguous/);
    check(record.symbology === original, 'Failed preparation leaves prior configuration');
    const fallbackRecord = vector([null, null]);
    check(applyImportedVectorStyle(fallbackRecord, parseQml(fallback)).matchedFeatures === 2, 'Fallback-only renderer on all-null field');
    check(applyImportedVectorStyle(fallbackRecord, parseQml(fallback.replace('value="NULL" type="NULL"', 'value="" type="string"'))).fallbackFeatures === 2,
        'Empty-string default retains QGIS rendering semantics');
    const hiddenFallback = vector([null, 'other']);
    const noSymbols = applyImportedVectorStyle(hiddenFallback, parseQml(fallback.replace('render="true"', 'render="false"')));
    check(noSymbols.disabledFeatures === 2 && !getImportedVectorLegendDescriptors(hiddenFallback, 'Point').length, 'Disabled default hides all unmatched features');
    const unmatchedRecord = vector(['NULL', 'unmapped', null]);
    check(applyImportedVectorStyle(unmatchedRecord, parseQml(unmatched)).unmatchedFeatures === 2, 'Unmatched count without fallback');
    check(unmatchedRecord.features.slice(1).every(feature => !createManagedFeatureStyles(unmatchedRecord, feature).length), 'Unmatched features have no symbol');
    check(applyImportedVectorStyle(vector([12]), parseQml(numeric)).matchedFeatures === 1, 'Typed numeric value');
    check(applyImportedVectorStyle(vector([true]), parseQml(boolean)).matchedFeatures === 1, 'Typed boolean value');
    const area = { ...vector(['NULL']), isPointLayer: false, isPolygonLayer: true, color: '#112233' };
    applyImportedPolygonStyle(area, parseQml(polygonSingle));
    const areaStyle = createManagedFeatureStyles(area, area.features[0])[0];
    check(areaStyle.getFill().getColor() === 'rgba(18, 154, 80, 0.4)' && areaStyle.getStroke().getLineJoin() === 'miter', 'Polygon compiled opacity and join');
    check(getPolygonLegendDescriptors(area, 'Polygon')[0].symbol.opacity === 0.4, 'Polygon legend uses the same opacity');

    for (const [xml, pattern] of [
        ['<qgis><renderer-v2></qgis>', /Malformed/],
        ['<StyledLayerDescriptor/>', /qgis.*root/],
        ['<!DOCTYPE qgis SYSTEM "other"><qgis/>', /DOCTYPE/],
        [pointSingle.replace("'SYSTEM'>", "'SYSTEM' []>"), /internal subsets/],
        [pointSingle.replace('<qgis ', '<!ENTITY unused "text"><qgis '), /Entity declarations/],
        [pointSingle.replace('<qgis ', '<?xml-stylesheet href="local.css"?><qgis '), /processing instructions/],
        [pointSingle.replace('</qgis>', '<metadata><?instruction unused?></metadata></qgis>'), /processing instructions/],
        [pointSingle.replace('singleSymbol', 'graduatedSymbol'), /renderer/],
        [pointSingle.replace('singleSymbol', 'RuleRenderer'), /renderer/],
        [pointSingle.replace('SimpleMarker', 'SvgMarker'), /SimpleMarker/],
        [pointSingle.replace('SimpleMarker', 'RasterMarker'), /SimpleMarker/],
        [pointSingle.replace('<layerGeometryType>0', '<layerGeometryType>1'), /layer geometry/],
        [pointSingle.replace('</layer>', '</layer><layer class="SimpleMarker"/>'), /one simple symbol/],
        [pointSingle.replace('name="name" value="square"', 'name="name" value="triangle"'), /marker shape/],
        [pointSingle.replace('value="Point"', 'value="MapUnit"'), /Unsupported QML unit/],
        [pointSingle.replace('alpha="0.5"', 'alpha="2"'), /symbol opacity/],
        [pointSingle.replace('name="size" value="12"', 'name="size" value="-1"'), /size.*range/],
        [pointSingle.replace('235,20,90,128', '300,20,90,128'), /RGB color/],
        [pointSingle.replace('name="active" value="false"', 'name="active" value="true"'), /data-defined/],
        [pointSingle.replace('</renderer-v2>', '<data-defined-properties><Option name="active" value="true"/></data-defined-properties></renderer-v2>'), /data-defined/],
        [pointSingle.replace('type="effectStack" enabled="0"', 'type="effectStack" enabled="1"'), /paint effects/],
        [pointSingle.replace('</symbol>', '<buffer enabled="1"/></symbol>'), /symbol buffering/],
        [pointSingle.replace('<blendMode>0', '<blendMode>12'), /blend modes/],
        [pointSingle.replace('<layerOpacity>1', '<layerOpacity>0.5'), /full layer opacity/],
        [pointSingle.replace('referencescale="-1"', 'referencescale="25000"'), /scale-dependent/],
        [pointSingle.replace('referencescale="-1"', 'referencescale="-1" enableorderby="1"'), /feature ordering/],
        [polygonSingle.replace('name="style" value="solid"', 'name="style" value="dense4"'), /fill style/],
        [lineSingle.replace('name="line_style" value="solid"', 'name="line_style" value="dash"'), /line style/],
        [lineSingle.replace('name="use_custom_dash" value="0"', 'name="use_custom_dash" value="1"'), /Custom QML dashes/],
        [pointCategories.replace('symbol="0"', 'symbol="unavailable"'), /symbol reference/],
        [pointCategories.replace('symbol="1"', 'symbol="0"'), /symbol reference/],
        [pointSingle + ' '.repeat(1048576), /1 MiB/],
        [pointSingle.replace('</qgis>', '<meta/>'.repeat(20000) + '</qgis>'), /complexity limit/],
        [pointSingle.replace('</qgis>', '<meta>'.repeat(24) + '</meta>'.repeat(24) + '</qgis>'), /complexity limit/],
        [tooManyRules, /1–500 rules/],
        [oversizedPoints, /point raster budget/]
    ]) reject(() => parseQml(xml), pattern);
}

async function setupWorkspace() {
    const { addVectorLayer, getManagedLayerLegendDescriptors, removeManagedLayer, updateManagedLayerStyle } = await import('/GPMapCompV2/src/map/layer-manager.js');
    const { addLayerItem } = await import('/GPMapCompV2/src/ui/layers-panel.js');
    const { getMap, getLayerRecord } = await import('/GPMapCompV2/src/state/store.js');
    const { classifyPolygonLayer } = await import('/GPMapCompV2/src/map/polygon-symbology.js');
    const { default: ol } = await import('/GPMapCompV2/src/lib/ol.js');
    const map = getMap();
    for (const layer of map.getLayers().getArray().slice()) map.removeLayer(layer);
    const view = map.getView();
    const [x, y] = view.getCenter();
    const distance = view.getResolution() * 72;
    const offset = (col, row) => [x + col * distance, y + row * distance];
    const ring = (col, row) => [[offset(col - 0.4, row - 0.25), offset(col + 0.4, row - 0.25),
        offset(col + 0.4, row + 0.25), offset(col - 0.4, row + 0.25), offset(col - 0.4, row - 0.25)]];
    const values = ['NULL', 'B', null, 'other'];
    const reader = new ol.format.GeoJSON();
    const geometry = (type, coordinates) => reader.readGeometry({ type, coordinates });
    const groups = {
        Point: values.map((_, i) => i % 2
            ? geometry('MultiPoint', [offset(i - 1.5, 1.25), offset(i - 1.5, 1.5)])
            : geometry('Point', offset(i - 1.5, 1.25))),
        Line: values.map((_, i) => {
            const coordinates = [offset(i - 1.9, 0), offset(i - 1.5, 0.25), offset(i - 1.1, 0)];
            return i % 2 ? geometry('MultiLineString', [coordinates]) : geometry('LineString', coordinates);
        }),
        Polygon: values.map((_, i) => i % 2 ? geometry('MultiPolygon', [ring(i - 1.5, -1)]) : geometry('Polygon', ring(i - 1.5, -1)))
    };
    for (const [name, geometries] of Object.entries(groups)) {
        const features = geometries.map((geometry, i) => new ol.Feature({ geometry, kind: values[i], Name: i % 2 ? 'Dam' : 'Lake' }));
        const geojson = { features: geometries.map(geometry => ({ geometry: { type: geometry.getType() } })) };
        const record = addVectorLayer(name, '#58677C', geojson, features, { sourceFormat: 'geojson' });
        addLayerItem(name, record.color, features.length);
    }
    view.cancelAnimations();
    view.setCenter([x, y]);
    const item = name => document.querySelector(`.layer-item[data-layer-name="${name}"]`);
    const mode = name => item(name).querySelector('select:is(.polygon-style-mode,.vector-style-mode)');
    Object.assign(window, { map, item, mode, getLayerRecord, getManagedLayerLegendDescriptors, removeManagedLayer, updateManagedLayerStyle, classifyPolygonLayer });
    document.querySelector('.app-logo img').src = '/GPMapCompV2/assets/images/gplogo.png';
}

test('QML parser and unified style file workflow in the map workspace and outputs', {
    skip: !process.env.TEST_STYLE_BROWSER, timeout: 120000
}, async (t) => {
    const artifacts = resolve('.ai/reviews/batch-d');
    await mkdir(artifacts, { recursive: true });
    const files = await mkdtemp(join(artifacts, 'fixture-'));
    const vite = await createServer({ server: { host: '127.0.0.1', port: 0 } });
    try {
        const fixtures = {};
        for (const [family, spec] of Object.entries(specifications)) {
            fixtures[`${family.toLowerCase()}Single`] = qml(spec);
            fixtures[`${family.toLowerCase()}Categories`] = qml(spec, categories);
        }
        const repeatedPoints = qml(point, Array.from({ length: 60 }, (_, i) => ({ value: i, type: 'long', label: i })),
            { properties: { ...point.props, size: '128', size_unit: 'Pixel', outline_width: '16', angle: '0' } });
        let angle = 0;
        Object.assign(fixtures, {
            numeric: qml(point, [{ value: '12', type: 'long', label: 'Twelve' }]),
            boolean: qml(point, [{ value: 'true', type: 'bool', label: 'True' }]),
            fallback: qml(point, [categories[2]]),
            unmatched: qml(point, [categories[0]], { legacy: true }),
            ambiguousEmpty: qml(point, [{ value: '', type: 'string', label: 'Empty' }, categories[2]]),
            disabledPaint: qml(polygon, null, { properties: { style: 'no', outline_style: 'no' } }),
            repeatedPoints,
            oversizedPoints: repeatedPoints.replaceAll('name="angle" value="0"', () => `name="angle" value="${angle++}"`),
            tooManyRules: qml(line, Array.from({ length: 501 }, (_, i) => ({ value: i, type: 'long', label: i }))),
            invalid: '<qgis><broken>'
        });
        const paths = Object.fromEntries(await Promise.all(Object.entries(fixtures).map(async ([name, content]) => {
            const path = join(files, `${name}.qml`);
            await writeFile(path, content);
            return [name, path];
        })));
        await vite.listen();
        await browserSession(async call => {
            const evaluate = async expression => (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true,
                userGesture: true })).result.value;
            const waitFor = predicate => evaluate(`(async () => {
                for (let i = 0; i < 300; i++) {
                    if ((${predicate})()) return true;
                    await new Promise(resolve => setTimeout(resolve, 25));
                }
                throw new Error('Timed out: ' + ${JSON.stringify(predicate)});
            })()`);
            const screenshot = async name => {
                if (!process.env.STYLE_SCREENSHOTS) return;
                const { data } = await call('Page.captureScreenshot', { format: 'png' });
                await writeFile(join(artifacts, `${name}.png`), Buffer.from(data, 'base64'));
            };
            const viewport = (width, height, mobile = false) => call('Emulation.setDeviceMetricsOverride', { width, height, mobile,
                deviceScaleFactor: 1, screenOrientation: { type: width > height ? 'landscapePrimary' : 'portraitPrimary', angle: width > height ? 90 : 0 } });
            await call('Network.enable');
            await call('Network.setBlockedURLs', { urls: ['*://basemapserver.geoportal.gov.ph/*', '*://*.tile.openstreetmap.org/*', '*://fonts.googleapis.com/*', '*://fonts.gstatic.com/*'] });
            await viewport(1366, 768);
            await call('Page.setInterceptFileChooserDialog', { enabled: true });
            await call('Page.navigate', { url: `http://127.0.0.1:${vite.httpServer.address().port}${baseUrl}` });
            await waitFor("() => document.body.classList.contains('app-ready') && window.openModal");
            await evaluate(`(${setupWorkspace})()`);
            await evaluate(`(async () => {
                const modules = await Promise.all(${JSON.stringify(['qml-importer', 'vector-sld-symbology', 'polygon-symbology', 'symbology-common', 'style-factory']
                    .map(file => `${base}/src/map/${file}.js`))}.map(path => import(path)));
                (${verifyQmlParser})(Object.assign({}, ...modules), ${JSON.stringify(fixtures)});
            })()`);
            t.diagnostic('QML XML, units, paint, typed categories, fallback, disabled categories, incompatible data, unsupported styling and bounds passed.');

            const itemRef = name => `item(${JSON.stringify(name)})`;
            const setMode = (name, value) => evaluate(`mode('${name}').value = '${value}'; mode('${name}').dispatchEvent(new Event('change', { bubbles: true }));`);
            const importFile = async (name, path, { wait = true, keyboard = false } = {}) => {
                const item = itemRef(name);
                await evaluate(`{ if (${item}.classList.contains('collapsed')) ${item}.querySelector('.layer-expand-btn').click();
                    const button = ${item}.querySelector('.polygon-sld-import,.vector-sld-import');
                    ${keyboard ? `${item}.querySelector('input[type="file"][accept=".sld,.qml"]').addEventListener('click',
                        event => { event.currentTarget.dataset.keyboardOpened = 'true'; }, { once: true });` : ''}
                    button.scrollIntoView({ block: 'center' }); button.focus(); ${keyboard ? '' : 'button.click();'} }`);
                if (keyboard) {
                    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
                    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                    assert.equal(await evaluate(`Boolean(${item}.querySelector('input[data-keyboard-opened="true"]'))`), true);
                }
                const { root } = await call('DOM.getDocument');
                const { nodeId } = await call('DOM.querySelector', { nodeId: root.nodeId,
                    selector: `.layer-item[data-layer-name="${name}"] input[accept=".sld,.qml"]` });
                assert.ok(nodeId);
                await call('DOM.setFileInputFiles', { nodeId, files: [path] });
                if (!wait) return;
                await waitFor(`() => !${item}.querySelector('.polygon-sld-import,.vector-sld-import').hasAttribute('aria-busy') &&
                    ${item}.querySelector('.polygon-sld-status[role="status"]').textContent`);
                return evaluate(`${item}.querySelector('.polygon-sld-status[role="status"]').textContent`);
            };
            for (const [name, specification] of Object.entries(specifications)) {
                const id = name.toLowerCase();
                assert.match(await importFile(name, paths[`${id}Single`], { keyboard: name === 'Point' }), /Imported QML.*4 matched/);
                const importedStatus = await evaluate(`(() => { const status = item('${name}').querySelector('.polygon-sld-status');
                    return [status.querySelector('.style-import-heading strong')?.textContent,
                        status.querySelector('.style-import-name')?.textContent,
                        status.querySelector('.style-import-stats')?.textContent,
                        status.dataset.error || 'false']; })()`);
                assert.equal(importedStatus[0], 'Imported QML', `${name} status heading renders`);
                assert.ok(importedStatus[1] && /\d+ rules · 4 matched/.test(importedStatus[2]) && importedStatus[3] === 'false',
                    `${name} structured status panel renders: ${importedStatus}`);
                assert.deepEqual(await evaluate(`getLayerRecord('${name}').features.map(f => getLayerRecord('${name}').layer.getStyleFunction()(f).length)`),
                    [1, 1, 1, 1], `single style applies to both ${specification.type} geometries`);
            }
            await evaluate(`classifyPolygonLayer(getLayerRecord('Polygon'), 'kind'); updateManagedLayerStyle('Polygon');
                window.manualPolygon = JSON.stringify(getLayerRecord('Polygon').symbology.categories);
                getLayerRecord('Point').pointSize = 9; getLayerRecord('Line').lineStrokeWidth = 5;`);
            const sld = resolve('tests/fixtures/categorized-point.sld');
            // The existing SLD fixture categories use different data; align only the test layer values.
            await evaluate(`getLayerRecord('Point').features[0].set('kind', 'primary');`);
            assert.match(await importFile('Point', sld), /Imported SLD/);
            await evaluate(`getLayerRecord('Point').features[0].set('kind', 'NULL');`);
            for (const name of Object.keys(specifications)) {
                assert.match(await importFile(name, paths[`${name.toLowerCase()}Categories`]), /Imported QML.*1 matched a disabled category/);
                assert.deepEqual(await evaluate(`getLayerRecord('${name}').features.map(f => getLayerRecord('${name}').layer.getStyleFunction()(f).length)`), [1, 0, 1, 1]);
                assert.deepEqual(await evaluate(`[...${itemRef(name)}.querySelectorAll('.polygon-legend-label')].map(e => e.textContent)`),
                    ['Literal NULL', 'Default symbol']);
                assert.equal(await evaluate(`mode('${name}').selectedOptions[0].textContent`), 'Imported QML');
            }
            await evaluate(`getLayerRecord('Point').features[0].set('kind', 'primary');`);
            assert.match(await importFile('Point', sld), /Imported SLD/);
            assert.equal(await evaluate("mode('Point').selectedOptions[0].textContent"), 'Imported SLD');
            await setMode('Point', 'manual');
            await setMode('Line', 'manual');
            await setMode('Polygon', 'single');
            assert.deepEqual(await evaluate(`[getLayerRecord('Point').pointSize, getLayerRecord('Line').lineStrokeWidth,
                getLayerRecord('Polygon').polygonFillColor, mode('Polygon').value]`), [9, 5, '#58677C', 'single']);
            await setMode('Polygon', 'categorized');
            assert.equal(await evaluate("JSON.stringify(getLayerRecord('Polygon').symbology.categories) === manualPolygon"), true);
            await setMode('Polygon', 'imported');
            await setMode('Line', 'imported');
            await evaluate(`getLayerRecord('Point').features[0].set('kind', 'NULL');`);
            assert.match(await importFile('Point', paths.pointCategories), /Imported QML/);

            const snapshot = () => evaluate(`[JSON.stringify(getLayerRecord('Point').symbology), getLayerRecord('Point').pointSize,
                item('Point').querySelector('.vector-legend').innerHTML]`);
            const preserved = await snapshot();
            assert.match(await importFile('Point', paths.invalid), /Malformed QML XML.*Existing styling preserved/);
            assert.match(await importFile('Point', paths.lineSingle), /geometry is incompatible.*Existing styling preserved/);
            assert.deepEqual(await snapshot(), preserved);
            await evaluate(`window.originalCanvasContext = HTMLCanvasElement.prototype.getContext;
                HTMLCanvasElement.prototype.getContext = () => { throw new Error('Injected compilation failure'); };`);
            assert.match(await importFile('Point', paths.pointSingle), /Injected compilation failure.*Existing styling preserved/);
            await evaluate("HTMLCanvasElement.prototype.getContext = originalCanvasContext;");
            assert.deepEqual(await snapshot(), preserved);
            await evaluate(`const layer = getLayerRecord('Point').layer;
                window.previousStyle = layer.getStyle();
                const setStyle = layer.setStyle;
                layer.setStyle = function(style) {
                    layer.setStyle = setStyle; setStyle.call(this, style); throw new Error('Injected application failure');
                };`);
            assert.match(await importFile('Point', paths.pointSingle), /Injected application failure.*Existing styling preserved/);
            assert.equal(await evaluate("getLayerRecord('Point').layer.getStyle() === previousStyle"), true);
            assert.deepEqual(await snapshot(), preserved);

            await evaluate(`const text = File.prototype.text;
                File.prototype.text = function() {
                    if (this.name !== 'pointSingle.qml') return text.call(this);
                    return new Promise(resolve => window.finishStyleRead = () => {
                        delete window.finishStyleRead;
                        return text.call(this).then(resolve);
                    });
                };`);
            await importFile('Point', paths.pointSingle, { wait: false });
            await waitFor('() => window.finishStyleRead');
            await setMode('Point', 'manual');
            await evaluate('finishStyleRead();');
            await waitFor("() => !item('Point').querySelector('.vector-sld-import').hasAttribute('aria-busy')");
            assert.equal(await evaluate("mode('Point').value"), 'manual');
            await importFile('Point', paths.pointSingle, { wait: false });
            await waitFor('() => window.finishStyleRead');
            await importFile('Point', paths.pointCategories);
            await evaluate('finishStyleRead();');
            assert.equal(await evaluate("getLayerRecord('Point').symbology.provenance.fileName"), 'pointCategories.qml');
            t.diagnostic('Disk file selection, SLD↔QML replacement, saved manual styles, validation, compile and application rollback, and stale requests passed.');

            if (process.env.STYLE_QGIS_FIXTURES) {
                assert.match(await importFile('Point', join(artifacts, 'qgis-legacy-point.qml')), /scale-dependent styling/);
                for (const [name, fixture] of [['Point', 'qgis-legacy-prop-marker'], ['Line', 'qgis-option-line'], ['Polygon', 'qgis-option-polygon']]) {
                    assert.match(await importFile(name, join(artifacts, `${fixture}.qml`)), /Imported QML.*4 matched/, fixture);
                    await importFile(name, paths[`${name.toLowerCase()}Categories`]);
                }
                t.diagnostic('QGIS-generated legacy marker and modern dual-encoding line and polygon renderer extracts imported. Full legacy export with scale visibility was rejected.');
            }

            await evaluate(`if (item('Polygon').classList.contains('collapsed')) item('Polygon').querySelector('.layer-expand-btn').click();
                item('Polygon').querySelector('.polygon-sld-import').scrollIntoView({ block: 'center' });`);
            await screenshot('style-import-desktop-1366x768');
            const output = await evaluate(`(async () => {
                const pointLegend = item('Point').querySelector('.vector-legend canvas');
                const legendAlpha = pointLegend.getContext('2d').getImageData(32, 26, 1, 1).data[3];
                const polygonLegend = item('Polygon').querySelector('.polygon-legend svg polygon');
                const lineLegend = item('Line').querySelector('.vector-legend svg line');
                const first = name => getLayerRecord(name).layer.getStyleFunction()(getLayerRecord(name).features[0])[0];
                if (legendAlpha < 28 || !first('Point').getImage().getFill().getColor().includes('235, 20, 90')
                    || !first('Polygon').getFill().getColor().startsWith('rgba(18, 154, 80,') || polygonLegend.getAttribute('fill') !== '#129A50'
                    || first('Line').getStroke().getWidth() !== Number(lineLegend.getAttribute('stroke-width'))
                    || lineLegend.getAttribute('stroke') !== '#1046DC') throw new Error('Map and Layers legend differ.');
                map.renderSync();
                const pixel = map.getPixelFromCoordinate(getLayerRecord('Point').features[0].getGeometry().getCoordinates());
                const ink = [...map.getViewport().querySelectorAll('.ol-layer canvas')].map(canvas =>
                    [...canvas.getContext('2d').getImageData(...pixel.map(Math.round), 1, 1).data])
                    .find(([red, green, , alpha]) => red >= 220 && green <= 40 && alpha >= 28);
                if (!ink) throw new Error('Point absent from rendered map.');
                const text = [];
                const originalFillText = CanvasRenderingContext2D.prototype.fillText;
                CanvasRenderingContext2D.prototype.fillText = function(label, ...args) { text.push(String(label)); return originalFillText.call(this, label, ...args); };
                const blobs = [];
                const makeUrl = URL.createObjectURL;
                URL.createObjectURL = function(blob) { blobs.push(blob); return makeUrl.call(this, blob); };
                const anchorClick = HTMLAnchorElement.prototype.click;
                HTMLAnchorElement.prototype.click = function() { if (!this.download) anchorClick.call(this); };
                const request = window.fetch;
                const shares = [];
                window.fetch = (url, options) => {
                    if (!String(url).includes('/api/share')) return request(url, options);
                    shares.push(JSON.parse(options.body));
                    return Promise.resolve({ ok: true, json: async () => ({ success: true, message: 'Test delivery intercepted' }) });
                };
                const waitForPreview = async kind => {
                    for (let i = 0; i < 200; i++) {
                        const canvas = document.querySelector('#' + kind + 'Modal canvas[role="img"]');
                        if (canvas && text.includes('Literal NULL') && text.includes('Default symbol')) return [canvas.width, canvas.height];
                        await new Promise(resolve => setTimeout(resolve, 30));
                    }
                    throw new Error(kind + ' preview did not render QML legend');
                };
                try {
                    window.openModal('exportModal');
                    const exported = await waitForPreview('export');
                    const output = {};
                    for (const format of ['png', 'jpeg', 'pdf']) {
                        text.length = 0;
                        document.querySelector('input[name="exportFormat"][value="' + format + '"]').checked = true;
                        await window.downloadMap();
                        const blob = blobs.at(-1);
                        if (!blob || !['Point', 'Line', 'Polygon', 'Literal NULL', 'Default symbol'].every(label => text.includes(label))
                            || text.includes('Hidden B')) throw new Error(format + ' output lacks effective QML legend: ' + text.join(', '));
                        const header = new Uint8Array(await blob.slice(0, 5).arrayBuffer());
                        output[format] = format === 'pdf' ? new TextDecoder().decode(header) : header[0];
                    }
                    window.closeModal('exportModal');
                    text.length = 0;
                    window.openModal('shareModal');
                    const shared = await waitForPreview('share');
                    document.getElementById('recipientEmail').value = 'qa@example.test';
                    if (!await window.sendMap() || shares.length !== 1 || !shares[0].imageData) throw new Error('Share interception failed.');
                    return { exported, shared, output, shares: shares.length, legendAlpha, ink };
                } finally {
                    window.closeModal('shareModal');
                    window.fetch = request;
                    CanvasRenderingContext2D.prototype.fillText = originalFillText;
                    URL.createObjectURL = makeUrl;
                    HTMLAnchorElement.prototype.click = anchorClick;
                }
            })()`);
            assert.deepEqual(output.output, { png: 137, jpeg: 255, pdf: '%PDF-' });
            t.diagnostic(JSON.stringify(output));

            await waitFor("() => !document.querySelector('.toast') && !document.querySelector('#shareModal:is(.visible,.active)')");
            for (const [width, height] of [[768, 1024], [390, 844], [844, 390]]) {
                await viewport(width, height, true);
                await waitFor(`() => innerWidth === ${width} && innerHeight === ${height} &&
                    document.querySelector('#layersSidebar[role="dialog"]')?.inert`);
                // Let the workspace's media-query handlers settle before opening the drawer.
                await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
                await evaluate(`document.querySelector('[aria-controls="layersSidebar"]').click()`);
                await waitFor("() => document.querySelector('#layersSidebar[aria-modal=true]:not([inert])')");
                assert.match(await importFile('Polygon', paths.polygonCategories), /Imported QML/);
                assert.deepEqual(await evaluate(`(() => {
                    const current = item('Polygon');
                    const button = current.querySelector('.polygon-sld-import');
                    const formats = current.querySelector('.style-import-formats');
                    const { left, right, top, bottom } = button.getBoundingClientRect();
                    return [button.textContent, formats.innerText, formats.children.length === 2 &&
                        [...formats.children].every(child => getComputedStyle(child).display === 'block'),
                        button === document.activeElement, left >= 0 && right <= innerWidth,
                        top >= 0 && bottom <= innerHeight, document.querySelector('#layersSidebar').classList.contains('is-drawer-open')];
                })()`), ['Import Style', 'Supported formats\nSLD (.sld) · QML (.qml)', true, true, true, true, true], `${width}x${height} drawer`);
                await screenshot(`style-import-drawer-${width}x${height}`);
                await evaluate("document.querySelector('#layersSidebar .drawer-close').click()");
            }
            await importFile('Point', paths.pointSingle, { wait: false });
            await waitFor('() => window.finishStyleRead');
            await evaluate(`const target = item('Point'); removeManagedLayer('Point'); target.remove(); finishStyleRead();`);
            assert.equal(await evaluate("Boolean(getLayerRecord('Point'))"), false);
        });
    } finally {
        await vite.close();
        assert.equal(dirname(resolve(files)), artifacts);
        await rm(files, { recursive: true, force: true, maxRetries: 3 });
    }
});
