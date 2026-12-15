import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { browserSession } from './helpers/browser-session.js';

const base = '/GPMapCompV2';

test('Map Settings applies nominal scales and stays synchronized across navigation and layouts', {
    skip: !process.env.TEST_MAP_SCALE_BROWSER, timeout: 120000
}, async () => {
    const vite = await createServer({ envFile: false, server: { host: '127.0.0.1', port: 0 } });
    const screenshotDir = process.env.MAP_SCALE_SCREENSHOT_DIR;
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
    try {
        await vite.listen();
        await browserSession(async call => {
            const evaluate = async expression => (await call('Runtime.evaluate', {
                expression, awaitPromise: true, returnByValue: true
            })).result.value;
            const waitFor = predicate => evaluate(`(async () => {
                for (let i = 0; i < 300; i++) {
                    if (${predicate}) return;
                    await new Promise(resolve => setTimeout(resolve, 20));
                }
                throw new Error('Timed out: ' + ${JSON.stringify(predicate)});
            })()`);
            const viewport = async (width, height, deviceScaleFactor, mobile) => {
                await call('Emulation.setTouchEmulationEnabled', { enabled: mobile });
                await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile });
                await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            };
            const screenshot = async name => {
                if (!screenshotDir) return;
                const { data } = await call('Page.captureScreenshot', { format: 'png' });
                await writeFile(join(screenshotDir, `${name}.png`), Buffer.from(data, 'base64'));
            };

            await call('Network.enable');
            await call('Network.setBlockedURLs', { urls: [
                '*://basemapserver.geoportal.gov.ph/*', '*://tile.openstreetmap.org/*',
                '*://*.tile.openstreetmap.org/*', '*/api/share'
            ] });
            await viewport(1440, 900, 1, false);
            await call('Page.navigate', { url: `http://127.0.0.1:${vite.httpServer.address().port}${base}/` });
            await waitFor("document.body?.classList.contains('app-ready')");
            await evaluate(`(async () => {
                window.ol = (await import('${base}/src/lib/ol.js')).default;
                window.map = (await import('${base}/src/state/store.js')).getMap();
                window.layerManager = await import('${base}/src/map/layer-manager.js');
                window.addLayerItem = (await import('${base}/src/ui/layers-panel.js')).addLayerItem;
                window.scale = (await import('${base}/src/map/nominal-scale.js')).getScaleDenominator;
                window.byId = id => document.getElementById(id);
                window.settingsHeader = document.querySelector('.map-settings-section .tool-section-header');
                window.selectScale = byId('mapScaleSelect');
                window.entry = byId('mapScaleDenominator');
                window.clearScale = byId('mapScaleClear');
                window.readout = () => byId('currentMapScale').textContent;
                window.feedback = () => byId('mapScaleStatus').textContent;
                window.pose = () => [map.getView().getCenter(), map.getView().getRotation()];
                window.choose = value => {
                    selectScale.value = value;
                    selectScale.dispatchEvent(new Event('change', { bubbles: true }));
                };
                window.agreement = () => {
                    map.renderSync();
                    const graphic = document.querySelector('.ol-scale-text').textContent;
                    const split = value => value.replace(/[^0-9:]/g, '').split(':').map(Number);
                    if (!split(graphic).every((number, i) => Math.abs(number - split(readout())[i]) <= 1)) {
                        throw new Error('ScaleLine shows ' + graphic + ' while Map Settings shows ' + readout());
                    }
                    return true;
                };
                window.custom = value => {
                    entry.value = value;
                    entry.dispatchEvent(new Event('input', { bubbles: true }));
                    byId('customMapScale').requestSubmit();
                };
                settingsHeader.click();
            })()`);
            await waitFor("byId('smartHelpPrimary').textContent === 'Map Settings'");
            assert.deepEqual(await evaluate('[...selectScale.options].map(option => option.textContent)'), [
                'Choose a scale', '1:5,000', '1:10,000', '1:25,000', '1:50,000', '1:100,000',
                '1:250,000', '1:500,000', '1:1,000,000', 'Custom Scale'
            ]);
            assert.equal(await evaluate('selectScale.value'), '');
            assert.equal(await evaluate('entry.placeholder'), '25000');
            assert.equal(await evaluate('agreement()'), true);

            await evaluate("choose('custom'); entry.focus(); entry.value = 'invalid'; entry.dispatchEvent(new Event('input', { bubbles: true })); byId('customMapScale').requestSubmit()");
            assert.equal(await evaluate("entry.getAttribute('aria-invalid')"), 'true');
            const scaleBeforeClear = await evaluate('readout()');
            const poseBeforeClear = await evaluate('pose()');
            assert.equal(await evaluate("getComputedStyle(clearScale).display !== 'none'"), true);
            await evaluate('clearScale.click()');
            assert.equal(await evaluate('entry.value'), '');
            assert.equal(await evaluate("entry.hasAttribute('aria-invalid')"), false);
            assert.equal(await evaluate('feedback()'), '');
            assert.equal(await evaluate('document.activeElement === entry'), true);
            assert.equal(await evaluate("getComputedStyle(clearScale).display === 'none'"), true);
            assert.equal(await evaluate('readout()'), scaleBeforeClear);
            assert.deepEqual(await evaluate('pose()'), poseBeforeClear);

            await evaluate("choose('custom'); custom('7500')");
            assert.equal(await evaluate('entry.value'), '7500');
            await evaluate("entry.focus(); entry.setSelectionRange(entry.value.length, entry.value.length); entry.value += '0'; entry.dispatchEvent(new Event('input', { bubbles: true })); byId('customMapScale').requestSubmit()");
            assert.equal(await evaluate('entry.value'), '75000');
            assert.equal(await evaluate('readout()'), '1:75,000');
            await evaluate("custom('75,000')");
            assert.equal(await evaluate('entry.value'), '75,000');
            assert.equal(await evaluate('readout()'), '1:75,000');
            await evaluate("entry.value = '75000'; entry.dispatchEvent(new Event('input', { bubbles: true })); entry.setRangeText('5', 0, entry.value.length, 'end'); entry.dispatchEvent(new Event('input', { bubbles: true })); byId('customMapScale').requestSubmit()");
            assert.equal(await evaluate('entry.value'), '5');
            await evaluate("entry.setRangeText('', 0, entry.value.length, 'end'); entry.dispatchEvent(new Event('input', { bubbles: true })); byId('customMapScale').requestSubmit()");
            assert.equal(await evaluate("entry.getAttribute('aria-invalid')"), 'true');
            await evaluate("entry.value = '75000'; entry.dispatchEvent(new Event('input', { bubbles: true })); byId('customMapScale').requestSubmit()");
            assert.equal(await evaluate('entry.value'), '75000');
            assert.equal(await evaluate('readout()'), '1:75,000');
            assert.deepEqual(await evaluate(`(() => {
                const style = selector => getComputedStyle(document.querySelector(selector));
                const field = style('#mapScaleDenominator'), select = style('#mapScaleSelect');
                const placeholder = getComputedStyle(byId('mapScaleDenominator'), '::placeholder');
                const button = style('#customMapScale button[type="submit"]'), label = style('#customMapScale label');
                const helper = style('#mapScaleHint'), status = style('#mapScaleStatus');
                const readout = style('.map-scale-current');
                return { field: field.fontSize, select: select.fontSize, button: button.fontSize,
                    placeholder: placeholder.fontSize, placeholderWeight: placeholder.fontWeight,
                    placeholderLineHeight: placeholder.lineHeight,
                    fieldWeight: field.fontWeight, selectWeight: select.fontWeight, buttonWeight: button.fontWeight,
                    fieldLineHeight: field.lineHeight, selectLineHeight: select.lineHeight, buttonLineHeight: button.lineHeight,
                    label: label.fontSize, helper: helper.fontSize, status: status.fontSize,
                    readout: readout.fontSize };
            })()`), { field: '12px', select: '12px', button: '12px',
                placeholder: '12px', placeholderWeight: '600', placeholderLineHeight: 'normal',
                fieldWeight: '600', selectWeight: '600', buttonWeight: '600',
                fieldLineHeight: '18px', selectLineHeight: '18px', buttonLineHeight: '18px',
                label: '12px', helper: '11px', status: '11px', readout: '12px' });

            await evaluate('map.getView().setRotation(0.35)');
            const pose = await evaluate('pose()');
            for (const denominator of [5000, 10000, 25000, 50000, 100000, 250000, 500000, 1000000]) {
                await evaluate(`choose('${denominator}')`);
                const actual = await evaluate('scale(map.getView().getState())');
                assert.ok(Math.abs(actual / denominator - 1) <= 0.000001);
                assert.equal(await evaluate('agreement()'), true);
                assert.deepEqual(await evaluate('pose()'), pose);
            }
            assert.notEqual(await evaluate('map.getView().getZoom() % 1'), 0);

            await evaluate("choose('custom'); custom('1,00')");
            assert.equal(await evaluate("entry.getAttribute('aria-invalid')"), 'true');
            assert.match(await evaluate('feedback()'), /positive scale denominator/);
            await waitFor("byId('smartHelpPrimary').textContent === 'Set Map Scale'");
            assert.match(await evaluate("byId('smartHelpSecondary').textContent"), /nominal scale/);
            const beforeCustom = await evaluate('readout()');
            await evaluate("entry.value = '37500.75'; entry.dispatchEvent(new Event('input', { bubbles: true })); entry.focus()");
            assert.equal(await evaluate('readout()'), beforeCustom);
            assert.equal(await evaluate('document.activeElement === entry'), true);
            const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
            await call('Input.dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r' });
            await call('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' });
            assert.equal(await evaluate('entry.value'), '37500.75');
            assert.equal(await evaluate('readout()'), '1:37,501');
            assert.deepEqual(await evaluate('pose()'), pose);

            await evaluate("entry.value = '1234'; map.getView().setCenter(ol.proj.fromLonLat([120, 60]));");
            await waitFor("readout() !== '1:37,501'");
            assert.equal(await evaluate('entry.value'), '1234');
            assert.equal(await evaluate('agreement()'), true);
            const panned = await evaluate('readout()');
            await evaluate("byId('zoomOut').click()");
            await waitFor(`readout() !== ${JSON.stringify(panned)}`);
            assert.equal(await evaluate('agreement()'), true);
            await evaluate("byId('scaleBarToggle').click(); byId('zoomIn').click()");
            await waitFor(`!document.querySelector('.ol-scale-text') && readout() === ${JSON.stringify(panned)}`);
            await evaluate("byId('scaleBarToggle').click()");

            await evaluate("byId('resetView').click()");
            await waitFor(`map.getView().getAnimating() && readout() !== ${JSON.stringify(panned)}`);
            await waitFor('!map.getView().getAnimating() && map.getView().getZoom() === 6');
            assert.equal(await evaluate('agreement()'), true);
            const home = await evaluate('readout()');
            await evaluate("byId('locationSearchInput').value = '14.5995, 120.9842'; byId('locationSearchForm').requestSubmit()");
            await waitFor('!map.getView().getAnimating() && map.getView().getZoom() >= 14');
            assert.notEqual(await evaluate('readout()'), home);
            assert.equal(await evaluate('agreement()'), true);

            await evaluate(`(() => {
                const geom = new ol.geom.LineString([
                    ol.proj.fromLonLat([121.0, 14.5]), ol.proj.fromLonLat([121.11, 14.57]),
                    ol.proj.fromLonLat([121.17, 14.53]), ol.proj.fromLonLat([121.23, 14.61])
                ]);
                const features = [new ol.Feature(geom)];
                const record = layerManager.addVectorLayer('Scale fixture', '#2563eb',
                    new ol.format.GeoJSON().writeFeaturesObject(features), features);
                addLayerItem('Scale fixture', record.color, features.length);
                window.navView = map.getView();
                byId('resetView').click();
            })()`);
            await waitFor('!navView.getAnimating() && navView.getZoom() === 6');
            await waitFor("document.querySelector('.layer-item .layer-actions-trigger')");
            await evaluate(`document.querySelector('.layer-item .layer-actions-trigger').click();
                document.querySelector('[data-layer-floating-root] [data-action=zoom]').click()`);
            await waitFor('!navView.getAnimating() && navView.getZoom() > 6');
            assert.notEqual(await evaluate('readout()'), home);
            assert.equal(await evaluate('agreement()'), true);
            assert.equal(await evaluate(`(() => {
                const prior = readout();
                const select = byId('basemapSelect');
                select.value = 'osm';
                select.dispatchEvent(new Event('change', { bubbles: true }));
                return agreement() && readout() === prior;
            })()`), true);

            // A replacement view exercises latitude, projection, discrete zoom and extent constraints.
            await evaluate(`map.setView(new ol.View({ projection: 'EPSG:4326', center: [18, 62],
                resolution: 0.01, rotation: -0.4, minResolution: 0.0001, maxResolution: 0.01,
                resolutions: [0.01, 0.001, 0.0001], constrainResolution: true })); map.renderSync()`);
            const geographicPose = await evaluate('pose()');
            await evaluate("choose('50000')");
            assert.equal(await evaluate('map.getView().getResolution()'), 0.0001);
            assert.match(await evaluate('feedback()'), /outside.*Using 1:/);
            assert.deepEqual(await evaluate('pose()'), geographicPose);
            assert.equal(await evaluate('agreement()'), true);
            await evaluate("choose('custom'); custom('1')");
            assert.equal(await evaluate('map.getView().getResolution()'), 0.0001);
            assert.match(await evaluate('feedback()'), /outside.*Using 1:/);
            await evaluate("custom('100,000,000')");
            assert.equal(await evaluate('map.getView().getResolution()'), 0.01);
            assert.deepEqual(await evaluate('pose()'), geographicPose);
            assert.match(await evaluate('feedback()'), /outside.*Using 1:/);
            await evaluate(`map.setView(new ol.View({ center: [550, 0], resolution: 1,
                minResolution: 0.1, maxResolution: 50, extent: [-1000, -1000, 1000, 1000] }));
                map.renderSync(); custom('1000000')`);
            assert.match(await evaluate('feedback()'), /shift the map center/);
            assert.equal(await evaluate('map.getView().getResolution()'), 1);
            await evaluate('map.getView().setCenter([1500, 0])');
            const edgePose = await evaluate('pose()');
            await evaluate("custom('500')");
            assert.deepEqual(await evaluate('pose()'), edgePose);

            await evaluate(`map.setView(navView); choose('100000'); map.renderSync();
                byId('mapScaleSelect').scrollIntoView({ block: 'nearest' })`);
            await screenshot('desktop-scale-preset');
            const desktopScale = await evaluate('readout()');
            for (const [width, height, dpr] of [[768, 1024, 2], [390, 844, 3], [844, 390, 2]]) {
                await viewport(width, height, dpr, true);
                const trigger = "document.querySelector('[aria-controls=toolsSidebar].drawer-trigger')";
                await waitFor(`${trigger}.getBoundingClientRect().width > 0`);
                await evaluate(`if (${trigger}.getAttribute('aria-expanded') === 'false') ${trigger}.click();
                    if (settingsHeader.getAttribute('aria-expanded') === 'false') settingsHeader.click();
                    choose('custom'); entry.value = '100,000';`);
                await waitFor("document.querySelector('#toolsSidebar.is-drawer-open')");
                const fit = await evaluate(`(() => {
                    const drawer = document.querySelector('.right-sidebar-main');
                    const control = selectScale.closest('.map-scale-control');
                    const header = drawer.querySelector('.right-sidebar-header').getBoundingClientRect();
                    drawer.scrollTop += control.getBoundingClientRect().top - header.bottom - 12;
                    const bounds = selectScale.closest('.map-scale-control').getBoundingClientRect();
                    return { top: bounds.top, header: header.bottom, bottom: bounds.bottom, height: innerHeight };
                })()`);
                assert.ok(fit.top >= fit.header && fit.bottom <= fit.height, JSON.stringify(fit));
                assert.equal(await evaluate('devicePixelRatio'), dpr);
                assert.equal(await evaluate('readout()'), desktopScale);
                assert.equal(await evaluate('agreement()'), true);
                assert.equal(await evaluate(`(() => {
                    entry.value = '100,000';
                    entry.dispatchEvent(new Event('input', { bubbles: true }));
                    entry.focus();
                    const row = entry.closest('.map-scale-entry');
                    const bounds = row.getBoundingClientRect();
                    const button = byId('mapScaleClear');
                    const clearBounds = button.getBoundingClientRect();
                    return document.documentElement.scrollWidth <= innerWidth &&
                        bounds.left >= 0 && bounds.right <= innerWidth &&
                        entry.labels[0].textContent === 'Scale denominator' &&
                        row.querySelector('button[type=submit]').getBoundingClientRect().height >= 42 &&
                        getComputedStyle(entry).fontSize === '16px' &&
                        clearBounds.width >= 40 && clearBounds.height >= 40 &&
                        button.getAttribute('aria-label') === 'Clear scale denominator';
                })()`), true);
                if (width === 390) {
                    await screenshot('phone-portrait-custom');
                    await evaluate("custom('0'); entry.scrollIntoView({ block: 'center' })");
                    assert.match(await evaluate('feedback()'), /positive scale denominator/);
                    await screenshot('phone-portrait-validation');
                }
                if (width === 844) await screenshot('phone-landscape-custom');
            }
        });
    } finally {
        await vite.close();
    }
});
