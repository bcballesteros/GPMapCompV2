import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { browserSession } from './helpers/browser-session.js';

test('output map elements persist independently and match previews, downloads and mocked Share files', {
    skip: !process.env.TEST_MAP_ELEMENTS_BROWSER, timeout: 120000
}, async () => {
    const vite = await createServer({ server: { host: '127.0.0.1', port: 0 } });
    const dir = process.env.MAP_ELEMENTS_SCREENSHOT_DIR;
    if (dir) await mkdir(dir, { recursive: true });
    try {
        await vite.listen();
        await browserSession(async call => {
            const base = '/GPMapCompV2';
            const evaluate = async expression => {
                const { result } = await call('Runtime.evaluate', {
                    expression: `(async () => { try { return { value: await (${expression}) }; } catch (error) { return { failure: error.stack }; } })()`,
                    awaitPromise: true, returnByValue: true
                });
                assert.equal(result.value?.failure, undefined);
                return result.value?.value;
            };
            const viewport = async (width, height, deviceScaleFactor = 1, mobile = false) => {
                await call('Emulation.setTouchEmulationEnabled', { enabled: mobile });
                await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile });
            };
            const save = async (name, data) => {
                if (dir) await writeFile(join(dir, `${name}.png`), Buffer.from(data, 'base64'));
            };
            const screenshot = async name => {
                if (!dir) return;
                await evaluate(`Promise.all(document.getAnimations().filter(animation =>
                    Number.isFinite(animation.effect.getComputedTiming().endTime))
                    .map(animation => animation.finished.catch(() => {})))`);
                await save(name, (await call('Page.captureScreenshot', { format: 'png' })).data);
            };

            await call('Network.enable');
            await call('Network.setBlockedURLs', { urls: ['*://basemapserver.geoportal.gov.ph/*', '*/api/share'] });
            await viewport(1440, 900);
            await call('Page.navigate', { url: `http://127.0.0.1:${vite.httpServer.address().port}${base}/` });
            assert.equal(await evaluate(`(async () => {
                for (let i = 0; !document.body?.classList.contains('app-ready') && i < 400; i++) {
                    await new Promise(resolve => setTimeout(resolve, 25));
                }
                window.fixture = await import('${base}/tests/output-map-elements.browser.js');
                return fixture.desktopStart();
            })()`), true);
            for (const [name, data] of Object.entries(await evaluate('fixture.representativeScaleBars()'))) {
                await save(`scale-${name}`, data);
            }
            await screenshot('export-desktop');
            await evaluate('document.querySelector("#exportMapElements [name=includeScaleBar]").focus()');
            for (const checked of [false, true]) {
                for (const type of ['rawKeyDown', 'keyUp']) {
                    await call('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
                }
                assert.equal(await evaluate(`fixture.keyboardScale(${checked})`), true);
            }
            assert.equal(await evaluate('fixture.expandDesktop()'), true);
            await screenshot('expanded-desktop');
            assert.equal(await evaluate('fixture.desktop()'), true);
            await screenshot('share-desktop');
            await evaluate('fixture.close("share")');

            await viewport(390, 844, 3, true);
            await save('portrait-output', await evaluate('fixture.responsive("export", 3, true)'));
            await screenshot('export-mobile-portrait');
            await evaluate('fixture.close("export")');
            await viewport(844, 390, 2, true);
            await save('landscape-output', await evaluate('fixture.responsive("share", 2, false)'));
            await screenshot('share-mobile-landscape');
            assert.equal(await evaluate('fixture.unavailableScale()'), true);
        });
    } finally {
        await vite.close();
    }
});
