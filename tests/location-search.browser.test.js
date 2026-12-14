import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { browserSession } from './helpers/browser-session.js';

const base = '/GPMapCompV2';

test('location search accepts coordinates directly and keeps place search, cancellation, and navbar layouts', {
    skip: !process.env.TEST_LOCATION_SEARCH_BROWSER, timeout: 120000
}, async () => {
    const vite = await createServer({ server: { host: '127.0.0.1', port: 0 } });
    try {
        await vite.listen();
        const { port } = vite.httpServer.address();
        await browserSession(async call => {
            await call('Page.navigate', { url: `http://127.0.0.1:${port}${base}/` });
            const evaluate = async expression => (await call('Runtime.evaluate', {
                expression, awaitPromise: true, returnByValue: true
            })).result.value;
            const waitFor = predicate => evaluate(`(async () => {
                for (let i = 0; i < 400; i++) { if ((${predicate})()) return true; await new Promise(resolve => setTimeout(resolve, 25)); }
                throw new Error('Timed out: ' + ${JSON.stringify(predicate)} + ' state=' + JSON.stringify({query:window.__getSearchState?.(), input:document.querySelector('#locationSearchInput')?.value, form:document.querySelector('#locationSearchForm')?.className, disabled:document.querySelector('.location-search-submit')?.disabled, toast:document.querySelector('#toastContainer')?.textContent, map:Boolean(window.__map)}));
            })()`);
            await waitFor("() => document.body.classList.contains('app-ready')");
            const setup = `(async () => {
                window.__store = await import('${base}/src/state/store.js');
                window.__map = window.__store.getMap();
                window.__ol = (await import('${base}/src/lib/ol.js')).default;
                window.__locationSearchModule = await import('${base}/src/ui/location-search.js');
                window.__getSearchState = window.__locationSearchModule.getSearchState;
                if (!window.__store.getMap()) window.__store.setMap(window.__map);
                const originalForm = document.querySelector('#locationSearchForm');
                const form = originalForm.cloneNode(true); originalForm.replaceWith(form);
                window.__locationSearchModule.initializeLocationSearch();
                window.__geocoderCalls = [];
                window.fetch = (url, options = {}) => {
                    if (!String(url).startsWith('https://nominatim.openstreetmap.org/search')) return Promise.reject(new Error('Unexpected network request'));
                    const query = new URL(url).searchParams.get('q'); window.__geocoderCalls.push(query);
                    if (query === 'Slow place') return new Promise(resolve => setTimeout(() => resolve(new Response(JSON.stringify([{lat: '10', lon: '110', display_name: 'Slow result'}]))), 120));
                    return Promise.resolve(new Response(JSON.stringify([{lat: '14.6', lon: '121', display_name: query + ' result'}])));
                };
                window.__submitSearch = value => { const input = document.querySelector('#locationSearchInput'); input.value = value; input.dispatchEvent(new Event('input', {bubbles:true})); return document.querySelector('#locationSearchForm').dispatchEvent(new Event('submit', {bubbles:true, cancelable:true})); };
                window.__searchMarker = () => __map.getLayers().getArray().find(layer => layer.getZIndex() === 999)?.getSource().getFeatures()[0] || null;
            })()`;
            await evaluate(setup);
            const placeholder = await evaluate("document.querySelector('#locationSearchInput').placeholder");
            assert.equal(placeholder, 'Search place or lat, lon');
            const tooltip = await evaluate("(() => {const input=document.querySelector('#locationSearchInput'), tip=document.getElementById(input.getAttribute('aria-describedby')); input.focus(); return {text:tip.textContent, visible:getComputedStyle(tip).visibility, name:input.getAttribute('aria-label')};})()");
            assert.match(tooltip.text, /14\.5995, 120\.9842/);
            assert.match(tooltip.text, /Latitude, Longitude \(WGS 84 decimal degrees\)/);
            assert.equal(tooltip.visible, 'visible');
            assert.equal(tooltip.name, 'Search place or coordinates');

            const prevented = await evaluate("__submitSearch('14.5995, 120.9842')");
            assert.equal(prevented, false, 'location search submit listener is attached and prevents native submission');
            await waitFor("() => __getSearchState()?.query === '14.5995, 120.9842'");
            const coordinateResult = await evaluate("({state:__getSearchState(), marker:__searchMarker()?.getGeometry().getCoordinates(), projection:__map.getView().getProjection().getCode()})");
            const expected = await evaluate("window.__ol.proj.fromLonLat([120.9842,14.5995])");
            assert.ok(coordinateResult.marker && Math.abs(coordinateResult.marker[0] - expected[0]) < 0.01, JSON.stringify(coordinateResult));
            assert.deepEqual(await evaluate('window.__geocoderCalls'), []);
            for (const [query, phrase, message] of [['91, 120', 'Latitude must be between', /Latitude must be between/], ['14, 181', 'Longitude must be between', /Longitude must be between/], ['86, 120', "projection's supported extent", /projection.*extent/]]) {
                await evaluate(`__submitSearch(${JSON.stringify(query)})`);
                await waitFor(`() => Array.from(document.querySelectorAll('.toast.error')).at(-1)?.textContent.includes(${JSON.stringify(phrase)})`);
                const text = await evaluate("Array.from(document.querySelectorAll('.toast.error')).at(-1).textContent");
                assert.match(text, message);
            }
            await evaluate("__submitSearch('Manila, Philippines')");
            await waitFor("() => window.__searchMarker()?.get('name') === 'Manila, Philippines result'");
            assert.deepEqual(await evaluate('window.__geocoderCalls'), ['Manila, Philippines']);

            await evaluate("__submitSearch('Slow place')");
            await evaluate("__submitSearch('14.5995, 120.9842')");
            await new Promise(resolve => setTimeout(resolve, 180));
            assert.equal(await evaluate("__searchMarker()?.get('name')"), '14.5995, 120.9842');

            await evaluate("__submitSearch('Slow place')");
            await evaluate("document.querySelector('#locationSearchClear').click()");
            await new Promise(resolve => setTimeout(resolve, 180));
            assert.equal(await evaluate('__searchMarker()'), null);
            assert.equal(await evaluate("document.querySelector('#locationSearchInput').value"), '');
            await evaluate("document.querySelector('#toastContainer').replaceChildren()");

            for (const [width, height, mobile] of [[1366, 768, false], [1024, 768, true], [390, 844, true], [844, 390, true]]) {
                await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
                const layout = await evaluate(`(() => { const input=document.querySelector('#locationSearchInput'),tip=document.querySelector('#locationSearchCoordinateTooltip'); return {width:innerWidth,page:document.documentElement.scrollWidth, input:input.getBoundingClientRect().width, placeholder:input.placeholder, tipWidth:tip.getBoundingClientRect().width}; })()`);
                assert.ok(layout.page <= width && layout.input > 0 && layout.placeholder === 'Search place or lat, lon' && layout.tipWidth > 0, JSON.stringify(layout));
                if (process.env.LOCATION_SEARCH_SCREENSHOT_DIR && [1366, 390].includes(width)) {
                    await mkdir(process.env.LOCATION_SEARCH_SCREENSHOT_DIR, { recursive: true });
                    const screenshot = await call('Page.captureScreenshot', { format: 'png' });
                    await writeFile(join(process.env.LOCATION_SEARCH_SCREENSHOT_DIR, `location-search-${width}x${height}.png`), Buffer.from(screenshot.data, 'base64'));
                }
            }
        });
    } finally {
        await vite.close();
    }
});
