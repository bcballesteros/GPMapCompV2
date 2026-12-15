import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { createServer } from 'vite';
import { browserSession } from './helpers/browser-session.js';

test('Save Features round-trips through Upload Dataset and Load Features', {
    skip: !process.env.TEST_SAVED_FEATURES_BROWSER, timeout: 90000
}, async t => {
    const server = await createServer({ envFile: false, server: { host: '127.0.0.1', port: 0, open: false } });
    await server.listen();
    try {
        await browserSession(async call => {
            const evaluate = async (expression) => (await call('Runtime.evaluate', {
                expression, awaitPromise: true, returnByValue: true
            })).result.value;
            await call('Network.enable');
            await call('Network.setBlockedURLs', { urls: ['https://*', 'http://192.168.*'] });
            await call('Page.addScriptToEvaluateOnNewDocument', { source: `
                window.savedFeaturesConsole = { errors: [], warnings: [] };
                for (const [method, key] of [['error', 'errors'], ['warn', 'warnings']]) {
                    const original = console[method];
                    console[method] = (...args) => {
                        window.savedFeaturesConsole[key].push(args.map(arg => arg?.stack || String(arg)).join(' '));
                        original.apply(console, args);
                    };
                }
                window.addEventListener('error', event => {
                    if (event.message === 'ResizeObserver loop completed with undelivered notifications.') {
                        window.savedFeaturesConsole.warnings.push(event.message);
                    } else {
                        window.savedFeaturesConsole.errors.push(event.error?.stack || event.message);
                    }
                });
                window.addEventListener('unhandledrejection', event => {
                    window.savedFeaturesConsole.errors.push(event.reason?.stack || String(event.reason));
                });
            ` });
            await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
            const { port } = server.httpServer.address();
            const { frameId } = await call('Page.navigate', { url: `http://127.0.0.1:${port}/GPMapCompV2/` });
            assert.ok(frameId);
            try {
                assert.equal(await evaluate(`import('/GPMapCompV2/tests/saved-features-upload.browser.js')
                    .then(suite => { window.savedFeaturesSuite = suite; return suite.verifySavedFeaturesUpload(); })`), true);
                if (process.env.TEST_SAVED_FEATURES_SCREENSHOTS) {
                    await evaluate('window.savedFeaturesSuite.waitForReviewReady()');
                }
                const viewports = [[1366, 768], [768, 1024], [390, 844], [844, 390]];
                const setViewport = async (width, height) => {
                    const mobile = width <= 1024;
                    await call('Emulation.setTouchEmulationEnabled', { enabled: mobile });
                    await call('Emulation.setDeviceMetricsOverride', {
                        width, height, deviceScaleFactor: 1, mobile,
                        screenOrientation: width > height ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 }
                    });
                };

                for (const [width, height] of viewports) {
                    await setViewport(width, height);
                    assert.equal(await evaluate(`window.savedFeaturesSuite.verifyGeoJSONModalLayout(${width}, ${height})`), true);
                }
                await evaluate('window.savedFeaturesSuite.openSaveLayoutReview()');
                const directory = '.tmp/batch-c';
                if (process.env.TEST_SAVED_FEATURES_SAMPLE || process.env.TEST_SAVED_FEATURES_SCREENSHOTS) {
                    await mkdir(directory, { recursive: true });
                }
                if (process.env.TEST_SAVED_FEATURES_SAMPLE) {
                    await writeFile(`${directory}/saved-features.geojson`, await evaluate('window.savedFeaturesSuite.getDownloadedGeoJSON()'));
                }
                for (const [width, height] of viewports) {
                    await setViewport(width, height);
                    assert.equal(await evaluate(`window.savedFeaturesSuite.verifySaveModalLayout(${width}, ${height})`), true);
                    if (process.env.TEST_SAVED_FEATURES_SCREENSHOTS) {
                        const { data } = await call('Page.captureScreenshot', { format: 'png' });
                        await writeFile(`${directory}/saved-features-${width}x${height}.png`, Buffer.from(data, 'base64'));
                    }
                }
            } finally {
                const { errors, warnings } = await evaluate('window.savedFeaturesConsole');
                for (const warning of warnings.filter(message => !message.includes('Simulated Saved Features navigation failure'))) {
                    t.diagnostic(warning);
                }
                assert.deepEqual(errors, [], 'Chrome reported application errors');
            }
        });
    } finally {
        await server.close();
    }
});
