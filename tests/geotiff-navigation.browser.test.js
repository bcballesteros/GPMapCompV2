import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createServer, preview } from 'vite';
import { browserSession } from './helpers/browser-session.js';

// GDAL-projected corners of the 384 × 128 three-band PRS92 test image.
const corners = [
    [13523548.607635, 1785129.677268], [13527222.944241, 1785156.187968],
    [13527231.626883, 1783923.790893], [13523557.482571, 1783897.300260]
];
const colors = [[20, 210, 70], [208, 70, 22], [240, 210, 60]];

function measureCoverage(rgba, width, map, bounds) {
    const [nw, ne, se, sw] = corners;
    return colors.map((color, index) => {
        let matched = 0;
        let expected = 0;
        // Sample each region on a 2-pixel grid, inset from the image and color edges.
        for (let y = 6; y < 122; y += 2) {
            for (let x = index * 128 + 6; x < (index + 1) * 128 - 6; x += 2) {
                const u = x / 384;
                const v = y / 128;
                const coordinate = nw.map((n, axis) => (n * (1 - u) + ne[axis] * u) * (1 - v) +
                    (sw[axis] * (1 - u) + se[axis] * u) * v);
                const [px, py] = map.getPixelFromCoordinate(coordinate).map(Math.round);
                if (px < 12 || py < 12 || px >= bounds.width - 12 || py >= bounds.height - 12) continue;
                const offset = (Math.round(py + bounds.top) * width + Math.round(px + bounds.left)) * 4;
                expected++;
                if (color.every((value, channel) => Math.abs(rgba[offset + channel] - value) <= 3)) matched++;
            }
        }
        return { matched, expected };
    });
}

for (const production of [false, true]) {
    test(`GeoTIFF retains interior coverage through map navigation (${production ? 'production' : 'dev'})`, {
        skip: !process.env.TEST_GEOTIFF_BROWSER, timeout: 90000
    }, async t => {
        const options = { host: '127.0.0.1', port: 0, open: false };
        const server = production ? await preview({ envFile: false, preview: options })
            : await createServer({ envFile: false, cacheDir: 'node_modules/.vite/geotiff-navigation', server: options });
        if (!production) await server.listen();
        try {
            const bytes = (await readFile(new URL('./fixtures/geotiff/prs92-navigation.tif', import.meta.url))).toString('base64');
            const script = await readFile(new URL('./geotiff.browser.js', import.meta.url), 'utf8');
            await browserSession(async call => {
                await call('Page.addScriptToEvaluateOnNewDocument', { source: `
                    window.testState = {}; window.errors = [];
                    window.addEventListener('gpmap:statechange', ({ detail }) => testState[detail.key] = detail.value);
                    window.addEventListener('error', event => errors.push(event.message));
                    window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
                ` });
                await call('Network.enable');
                await call('Network.setBlockedURLs', { urls: ['https://*', 'http://192.168.*', '*/api/share*'] });
                await call('Emulation.setDeviceMetricsOverride', { width: 1780, height: 900, deviceScaleFactor: 1, mobile: false });
                await call('Page.navigate', { url: `http://127.0.0.1:${server.httpServer.address().port}/GPMapCompV2/` });

                const run = async body => {
                    const { result } = await call('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
                        expression: `(async () => { ${script}\n${body} })().catch(error => ({ failure: error.stack }))` });
                    assert.equal(result.value?.failure, undefined);
                    return result.value;
                };
                await run(`await waitFor(() => testState.map && document.body.classList.contains('app-ready'), 'app startup');
                    changeBasemap('google');
                    const map = testState.map;
                    const tile = document.createElement('canvas'); tile.width = tile.height = 256;
                    const url = tile.toDataURL();
                    map.getLayers().item(0).getSource().setTileUrlFunction(() => url);
                    const style = document.createElement('style');
                    style.textContent = '.map-control-stack, .map-overlay, .ol-scale-bar, #toastContainer { visibility: hidden !important }';
                    document.head.append(style);
                    window.completedRasterFrames = 0;
                    map.on('rendercomplete', () => {
                        if (records()['Prs92 Navigation'] && !map.getView().getAnimating()) completedRasterFrames++;
                    });
                    await addRaster(decode(${JSON.stringify(bytes)}), 'prs92-navigation.tif', 'Prs92 Navigation');
                    window.rasterFitCenter = map.getView().getCenter();
                    check(Math.abs(map.getView().getZoom() - 15.5) < 0.02, 'Automatic fit at fractional zoom 15.5');`);

                for (const [label, action] of [
                    ['upload fit', ''],
                    ['zoom out to 14.5', 'view.setZoom(14.5);'],
                    ['zoom in to 15.5', 'view.setZoom(15.5);'],
                    ['Home View then Zoom to Layer', `byId('resetView').click();
                        await waitFor(() => !view.getAnimating(), 'Home View');
                        previous = completedRasterFrames;
                        item('Prs92 Navigation').querySelector('.layer-actions-trigger').click();
                        document.querySelector('[data-layer-floating-root] [data-action=zoom]').click();`],
                    ['pan east', 'view.setCenter([rasterFitCenter[0] + 440, rasterFitCenter[1]]);'],
                    ['pan northwest', 'view.setCenter([rasterFitCenter[0] - 440, rasterFitCenter[1] + 250]);'],
                    ['rapid navigation back to 15.5', `for (let i = 0; i < 12; i++) {
                        view.setZoom(i % 2 ? 16.5 : 14.5);
                        view.setCenter([rasterFitCenter[0] + (i % 3 - 1) * 580, rasterFitCenter[1] + (i % 5 - 2) * 250]);
                        await new Promise(requestAnimationFrame);
                    }
                    previous = completedRasterFrames;
                    view.setCenter(rasterFitCenter);
                    view.setZoom(15.5);`]
                ]) {
                    const completed = await run(`const view = testState.map.getView();
                        let previous = ${action ? 'completedRasterFrames' : '0'};
                        ${action}
                        return waitFor(() => completedRasterFrames > previous && !view.getAnimating(),
                            ${JSON.stringify(label)}, 8000).then(() => true, () => false);`);
                    const { data } = await call('Page.captureScreenshot', { format: 'png' });
                    const coverage = await run(`const corners = ${JSON.stringify(corners)}, colors = ${JSON.stringify(colors)};
                        ${measureCoverage.toString()}
                        const canvas = await outputCanvas(new Blob([decode(${JSON.stringify(data)})]), 'png');
                        const rgba = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
                        const map = testState.map;
                        return measureCoverage(rgba, canvas.width, map, map.getViewport().getBoundingClientRect());`);
                    t.diagnostic(`${label} ${JSON.stringify(coverage)}`);
                    assert.ok(coverage.every(({ matched, expected }) => expected > 2000 && matched === expected),
                        `${label} left gaps in the visible raster interior`);
                    assert.ok(completed, `${label} did not complete a natural frame`);
                }
                await run("await removeRaster('Prs92 Navigation'); check(!errors.length, errors.join(' / '));");
            });
        } finally {
            if (production) await new Promise(resolve => server.httpServer.close(resolve));
            else await server.close();
        }
    });
}
