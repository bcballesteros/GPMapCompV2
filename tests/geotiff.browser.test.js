import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createServer, preview } from 'vite';
import { REMOTE_COG_ENABLED } from '../src/config/constants.js';
import { browserSession } from './helpers/browser-session.js';
import { serveGeoTiffRanges } from './helpers/geotiff-range-server.js';

for (const production of [false, true]) {
    test(`GeoTIFF picker, managed layers and raster output (${production ? 'production' : 'dev'})`, {
        skip: !process.env.TEST_GEOTIFF_BROWSER, timeout: 120000
    }, async t => {
        const options = { host: '127.0.0.1', port: 0, open: false };
        const server = production ? await preview({ envFile: false, preview: options })
            : await createServer({ envFile: false, server: options });
        if (!production) await server.listen();
        let ranges;
        try {
            const names = ['gray-utm-lzw', 'rgba-cog', 'rgb-mercator'];
            const fixtures = Object.fromEntries(await Promise.all(names.map(async name => [name,
                (await readFile(new URL(`./fixtures/geotiff/${name}.tif`, import.meta.url))).toString('base64')])));
            if (REMOTE_COG_ENABLED) {
                ranges = await serveGeoTiffRanges(Buffer.from(fixtures['rgba-cog'], 'base64'), Buffer.from(fixtures['gray-utm-lzw'], 'base64'));
            }
            const script = await readFile(new URL('./geotiff.browser.js', import.meta.url), 'utf8');
            const port = server.httpServer.address().port;
            const result = await browserSession(async call => {
                await call('Page.addScriptToEvaluateOnNewDocument', {
                    source: `window.testState = {}; window.errors = [];
                        window.addEventListener('gpmap:statechange', ({ detail }) => testState[detail.key] = detail.value);
                        window.addEventListener('error', event => errors.push(event.message));
                        window.addEventListener('unhandledrejection', event => errors.push(String(event.reason))); `
                });
                await call('Network.enable');
                if (ranges) await call('Security.setIgnoreCertificateErrors', { ignore: true });
                await call('Network.setBlockedURLs', { urls: ranges
                    ? ['https://*.gov.ph/*', 'https://*.arcgisonline.com/*', 'https://*.google.com/*', 'https://*.openstreetmap.org/*', 'http://192.168.*']
                    : ['https://*', 'http://192.168.*'] });
                await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
                await call('Page.navigate', { url: `http://127.0.0.1:${port}/GPMapCompV2/` });
                const evaluate = async expression => (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value;
                const desktop = await evaluate(`(async () => { ${script}\n
                    return runGeoTiffBrowser(${JSON.stringify(fixtures)}, ${JSON.stringify(ranges?.url)}, ${!production}).catch(error => ({ failure: error.stack })); })()`);
                assert.equal(desktop.failure, undefined);
                const targets = await call('Target.getTargets');
                assert.equal(targets.targetInfos.filter(target => target.type === 'worker').length, 0, 'Raster workers are released');

                const responsive = [];
                for (const [width, height] of [[768, 1024], [390, 844], [844, 390]]) {
                    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
                    await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
                    const layout = await evaluate(`(async () => { ${script}\n
                        return inspectGeoTiffDrawer(${JSON.stringify(fixtures['rgba-cog'])}, ${REMOTE_COG_ENABLED}).catch(error => ({ failure: error.stack })); })()`);
                    assert.equal(layout.failure, undefined);
                    responsive.push(layout);
                }
                return { desktop, responsive };
            });
            t.diagnostic(JSON.stringify(result));
        } finally {
            await ranges?.close();
            if (production) await new Promise(resolve => server.httpServer.close(resolve));
            else await server.close();
        }
    });
}
