const check = (condition, detail) => { if (!condition) throw new Error(detail); };
const byId = id => document.getElementById(id);
const records = () => testState.uploadedLayers ?? {};
const item = name => [...document.querySelectorAll('.layer-item')].find(card => card.dataset.layerName === name);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const diagnostic = () => ['geotiffFeedback', 'toastContainer', 'shareFeedback'].map(id => byId(id)?.textContent.trim()).join(' / ');

async function waitFor(predicate, label, timeout = 16000) {
    const start = performance.now();
    while (!predicate()) {
        if (performance.now() - start > timeout) throw new Error(`Timed out waiting for ${label}. ${diagnostic()} ${errors.join(' / ')}`);
        await delay(25);
    }
}

function chooseFile(id, bytes, name) {
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], name));
    const input = byId(id);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
}

const decode = bytes => Uint8Array.from(atob(bytes), char => char.charCodeAt(0));

async function selectRaster(bytes, name) {
    openAddGeospatialData('geotiff');
    await waitFor(() => byId('uploadModal').classList.contains('visible'), 'GeoTIFF modal');
    chooseFile('geotiffInput', bytes, name);
    const action = byId('addDataPrimaryAction');
    check(action.disabled && action.textContent.trim() === 'Upload' && action.querySelector('.fa-upload') &&
        action.getAttribute('aria-busy') === 'true', 'Upload waits for validation');
}

function checkUploadBox() {
    const selector = byId('dataTypeSelect');
    function measure(type, query) {
        selector.value = type;
        selector.dispatchEvent(new Event('change', { bubbles: true }));
        const box = document.querySelector(query);
        const css = (element, properties) => properties.map(property => getComputedStyle(element)[property]);
        return {
            box: css(box, ['paddingTop', 'paddingLeft', 'border', 'borderRadius', 'backgroundColor', 'textAlign', 'transition']),
            icon: css(box.querySelector('.upload-icon'), ['fontSize', 'marginBottom', 'display']),
            text: css(box.querySelector('.upload-text'), ['fontSize', 'fontWeight', 'color', 'display']),
            height: box.getBoundingClientRect().height
        };
    }
    const gpkg = measure('geopackage', '#gpkgSection .upload-area');
    const tiff = measure('geotiff', '#geotiffPicker');
    check(JSON.stringify(tiff) === JSON.stringify(gpkg), `GeoTIFF and GeoPackage upload boxes match. ${JSON.stringify({ gpkg, tiff })}`);
    check(byId('geotiffLabel').textContent === 'Select GeoTIFF File' && byId('geotiffLabel').control === byId('geotiffInput'), 'GeoTIFF file label');
}

async function close(id) {
    closeModal(id);
    await waitFor(() => !byId(id).classList.contains('active'), `${id} dismissal`);
}

async function addRaster(bytes, filename, name) {
    const start = performance.now();
    const before = Object.keys(records()).length;
    await selectRaster(bytes, filename);
    await waitFor(() => !byId('addDataPrimaryAction').disabled, `${name} admission`);
    check(Object.keys(records()).length === before, 'Metadata selection registered a layer before confirmation');
    check(byId('geotiffFileName').textContent === filename && byId('geotiffFileSize').textContent, 'Filename and size');
    const footer = byId('addDataPrimaryAction').getBoundingClientRect();
    check(footer.bottom <= byId('uploadModal').querySelector('.modal').getBoundingClientRect().bottom + 1, 'Desktop Upload footer is visible');
    byId('addDataPrimaryAction').click();
    await waitFor(() => records()[name] && !byId('uploadModal').classList.contains('active'), `${name} registration`);
    await waitFor(() => !testState.map.getView().getAnimating(), 'automatic zoom');
    check(records()[name].isRaster && item(name).dataset.sourceType === 'GeoTIFF', 'Managed GeoTIFF card');
    return Math.round(performance.now() - start);
}

async function removeRaster(name) {
    const promise = removeLayer({ stopPropagation() {} }, item(name));
    await waitFor(() => document.querySelector('#confirmationModal.visible .btn-danger'), 'remove confirmation');
    document.querySelector('#confirmationModal .btn-danger').click();
    await promise;
    await waitFor(() => !records()[name] && !byId('confirmationModal').classList.contains('active'), 'layer removal');
}

function fromLonLat(lon, lat) {
    const r = 6378137;
    return [r * lon * Math.PI / 180, r * Math.log(Math.tan(Math.PI * (lat + 90) / 360))];
}

function closePixel(actual, expected, tolerance, detail) {
    check(expected.every((value, i) => Math.abs(value - actual[i]) <= tolerance),
        `${detail}. Expected ${expected}, received ${actual}`);
}

function compareComposition(canvas, expected, tolerance = 3, transparent = [36, 87, 192, 255]) {
    const map = testState.map;
    const [width, height] = map.getSize();
    const scale = 2560 / Math.max(width, height);
    const outputWidth = Math.round(width * scale);
    const outputHeight = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    const pixel = lon => {
        const [x, y] = map.getPixelFromCoordinate(fromLonLat(lon, 14.5));
        return [...ctx.getImageData(Math.round(x * outputWidth / width), Math.round(y * outputHeight / height), 1, 1).data];
    };
    closePixel(pixel(120.35), expected, tolerance, 'opaque or blended raster pixel');
    closePixel(pixel(120.65), transparent, tolerance, 'transparent raster pixel with vector beneath');
    const legendWidth = Math.max(340, Math.min(440, Math.round(outputWidth * 0.16)));
    check(canvas.width === outputWidth + legendWidth && canvas.height === outputHeight + Math.max(24, Math.round(outputHeight * 0.025)),
        'output dimensions include the unchanged map, vector legend and footer');
}

function corruptCogsTileData(data) {
    const bytes = data.slice();
    const tags = new DataView(bytes.buffer);
    let ifd = tags.getUint32(4, true);
    while (ifd) {
        const count = tags.getUint16(ifd, true);
        for (let i = 0; i < count; i++) {
            const entry = ifd + 2 + i * 12;
            if (tags.getUint16(entry, true) !== 324) continue;
            const blocks = tags.getUint32(entry + 4, true);
            const index = blocks === 1 ? entry + 8 : tags.getUint32(entry + 8, true);
            for (let block = 0; block < blocks; block++) bytes[tags.getUint32(index + block * 4, true)] = 0;
        }
        ifd = tags.getUint32(ifd + 2 + count * 12, true);
    }
    return bytes;
}

async function outputCanvas(blob, format) {
    if (format === 'pdf') {
        const pdf = new Uint8Array(await blob.arrayBuffer());
        const text = new TextDecoder('latin1').decode(pdf);
        check(text.startsWith('%PDF-1.4') && text.includes('/Subtype /Image') && text.includes('/Count 1'), 'PDF page and image object');
        const start = text.indexOf('stream\n', text.indexOf('/Subtype /Image')) + 7;
        const bytes = Number(/\/Length (\d+)/.exec(text.slice(text.indexOf('/Subtype /Image'), start))[1]);
        blob = new Blob([pdf.subarray(start, start + bytes)], { type: 'image/jpeg' });
    }
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    return canvas;
}

async function runGeoTiffBrowser(fixtures) {
    await waitFor(() => testState.map && document.body.classList.contains('app-ready'), 'app startup');
    const map = testState.map;
    check(!performance.getEntriesByType('resource').some(entry => /geotiff-service|geotiff\.worker/.test(entry.name)), 'Raster engine is lazy');
    map.getLayers().getArray().slice().forEach(layer => map.removeLayer(layer));
    await selectRaster(new Uint8Array(32), 'invalid.tif');
    await waitFor(() => byId('geotiffFeedback').dataset.state === 'warning', 'bad TIFF feedback');
    check(Object.keys(records()).length === 0 && byId('addDataPrimaryAction').disabled &&
        /Unsupported GeoTIFF format/.test(byId('geotiffFeedback').textContent), 'Invalid TIFF never registers');
    checkUploadBox();
    const tiffHeader = new Uint8Array([73, 73, 42, 0, 32, 0, 0, 0]);
    chooseFile('geotiffInput', tiffHeader, 'truncated.tif');
    await waitFor(() => /damaged or incomplete/.test(byId('geotiffFeedback').textContent), 'corrupt TIFF feedback');
    check(byId('addDataPrimaryAction').disabled, 'Truncated TIFF cannot be added');
    const OriginalWorker = window.Worker;
    const brokenModule = URL.createObjectURL(new Blob(['throw new Error("Synthetic GeoTIFF worker startup failure");'], { type: 'text/javascript' }));
    try {
        window.Worker = class extends OriginalWorker {
            constructor(_url, options) { super(brokenModule, options); }
        };
        chooseFile('geotiffInput', decode(fixtures['rgba-cog']), 'reader-retry.tif');
        await waitFor(() => /reader could not start/.test(byId('geotiffFeedback').textContent), 'worker startup failure feedback');
        check(byId('addDataPrimaryAction').disabled && /Reload the app/.test(byId('geotiffFeedback').textContent), 'Worker failure has separate recovery');
    } finally {
        window.Worker = OriginalWorker;
        URL.revokeObjectURL(brokenModule);
    }
    const rgba = decode(fixtures['rgba-cog']);
    chooseFile('geotiffInput', rgba, 'cancelled.tiff');
    byId('geotiffClear').click();
    check(document.activeElement === byId('geotiffPicker') && byId('addDataPrimaryAction').disabled, 'Clear cancels and restores keyboard focus');
    chooseFile('geotiffInput', rgba, 'rapid-reopen.tif');
    closeModal('uploadModal');
    openAddGeospatialData('geotiff');
    check(byId('addDataPrimaryAction').disabled && !byId('addDataPrimaryAction').hasAttribute('aria-busy') &&
        !byId('geotiffFilePreview').classList.contains('active'), 'Reopening during the close transition drops the old reader');
    chooseFile('geotiffInput', rgba, 'cancelled-again.tif');
    await close('uploadModal');
    check(!item('Cancelled Again') && !byId('geotiffFilePreview').classList.contains('active'), 'Cancel clears selection');

    openAddGeospatialData();
    await waitFor(() => byId('uploadModal').classList.contains('visible'), 'vector picker');
    byId('dataTypeSelect').value = 'geojson';
    byId('dataTypeSelect').dispatchEvent(new Event('change'));
    byId('layerColor').value = '#2457c0';
    const polygon = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: {
        type: 'Polygon', coordinates: [[[119, 13], [122, 13], [122, 16], [119, 16], [119, 13]]]
    } }] };
    chooseFile('geojsonInput', JSON.stringify(polygon), 'vector.geojson');
    await waitFor(() => testState.currentLayerData?.vectorDataset, 'vector metadata');
    byId('addDataPrimaryAction').click();
    await waitFor(() => records().Vector && !byId('uploadModal').classList.contains('active'), 'vector import');

    const saved = {
        format: 'GPMapCompV2.FeatureSave', application: 'GPMapCompV2', schemaVersion: 1,
        savedAt: '2026-12-01T00:00:00.000Z', geometryProjection: 'EPSG:4326', drawings: [],
        annotations: [{ id: 'note', type: 'text', geometry: { type: 'Point', coordinates: [120.22, 14.58] },
            properties: { text: 'Survey note', fontSize: 18, fontColor: '#222222', labelVisible: true, pointVisible: true } }],
        measurements: [{ id: 'distance', type: 'distance',
            geometry: { type: 'LineString', coordinates: [[120.26, 14.48], [120.32, 14.48]] } }]
    };
    openAddGeospatialData();
    await waitFor(() => byId('uploadModal').classList.contains('visible'), 'saved features picker');
    chooseFile('geojsonInput', JSON.stringify(saved), 'survey.json');
    await waitFor(() => testState.currentLayerData?.featureSaveDocument, 'saved annotations and measurements');
    byId('addDataPrimaryAction').click();
    await waitFor(() => !byId('uploadModal').classList.contains('active'), 'saved features import');

    const timings = {};
    timings.rgba = await addRaster(rgba, 'rgba-cog.tif', 'Rgba Cog');
    const cog = records()['Rgba Cog'];
    const operational = map.getLayers().getArray().filter(layer => layer.getSource?.()?.getFeatures?.()
        .some(feature => feature.get('isAnnotation') || feature.get('measurementType')));
    check(operational.length === 2 && operational.every(layer => (layer.getZIndex() ?? 0) > cog.layer.getZIndex()), 'Pre-existing annotations and measurements stay above new rasters');
    closePixel(map.getView().getCenter(), fromLonLat(120.5, 14.5006), 200, 'automatic Web Mercator fit');
    check(cog.source.getTileGrid().getResolutions().length === 3, 'COG overview tile grid');
    const card = item('Rgba Cog');
    check(card.textContent.includes('EPSG:4326') && !card.querySelector('.polygon-sld-import, .vector-sld-import, .color-picker'), 'Raster controls and CRS');
    check(byId('attributeTableButton').hidden && byId('featureLabelsToggle').closest('label').hidden, 'Vector-only Layer Information is hidden');
    card.querySelector('.layer-actions-trigger').click();
    document.querySelector('[data-layer-floating-root] [data-action="rename"]').click();
    const rename = document.querySelector('.layer-rename-popover input');
    rename.value = 'Cloud image';
    rename.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await waitFor(() => records()['Cloud image'], 'rename');
    map.getView().setCenter(fromLonLat(119, 14));
    card.querySelector('.layer-actions-trigger').click();
    document.querySelector('[data-layer-floating-root] [data-action="zoom"]').click();
    await waitFor(() => !map.getView().getAnimating(), 'Zoom to Layer');
    closePixel(map.getView().getCenter(), fromLonLat(120.5, 14.5006), 200, 'zoomed to renamed raster');
    card.querySelector('.layer-toggle').click();
    check(!cog.layer.getVisible() && !cog.layer.hasRenderer(), 'Visibility and hidden WebGL cache release');
    card.querySelector('.layer-toggle').click();
    check(cog.layer.getVisible(), 'Renamed layer can be shown again');

    map.getView().setCenter(fromLonLat(120.5, 14.5));
    map.getView().setResolution(95000 / map.getSize()[0]);
    map.renderSync();
    openModal('exportModal');
    const preview = async () => {
        await waitFor(() => document.querySelector('#exportModal canvas[role="img"]'), `Export preview (${byId('mapPreviewPlaceholder').textContent})`);
        return document.querySelector('#exportModal canvas[role="img"]');
    };
    compareComposition(await preview(), [128, 66, 110, 255]);

    const slider = card.querySelector('.transparency-slider');
    slider.value = 50;
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    check(cog.layer.getOpacity() === 0.5, 'Raster opacity applies to the map');
    await renderMapPreview('opacity-test', 'export');
    compareComposition(await preview(), [82, 77, 151, 255]);

    const generated = [];
    const createUrl = URL.createObjectURL;
    URL.createObjectURL = blob => { generated.push(blob); return createUrl(blob); };
    const anchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (!this.download) anchorClick.call(this); };
    const formats = ['png', 'jpeg', 'pdf'];
    for (const format of formats) {
        document.querySelector(`input[name="exportFormat"][value="${format}"]`).checked = true;
        const count = generated.length;
        await downloadMap();
        check(generated.length === count + 1, `${format} download generated`);
        compareComposition(await outputCanvas(generated.at(-1), format), [82, 77, 151, 255], 8);
    }
    await close('exportModal');

    openModal('shareModal');
    await waitFor(() => document.querySelector('#shareModal canvas[role="img"]'), 'Share preview');
    compareComposition(document.querySelector('#shareModal canvas[role="img"]'), [82, 77, 151, 255]);
    const network = window.fetch;
    const shared = [];
    window.fetch = async (url, options) => {
        if (url === '/api/share') {
            shared.push(JSON.parse(options.body));
            return { ok: true, json: async () => ({ success: true }) };
        }
        return network(url, options);
    };
    for (const format of formats) {
        byId('recipientEmail').value = 'recipient@example.test';
        byId('shareFormat').value = format;
        check(await sendMap(), `mock ${format} Share accepted`);
        const payload = shared.at(-1);
        check(payload.format === format && payload.recipientEmails[0] === 'recipient@example.test', 'Share payload fields');
        compareComposition(await outputCanvas(new Blob([decode(payload.imageData)]), format), [82, 77, 151, 255], 8);
    }
    await close('shareModal');

    const vectorCard = item('Vector');
    const transfer = new DataTransfer();
    const body = card.parentElement;
    const box = vectorCard.getBoundingClientRect();
    card.querySelector('.layer-drag-handle').dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    body.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: box.left + 20, clientY: box.bottom - 2 }));
    await delay(50);
    body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: box.left + 20, clientY: box.bottom - 2 }));
    check(records().Vector.layer.getZIndex() > cog.layer.getZIndex() && body.firstElementChild === vectorCard, 'Raster drag updates panel and map stacking');
    await renderMapPreview('reordered', 'export');
    compareComposition(await preview(), [36, 87, 192, 255]);
    const ongoing = renderMapPreview('remove-mid-output', 'export');
    await removeRaster('Cloud image');
    await ongoing;
    compareComposition(await preview(), [36, 87, 192, 255]);

    timings.utm = await addRaster(decode(fixtures['gray-utm-lzw']), 'utm.tif', 'Utm');
    const utm = records().Utm;
    check(utm.source.getProjection().getCode() === 'EPSG:32651', 'WGS 84 UTM source registered');
    closePixel(map.getView().getCenter(), fromLonLat(120.69675735, 14.71436048), 500, 'UTM raster fit against GDAL control point');
    await renderMapPreview('utm-pixel-test', 'export');
    const utmPreview = await preview();
    const [viewWidth, viewHeight] = map.getSize();
    const scale = 2560 / Math.max(viewWidth, viewHeight);
    for (const [lon, expected] of [[120.55, [180, 180, 180, 255]], [120.86, [36, 87, 192, 255]]]) {
        const [x, y] = map.getPixelFromCoordinate(fromLonLat(lon, 14.714));
        closePixel([...utmPreview.getContext('2d').getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data],
            expected, 3, 'UTM reprojection and grayscale NoData');
    }
    await removeRaster('Utm');
    timings.rgb = await addRaster(decode(fixtures['rgb-mercator']), 'mercator.tiff', 'Mercator');
    check(records().Mercator.source.getProjection().getCode() === 'EPSG:3857', 'Web Mercator source registered');
    map.getView().setCenter(fromLonLat(120.5, 14.5));
    map.getView().setResolution(95000 / map.getSize()[0]);
    map.renderSync();
    await renderMapPreview('native-mercator-pixels', 'export');
    compareComposition(await preview(), [0, 200, 40, 255]);
    await removeRaster('Mercator');

    await addRaster(corruptCogsTileData(rgba), 'broken-cog.tif', 'Broken Cog');
    openModal('shareModal');
    await waitFor(() => /GeoTIFF/.test(byId('sharePreviewPlaceholder').textContent), 'raster render failure in Share preview');
    byId('recipientEmail').value = 'recipient@example.test';
    byId('shareFormat').value = 'png';
    check(!await sendMap() && shared.length === formats.length && /GeoTIFF/.test(byId('shareFeedback').textContent), 'Broken visible raster prevents a Share request');
    await close('shareModal');
    await removeRaster('Broken Cog');
    check(!errors.length, `Unexpected browser errors: ${errors.join(' / ')}`);
    return { timings, formats, shareRequests: shared.length };
}

async function inspectGeoTiffDrawer(bytes) {
    await waitFor(() => matchMedia('(max-width: 1024px), (max-height: 480px)').matches, 'drawer breakpoint');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const drawerTrigger = document.querySelector('.drawer-trigger[aria-controls="toolsSidebar"]');
    drawerTrigger.click();
    const header = document.querySelector('.advanced-layers-section .tool-section-header');
    if (header.getAttribute('aria-expanded') !== 'true') header.click();
    const shortcut = document.querySelector('.advanced-layers-section [onclick*="geotiff"]');
    await waitFor(() => byId('toolsSidebar').classList.contains('is-drawer-open') && shortcut.getClientRects().length, 'drawer tools');
    shortcut.focus();
    check(document.activeElement === shortcut, 'GeoTIFF shortcut receives keyboard focus');
    shortcut.click();
    await waitFor(() => byId('uploadModal').classList.contains('visible'), 'drawer GeoTIFF dialog');
    checkUploadBox();
    check(byId('geotiffFileLimit').textContent === '128 MiB', 'Emulated touch device limit');
    const dialog = byId('uploadModal').querySelector('.modal');
    const body = dialog.querySelector('.modal-body');
    const bounds = dialog.getBoundingClientRect();
    check(bounds.width <= innerWidth && bounds.height <= innerHeight && body.scrollWidth <= body.clientWidth + 1, 'Modal fits the drawer viewport');
    chooseFile('geotiffInput', decode(bytes), 'drawer.tif');
    await waitFor(() => !byId('addDataPrimaryAction').disabled, 'drawer file validation');
    check(byId('addDataPrimaryAction').getBoundingClientRect().bottom <= innerHeight, 'Upload is reachable');
    await close('uploadModal');
    await waitFor(() => document.activeElement === shortcut && byId('toolsSidebar').classList.contains('is-drawer-open'), 'focus return to the invoking drawer');
    byId('toolsSidebar').querySelector('.drawer-close').click();
    return [innerWidth, innerHeight];
}
