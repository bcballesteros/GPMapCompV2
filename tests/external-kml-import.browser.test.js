import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import test from 'node:test';
import { createServer } from 'vite';
import { readKmlImportConfig } from '../server/config/kmlImport.js';
import { createKmlImportRouter } from '../server/routes/kmlImport.js';
import { browserSession } from './helpers/browser-session.js';

const APP = '/GPMapCompV2/';
const API = '/api/import/kml';
const PROBE = '/external-kml-resource-probe';
const FORM_FIXTURE = '/external-kml-form-fixture';
const BACKGROUND_URLS = ['https://*', 'http://192.168.*'];
const kml = contents => `<kml xmlns="http://www.opengis.net/kml/2.2"><Document>${contents}</Document></kml>`;
const placemark = (name, geometry) => `<Placemark><name>${name}</name>${geometry}</Placemark>`;
const point = '<Point><coordinates>121,14.5,0</coordinates></Point>';
const line = '<LineString><coordinates>120.99,14.49 121.02,14.51</coordinates></LineString>';
const polygon = '<Polygon><outerBoundaryIs><LinearRing><coordinates>121,14.49 121.01,14.50 121,14.51 121,14.49</coordinates></LinearRing></outerBoundaryIs></Polygon>';
const mixed = kml(placemark('Point', point) + placemark('Line', line) + placemark('Polygon', polygon));

function benchmarkFixture(mib) {
    const target = mib * 1024 * 1024;
    const coordinateCount = 12;
    const example = index => {
        const coordinates = Array.from({ length: coordinateCount }, (_, step) =>
            `${(121 + (index % 300 + step) / 10000).toFixed(8)},${(14.5 + (Math.floor(index / 300) + step) / 10000).toFixed(8)},0`
        ).join(' ');
        return placemark(`Segment ${String(index).padStart(6, '0')}`,
            `<description>${'Synthetic survey data for local geometry verification. '.repeat(5)}</description>` +
            `<ExtendedData><Data name="Survey district"><value>Training district</value></Data></ExtendedData>` +
            `<LineString><coordinates>${coordinates}</coordinates></LineString>`);
    };
    const features = Math.floor((target - kml('').length) / example(0).length);
    const xml = kml(Array.from({ length: features }, (_, index) => example(index)).join(''));
    return { xml, features, coordinates: features * coordinateCount };
}

test('external KML opens in Map Composer through the Vite proxy', {
    skip: !process.env.TEST_EXTERNAL_KML_BROWSER, timeout: 240_000
}, async t => {
    const key = randomBytes(32).toString('base64url');
    const app = express();
    const backend = createHttpServer(app);
    const redemptions = [];
    let router;
    let nextRedemptionResponse;
    let resourceHits = 0;
    app.use(API, (req, res, next) => {
        if (req.path === '/redeem') {
            redemptions.push(performance.now());
            if (nextRedemptionResponse) {
                const respond = nextRedemptionResponse;
                nextRedemptionResponse = undefined;
                return respond(res);
            }
        }
        return router(req, res, next);
    });
    app.get(PROBE, (req, res) => {
        resourceHits++;
        res.status(204).end();
    });
    app.get(FORM_FIXTURE, (req, res) => res.type('html').send('<!doctype html><title>KML form fixture</title><body></body>'));
    await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
    let vite;
    try {
        vite = await createServer({
            envFile: false,
            server: {
                host: '127.0.0.1', port: 0, open: false, strictPort: true,
                proxy: {
                    '/api': { target: `http://127.0.0.1:${backend.address().port}` },
                    [PROBE]: { target: `http://127.0.0.1:${backend.address().port}` }
                }
            }
        });
        await vite.listen();
        const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
        const config = readKmlImportConfig({
            KML_IMPORT_ENABLED: 'true', KML_IMPORT_ALLOW_INSECURE_HTTP: 'true',
            KML_IMPORT_API_KEY: key, KML_IMPORT_APP_ORIGIN: origin
        });
        router = createKmlImportRouter(config);
        const auth = { Authorization: `Bearer ${key}` };
        async function submit(xml, fileName = 'external_survey.kml') {
            const body = new FormData();
            body.set('file', new Blob([xml], { type: 'application/vnd.google-earth.kml+xml' }), fileName);
            const response = await fetch(origin + API, {
                method: 'POST', headers: auth, body
            });
            assert.equal(response.status, 201);
            return (await response.json()).importUrl;
        }
        await browserSession(async call => {
            const evaluate = async expression => (await call('Runtime.evaluate', {
                expression, awaitPromise: true, returnByValue: true
            })).result.value;
            await call('Network.enable');
            await call('Network.setBlockedURLs', { urls: BACKGROUND_URLS });
            await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
            await call('Page.addScriptToEvaluateOnNewDocument', { source: `
                window.importMetrics = { longTasks: [] };
                new PerformanceObserver(list => {
                    importMetrics.longTasks.push(...list.getEntries().map(entry => ({
                        start: entry.startTime, duration: entry.duration
                    })));
                }).observe({ type: 'longtask', buffered: true });
                new MutationObserver(() => {
                    const title = document.querySelector('.toast.success .toast-title');
                    if (title?.textContent === 'External KML Imported') importMetrics.added ??= performance.now();
                    if ([...document.querySelectorAll('.toast-title')].some(title => title.textContent === 'Importing KML')) {
                        importMetrics.parsing ??= performance.now();
                    }
                }).observe(document, { subtree: true, childList: true });
                const originalFetch = window.fetch;
                window.fetch = function (input, ...args) {
                    if (input === '/api/import/kml/redeem') importMetrics.retrieving ??= performance.now();
                    return originalFetch.call(this, input, ...args);
                };
            ` });
            async function waitFor(expression) {
                for (let index = 0; index < 240; index++) {
                    const value = await evaluate(expression);
                    if (value) return value;
                    await delay(100);
                }
                assert.fail(`Browser condition timed out: ${expression}`);
            }
            async function open(url) {
                // Reopen the original URL in a fresh document, as in a new tab.
                await call('Page.navigate', { url: 'about:blank' });
                await waitFor('location.href === "about:blank"');
                await call('Page.navigate', { url });
                await waitFor('document.body?.classList.contains("app-ready")');
            }
            const store = `import('${APP}src/state/store.js')`;
            const toast = text => waitFor(`document.querySelector('#toastContainer')?.textContent.includes(${JSON.stringify(text)})`);
            const layer = name => waitFor(`[...document.querySelectorAll('.layer-name')].some(node => node.textContent === ${JSON.stringify(name)})`);
            const verifyZoom = (name, types) => waitFor(`${store}.then(({getState, getLayerRecord}) => {
                const record = getLayerRecord(${JSON.stringify(name)});
                if (!record) return false;
                const view = getState().map.getView();
                const center = view.getCenter();
                const extent = record.source.getExtent();
                return JSON.stringify(record.features.map(feature => feature.getGeometry().getType())) === ${JSON.stringify(JSON.stringify(types))}
                    && center.every((value, axis) => Math.abs(value - (extent[axis] + extent[axis + 2]) / 2) < 1)
                    && view.getZoom() > 10 && !view.getAnimating();
            })`);

            await open(origin + APP + '?ordinary=1#section');
            assert.deepEqual(await evaluate('[location.search, location.hash]'), ['?ordinary=1', '#section']);
            assert.equal(redemptions.length, 0);

            const link = await submit(mixed);
            const decorated = new URL(link);
            decorated.search = '?training=1';
            decorated.hash = `section&${decorated.hash.slice(1)}&mode=map`;
            await open(decorated.href);
            await verifyZoom('External Survey', ['Point', 'LineString', 'Polygon']);
            await toast('External KML Imported');
            assert.deepEqual(await evaluate('[location.search, location.hash]'), ['?training=1', '#section&mode=map']);
            await evaluate(`import('${APP}src/app/external-kml-import.js').then(async module => {
                module.captureExternalKmlLink();
                await Promise.all([module.initializeExternalKmlImport(), module.initializeExternalKmlImport()]);
            })`);
            assert.equal(redemptions.length, 1);
            assert.equal(await evaluate('document.querySelectorAll(".layer-item").length'), 1);

            await open(link);
            await layer('External Survey');
            assert.equal(redemptions.length, 2);

            // Exercise the actual manual file input and existing layer removal workflow.
            await evaluate(`(async () => {
                window.openAddGeospatialData('upload');
                document.querySelector('#dataTypeSelect').value = 'kml';
                window.updateDataSection();
                const data = new DataTransfer();
                data.items.add(new File([${JSON.stringify(kml(placemark('Manual', point)))}], 'manual_point.kml'));
                const input = document.querySelector('#kmlInput');
                input.files = data.files;
                input.dispatchEvent(new Event('change', { bubbles: true }));
                await window.submitUpload();
            })()`);
            await verifyZoom('Manual Point', ['Point']);
            await evaluate(`(() => {
                const item = [...document.querySelectorAll('.layer-item')]
                    .find(item => item.dataset.layerName === 'External Survey');
                item.querySelector('[data-action="remove"]').click();
                document.querySelector('#confirmationDialogConfirm').click();
            })()`);
            await waitFor('document.querySelectorAll(".layer-item").length === 1');

            const grantResponse = await fetch(origin + API + '/form-token', { method: 'POST', headers: auth });
            assert.equal(grantResponse.status, 201);
            const { formToken } = await grantResponse.json();
            const formOrigin = `http://127.0.0.1:${backend.address().port}`;
            await call('Page.navigate', { url: formOrigin + FORM_FIXTURE });
            await waitFor('document.title === "KML form fixture"');
            await evaluate(`(() => {
                const form = Object.assign(document.createElement('form'), {
                    method: 'POST', action: '${origin + API}', enctype: 'multipart/form-data'
                });
                const grant = Object.assign(document.createElement('input'), {
                    type: 'hidden', name: 'formToken', value: ${JSON.stringify(formToken)}
                });
                const file = Object.assign(document.createElement('input'), { type: 'file', name: 'file' });
                const data = new DataTransfer();
                data.items.add(new File([${JSON.stringify(kml(placemark('Form area', polygon)))}], 'form_polygon.kml'));
                file.files = data.files;
                form.append(grant, file);
                document.body.append(form);
                setTimeout(() => form.submit(), 0);
            })()`);
            await waitFor(`location.origin === ${JSON.stringify(origin)} && document.body?.classList.contains("app-ready")`);
            await verifyZoom('Form Polygon', ['Polygon']);
            assert.equal(await evaluate('location.pathname + location.hash'), APP);
            assert.equal(await evaluate('location.origin'), origin);

            await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
            await open(origin + APP + '#import=bad');
            await toast('invalid or has expired');
            assert.equal(redemptions.length, 3);
            assert.equal(await evaluate('location.hash'), '');
            assert.equal(await evaluate(`(() => {
                const bounds = document.querySelector('.toast').getBoundingClientRect();
                return bounds.left >= 0 && bounds.right <= innerWidth && bounds.height > 0;
            })()`), true);
            await open(origin + APP + '#import=' + 'A'.repeat(43));
            await toast('invalid or has expired');
            assert.equal(redemptions.length, 4);
            await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });

            router = createKmlImportRouter({ ...config, ttlSeconds: 1 });
            const expiring = await submit(mixed);
            await delay(1100);
            await open(expiring);
            await toast('invalid or has expired');

            router = createKmlImportRouter({ enabled: false });
            await open(link);
            await toast('disabled or unavailable');
            router = createKmlImportRouter({ enabled: false, misconfigured: true });
            await open(link);
            await toast('is unavailable');
            router = createKmlImportRouter(config);

            const retryLink = await submit(kml(placemark('Retry line', line)), 'retry_line.kml');
            nextRedemptionResponse = res => res.set('Retry-After', '1').status(429).json({ success: false });
            await open(retryLink);
            await toast('Retrying once');
            await layer('Retry Line');
            assert.ok(redemptions.at(-1) - redemptions.at(-2) >= 990);
            assert.equal(await evaluate('document.querySelectorAll(".layer-item").length'), 1);

            nextRedemptionResponse = res => res.set('Retry-After', '1').status(500).json({ success: false });
            await open(retryLink);
            await toast('Retrying once');
            await layer('Retry Line');

            const beforeMalformedResponse = redemptions.length;
            nextRedemptionResponse = res => res.type('json').send(Buffer.from([0x22, 0xc3, 0x22]));
            await open(retryLink);
            await toast('The import server could not return the dataset');
            assert.equal(redemptions.length, beforeMalformedResponse + 1);
            assert.equal(await evaluate('document.querySelectorAll(".layer-item").length'), 0);

            await call('Network.setBlockedURLs', { urls: [...BACKGROUND_URLS, origin + API + '/redeem'] });
            await open(retryLink);
            await toast('Could not reach the import server. Reopen the original link');
            assert.equal(await evaluate('document.querySelectorAll(".layer-item").length'), 0);
            await call('Network.setBlockedURLs', { urls: BACKGROUND_URLS });
            await open(retryLink);
            await layer('Retry Line');

            const resource = origin + PROBE;
            const unsafe = kml(`<NetworkLink><Link><href>${resource}</href></Link></NetworkLink>
                <Style id="external"><IconStyle><Icon><href>${resource}</href></Icon></IconStyle></Style>
                <GroundOverlay><Icon><href>${resource}</href></Icon></GroundOverlay>
                <iframe xmlns="http://www.w3.org/1999/xhtml" src="${resource}"/>
                <img xmlns="http://www.w3.org/1999/xhtml" src="${resource}"/>
                <Placemark xml:base="${resource}"><styleUrl>#external</styleUrl>
                <description><![CDATA[<img src="${resource}" onerror="window.kmlScriptRan=true">]]></description>
                <ExtendedData><Data name="geometry"><value>override</value></Data>
                <Data name="__proto__"><value>override</value></Data>
                <Data name="District"><displayName><![CDATA[<img src="${resource}">]]></displayName><value>Test district</value></Data></ExtendedData>
                ${point}</Placemark>`);
            await open(await submit(unsafe, '<unsafe>.kml'));
            await toast('External KML Imported');
            const safety = await evaluate(`${store}.then(({getState, getLayerRecord}) => {
                const name = getState().currentLayerName;
                const feature = getLayerRecord(name).features[0];
                window.openAttributeTable();
                return [feature.getGeometry().getType(), feature.get('District'), feature.get('styleUrl') ?? null,
                    Boolean(window.kmlScriptRan),
                    document.querySelectorAll('img[src*="${PROBE}"], iframe[src*="${PROBE}"]').length];
            })`);
            assert.equal(safety[0], 'Point');
            assert.equal(safety[1], 'Test district');
            assert.equal(safety[2], null);
            assert.deepEqual(safety.slice(3), [false, 0]);
            assert.equal(resourceHits, 0);

            await open(await submit(kml(placemark('Bad geometry', '<Point><coordinates>oops</coordinates></Point>'))));
            await toast('invalid or unsupported KML');
            const overBudget = kml(placemark('Too many coordinates', `<LineString><coordinates>${'121,14 '.repeat(500_001)}</coordinates></LineString>`));
            await open(await submit(overBudget));
            await toast('500,000 coordinate tuples');
            assert.equal(await evaluate('document.querySelectorAll(".layer-item").length'), 0);

            for (const [contents, limit] of [
                ['<Placemark/>'.repeat(50_001), '50,000 placemarks'],
                ['<Schema/>'.repeat(400_000), '400,000 XML elements']
            ]) {
                await open(await submit(kml(contents)));
                await toast(limit);
                assert.equal(await evaluate('document.querySelectorAll(".layer-item").length'), 0);
            }

            const survey = kml(Array.from({ length: 320 }, (_, index) =>
                placemark(`Survey site ${index}`,
                    `<ExtendedData><Data name="Survey field ${index}"><value>Observed</value></Data></ExtendedData>${point}`)
            ).join(''));
            await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
            await open(await submit(survey, 'survey.kml'));
            await layer('Survey');
            await evaluate('window.openAttributeTable()');
            await toast('100,000-cell display limit');
            assert.equal(await evaluate('document.querySelector("#attributeTable") === null'), true);
            assert.equal(await evaluate(`(() => {
                const bounds = document.querySelector('.toast.warning').getBoundingClientRect();
                return bounds.left >= 0 && bounds.right <= innerWidth && bounds.height > 0;
            })()`), true);
            await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });

            await open(origin + APP);
            const registration = await evaluate(`Promise.all([
                ${store}, import('${APP}src/tools/upload-tool.js'),
                import('${APP}src/services/shapefile-service.js')
            ]).then(async ([{getState, setCurrentLayerData}, {registerExternalKmlLayer}, {parseUploadFile}]) => {
                const xml = ${JSON.stringify(kml(placemark('Survey point', point)))};
                const file = new File([xml], 'survey.kml');
                const dataset = await parseUploadFile({ type: 'kml', file });
                const state = getState();
                const layerList = document.querySelector('#layerList');
                const before = state.map.getLayers().getLength();
                let failed = false;
                layerList.querySelectorAll = () => {
                    delete layerList.querySelectorAll;
                    throw new Error('Layer list temporarily unavailable');
                };
                try {
                    registerExternalKmlLayer(dataset, 'survey.kml');
                } catch {
                    failed = true;
                } finally {
                    delete layerList.querySelectorAll;
                }
                const rollback = [failed, state.map.getLayers().getLength() === before,
                    Object.keys(state.uploadedLayers).length, state.currentLayerName,
                    layerList.querySelectorAll('.layer-item').length];

                window.openAddGeospatialData('upload');
                document.querySelector('#layerName').value = 'Survey';
                let finishReading;
                file.text = () => new Promise(resolve => { finishReading = resolve; });
                setCurrentLayerData({ type: 'kml', file });
                const manual = window.submitUpload();
                registerExternalKmlLayer(dataset, 'survey.kml');
                finishReading(xml);
                await manual;
                return {
                    rollback,
                    names: Object.keys(state.uploadedLayers),
                    layerCount: state.map.getLayers().getLength() - before
                };
            })`);
            assert.deepEqual(registration, {
                rollback: [true, true, 0, null, 0],
                names: ['Survey', 'Survey 2'],
                layerCount: 2
            });
            await open(retryLink);
            await layer('Retry Line');

            if (process.env.TEST_EXTERNAL_KML_BENCHMARK) {
                for (const mib of [1, 5, 10, 20]) {
                    const fixture = benchmarkFixture(mib);
                    await open(await submit(fixture.xml, 'benchmark.kml'));
                    await layer('Benchmark');
                    await toast('External KML Imported');
                    await waitFor(`${store}.then(({getState}) => !getState().map.getView().getAnimating())`);
                    assert.equal(await evaluate(`${store}.then(({getLayerRecord}) => getLayerRecord('Benchmark').source.getFeatures().length)`), fixture.features);
                    const metrics = await evaluate('window.importMetrics');
                    const heap = await call('Runtime.getHeapUsage');
                    const tasks = metrics.longTasks.filter(task => task.start >= metrics.parsing);
                    t.diagnostic(JSON.stringify({
                        bytes: fixture.xml.length, features: fixture.features, coordinates: fixture.coordinates,
                        retrieveToLayerMs: Math.round(metrics.added - metrics.retrieving),
                        parseToLayerMs: Math.round(metrics.added - metrics.parsing),
                        longestTaskMs: Math.max(0, ...tasks.map(task => task.duration)),
                        rendererJsHeapMiB: Math.round(heap.usedSize / 1024 ** 2)
                    }));
                }
            }
        });
    } finally {
        await vite?.close();
        await new Promise(resolve => backend.close(resolve));
    }
});

test('external KML opens through same-origin HTTPS routes in the production build', {
    skip: !process.env.TEST_EXTERNAL_KML_TLS_CERT || !process.env.TEST_EXTERNAL_KML_TLS_KEY, timeout: 60_000
}, async () => {
    const [cert, key] = await Promise.all([
        readFile(process.env.TEST_EXTERNAL_KML_TLS_CERT), readFile(process.env.TEST_EXTERNAL_KML_TLS_KEY)
    ]);
    const app = express();
    let router;
    app.use(API, (req, res, next) => router(req, res, next));
    app.use(APP, express.static('dist'));
    const https = createHttpsServer({ cert, key }, app);
    const http = createHttpServer(app);
    try {
        await Promise.all([https, http].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
        const apiKey = randomBytes(32).toString('base64url');
        const origin = `https://127.0.0.1:${https.address().port}`;
        router = createKmlImportRouter(readKmlImportConfig({
            KML_IMPORT_ENABLED: 'true', KML_IMPORT_APP_ORIGIN: origin, KML_IMPORT_API_KEY: apiKey
        }));
        const response = await fetch(`http://127.0.0.1:${http.address().port}${API}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/xml' },
            body: kml(placemark('Production point', point))
        });
        assert.equal(response.status, 201);
        const { importUrl } = await response.json();
        await browserSession(async call => {
            // The generated certificate is trusted only for this isolated Chrome session.
            await call('Security.setIgnoreCertificateErrors', { ignore: true });
            await call('Network.enable');
            await call('Network.setBlockedURLs', {
                urls: ['https://*geoportal.gov.ph/*', 'https://fonts.*', 'https://cdnjs.*', 'http://192.168.*']
            });
            await call('Page.navigate', { url: importUrl });
            for (let index = 0; index < 200; index++) {
                const { result } = await call('Runtime.evaluate', {
                    expression: `location.protocol === 'https:' && !location.hash &&
                        document.querySelector('.layer-name')?.textContent === 'Import' &&
                        document.querySelector('#toastContainer').textContent.includes('External KML Imported')`,
                    returnByValue: true
                });
                if (result.value) return;
                await delay(100);
            }
            assert.fail('Built Map Composer did not automatically import the HTTPS link');
        });
    } finally {
        await Promise.all([https, http].map(server => new Promise(resolve => server.close(resolve))));
    }
});
