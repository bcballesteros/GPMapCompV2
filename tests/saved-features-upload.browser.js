import { boundingExtent, containsExtent, getCenter } from 'ol/extent.js';
import ol from '../src/lib/ol.js';
import { createFeatureSaveDocument } from '../src/services/feature-save-service.js';
import { getMap } from '../src/state/store.js';
import { getFeatureSavingCollections, restoreFeatureSavingCollections } from '../src/tools/annotation-tool.js';

const byId = id => document.getElementById(id);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

async function waitFor(predicate, message) {
    const deadline = Date.now() + 10000;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${message}; ${byId('geojsonFeedback')?.textContent}`);
        await new Promise(resolve => setTimeout(resolve, 25));
    }
}

function selectFile(id, file) {
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = byId(id);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
}

const isOpen = id => byId(id).classList.contains('active');
const waitClosed = id => waitFor(() => !isOpen(id), `${id} to close`);
const savedFileReady = () => byId('geojsonFeedback').textContent.includes('file ready');
const upload = () => byId('addDataPrimaryAction').click();
const hasFeedback = text => byId('toastContainer').textContent.includes(text);

async function openGeoJSONUpload() {
    window.openAddGeospatialData();
    await waitFor(() => byId('uploadModal').classList.contains('visible'), 'Upload Dataset to open');
    const format = byId('dataTypeSelect');
    format.value = 'geojson';
    format.dispatchEvent(new Event('change'));
}

async function saveFromDialog(selectionId) {
    document.querySelector('[onclick="openFeatureSaveDialog()"]').click();
    await waitFor(() => byId('featureSaveModal').classList.contains('visible'), 'Save Features to open');
    assert(document.querySelectorAll('#featureSaveItems input').length === 3, 'Save dialog lists the three native items');
    if (selectionId) byId(`feature-save-${selectionId}`).click();
    else byId('featureSaveSelectAll').click();
    const createObjectURL = URL.createObjectURL;
    const click = HTMLAnchorElement.prototype.click;
    let blob;
    let file;
    URL.createObjectURL = value => {
        blob = value;
        return createObjectURL.call(URL, value);
    };
    HTMLAnchorElement.prototype.click = function () {
        file = new File([blob], this.download, { type: blob.type });
    };
    try {
        byId('featureSaveConfirmBtn').click();
    } finally {
        URL.createObjectURL = createObjectURL;
        HTMLAnchorElement.prototype.click = click;
    }
    assert(/^NAMRIA_GPMapComp_Features_\d{8}-\d{4}\.json$/.test(file?.name), 'Save Features generated its existing JSON download');
    await waitClosed('featureSaveModal');
    return file;
}

async function uploadSavedFile(file) {
    await openGeoJSONUpload();
    selectFile('geojsonInput', file);
    await waitFor(savedFileReady, 'native file ready to upload');
    upload();
    await waitClosed('uploadModal');
}

async function loadSavedFile(file) {
    const input = byId('featureSaveFileInput');
    let pickerOpened = false;
    input.addEventListener('click', event => {
        event.preventDefault();
        pickerOpened = true;
        if (file) selectFile(input.id, file);
        else input.dispatchEvent(new Event('cancel', { bubbles: true }));
    }, { once: true });
    byId('loadFeaturesBtn').click();
    assert(pickerOpened, 'Load Features opens the file picker');
    await waitFor(() => !byId('featureSaveFileInput').files.length, 'Load Features completed');
}

export async function verifySavedFeaturesUpload() {
    await waitFor(() => getMap() && document.body.classList.contains('app-ready'), 'app startup');
    const map = getMap();
    map.getLayers().getArray().slice().forEach(layer => map.removeLayer(layer));
    const point = (longitude, latitude) => ol.proj.fromLonLat([longitude, latitude]);
    map.getView().setCenter(point(121, 14));
    map.getView().setZoom(13);
    const view = map.getView();
    const navigateToStart = () => {
        view.cancelAnimations();
        view.setCenter([0, 0]);
        view.setZoom(6);
    };
    const viewAtStart = () => !view.getAnimating() && view.getZoom() === 6
        && view.getCenter().every(value => value === 0);
    const waitForFit = async (extent, label) => {
        const center = getCenter(extent);
        await waitFor(() => !view.getAnimating() && view.getZoom() > 6
            && view.getCenter().every((value, axis) => Math.abs(value - center[axis]) < 1)
            && containsExtent(view.calculateExtent(map.getSize()), extent), `${label} to fit ${extent}`);
    };

    const annotation = new ol.Feature({
        geometry: new ol.geom.Point(point(121, 14)),
        isAnnotation: true, text: 'Survey control point', fontSize: 24, fontColor: '#135790',
        annotationLabelHidden: true, annotationPointVisible: true
    });
    const drawing = new ol.Feature({
        geometry: new ol.geom.Point(point(121.012, 14)),
        drawingType: 'point'
    });
    const measurement = new ol.Feature({
        geometry: new ol.geom.LineString([point(121.024, 14), point(121.024, 14.006)]),
        measurementType: 'distance'
    });
    const original = { annotations: [annotation], drawings: [drawing], measurements: [measurement] };
    restoreFeatureSavingCollections(original);
    const file = await saveFromDialog();
    const saved = JSON.parse(await file.text());
    const pointFile = await saveFromDialog(saved.annotations[0].id);
    const mixedExtent = boundingExtent([point(121, 14), point(121.024, 14.006)]);
    const pointExtent = annotation.getGeometry().getExtent();
    const standardFeature = {
        type: 'Feature', geometry: { type: 'Point', coordinates: [121, 14] }, properties: { name: 'Standard' }
    };
    const categories = Object.keys(original);
    const snapshot = () => {
        const document = createFeatureSaveDocument();
        return JSON.stringify(categories.map(category => document[category]));
    };
    const removeNativeFeatures = () => {
        const native = new Set(Object.values(getFeatureSavingCollections()).flat());
        map.getLayers().forEach(layer => {
            layer.getSource()?.getFeatures?.().filter(feature => native.has(feature))
                .forEach(feature => layer.getSource().removeFeature(feature));
        });
    };
    const panelItems = () => document.querySelectorAll('.layer-item').length;
    const basePanelItems = panelItems();
    const empty = () => Object.values(getFeatureSavingCollections()).every(features => !features.length)
        && panelItems() === basePanelItems;

    categories.forEach(category => {
        assert(saved[category].length === 1, `Save Features wrote ${category}`);
        assert(saved[category][0].id === original[category][0].get('gpmapPersistenceId'), `Saved ${category} persistence ID`);
    });
    removeNativeFeatures();
    navigateToStart();
    assert(empty(), 'Workspace cleared before importing');

    await openGeoJSONUpload();
    selectFile('geojsonInput', file);
    await waitFor(savedFileReady, 'native file inspection');
    assert(empty(), 'File inspection leaves the map untouched');
    byId('uploadModal').querySelector('.modal-footer .btn-secondary').click();
    upload();
    await waitClosed('uploadModal');
    assert(empty() && viewAtStart() && !byId('geojsonInput').files.length, 'Cancel clears the file and leaves the map untouched');

    await openGeoJSONUpload();
    selectFile('geojsonInput', file);
    byId('geojsonSection').querySelector('.file-preview-clear').click();
    upload();
    assert(empty() && viewAtStart() && !byId('geojsonFeedback').textContent, 'Clear invalidates pending inspection');

    selectFile('geojsonInput', file);
    selectFile('geojsonInput', new File(['{'], 'malformed.json'));
    await waitFor(() => /not valid JSON/.test(byId('geojsonFeedback').textContent), 'malformed replacement feedback');
    upload();
    assert(empty() && viewAtStart(), 'Replacing a pending save with broken JSON leaves the workspace untouched');

    for (const [contents, feedback] of [
        [{ ...saved, schemaVersion: 999 }, /Unsupported feature-save schema version/],
        [{ ...saved, measurements: [{ ...saved.measurements[0], geometry: { type: 'Point', coordinates: [121, 14] } }] },
            /measurements\[0\].geometry must be a LineString/],
        [{ arbitrary: 'JSON' }, /Select a GeoJSON file/],
        [{ type: 'FeatureCollection', features: [standardFeature, {
            ...standardFeature, geometry: { type: 'Point', coordinates: [null, 14] }
        }] }, /invalid feature or geometry/]
    ]) {
        selectFile('geojsonInput', new File([JSON.stringify(contents)], 'invalid.geojson'));
        await waitFor(() => feedback.test(byId('geojsonFeedback').textContent), 'invalid dataset feedback');
        upload();
        assert(empty() && viewAtStart(), 'Invalid imports leave the workspace untouched');
    }
    selectFile('geojsonInput', file);
    byId('uploadModal').querySelector('.modal-close').click();
    await waitClosed('uploadModal');
    assert(empty() && viewAtStart() && !byId('geojsonInput').files.length, 'Closing invalidates pending inspection');

    // Use the unchanged download, then compare with the legacy loader from an empty workspace.
    await openGeoJSONUpload();
    selectFile('geojsonInput', file);
    await waitFor(savedFileReady, 'native file ready to upload');
    assert(getComputedStyle(byId('layerName').closest('.form-group')).display === 'none', 'Native features do not request a layer name');
    upload();
    await waitClosed('uploadModal');
    await waitForFit(mixedExtent, 'Upload Dataset');
    assert(hasFeedback('3 features loaded and ready to edit'), 'Upload reports the restored features');
    const uploaded = snapshot();
    const restored = getFeatureSavingCollections();
    for (const category of categories) {
        const [feature] = restored[category];
        assert(restored[category].length === 1 && feature.get('gpmapPersistenceId') === saved[category][0].id,
            `Upload restored the original ${category} ID`);
        const expected = original[category][0].getGeometry().getFlatCoordinates();
        const geometry = feature.getGeometry();
        assert(geometry.getType() === saved[category][0].geometry.type
            && geometry.getFlatCoordinates().length === expected.length
            && geometry.getFlatCoordinates().every((value, axis) => Math.abs(value - expected[axis]) < 1e-6),
            `Upload restored the original ${category} geometry and coordinates`);
    }
    for (const key of ['text', 'fontSize', 'fontColor', 'annotationLabelHidden', 'annotationPointVisible']) {
        assert(restored.annotations[0].get(key) === annotation.get(key), `Upload restored annotation ${key}`);
    }
    assert(panelItems() === basePanelItems, 'Native features do not create managed layer rows');
    const inspect = () => {
        const selectAt = coordinate => {
            map.renderSync();
            const pixel = map.getPixelFromCoordinate(coordinate);
            map.dispatchEvent({ type: 'click', coordinate, pixel });
            map.dispatchEvent({ type: 'singleclick', coordinate, pixel });
        };
        selectAt(point(121, 14));
        assert(!byId('editAnnotationBtn').disabled, 'Restored annotation can be selected and edited');
        selectAt(point(121.012, 14));
        assert(!byId('deleteSelectedDrawingBtn').disabled, 'Restored drawing can be inspected');
        selectAt(point(121.024, 14.003));
        assert(!byId('deleteSelectedMeasurementBtn').disabled, 'Restored measurement can be inspected');
        const distance = document.querySelector('[data-measure-distance-value="m"]').textContent;
        assert(distance !== '--', 'Restored measurement reports a distance');
        return distance;
    };
    const uploadedDistance = inspect();
    navigateToStart();
    await uploadSavedFile(new File([file], 'saved-features.geojson'));
    assert(snapshot() === uploaded && viewAtStart(), 'Repeated Upload preserves identities and the map view');
    assert(byId('toastContainer').textContent.includes('Features Already Loaded'), 'Upload reuses the duplicate feedback');

    const measurementSource = map.getLayers().getArray()
        .map(layer => layer.getSource()).find(source => source.hasFeature?.(restored.measurements[0]));
    measurementSource.removeFeature(restored.measurements[0]);
    await uploadSavedFile(file);
    await waitForFit(restored.measurements[0].getGeometry().getExtent(), 'Partial merge');
    assert(snapshot() === uploaded && getFeatureSavingCollections().annotations[0] === restored.annotations[0],
        'Merging adds the missing item and preserves the existing instances');
    assert(byId('toastContainer').textContent.includes('2 duplicates skipped'), 'Upload reuses mixed merge feedback');

    removeNativeFeatures();
    navigateToStart();
    await loadSavedFile(file);
    await waitForFit(mixedExtent, 'Load Features');
    assert(hasFeedback('3 features loaded and ready to edit'), 'Load Features reports the restored features');
    assert(snapshot() === uploaded, 'Legacy and Upload restores match in geometry, coordinates, IDs and properties');
    assert(inspect() === uploadedDistance, 'Legacy and Upload restores give the same measurement result');

    navigateToStart();
    await loadSavedFile(file);
    assert(snapshot() === uploaded && viewAtStart(), 'Repeated Load Features preserves identities and the map view');
    assert(hasFeedback('Features Already Loaded'), 'Load Features reports the duplicate import');

    removeNativeFeatures();
    const emptyFile = new File([JSON.stringify({ ...saved, annotations: [], drawings: [], measurements: [] })], 'empty.json');
    for (const [label, load] of [['Upload Dataset', uploadSavedFile], ['Load Features', loadSavedFile]]) {
        await load(emptyFile);
        assert(empty() && viewAtStart() && hasFeedback('No Features Found'), `${label} reports an empty file and keeps the view`);
        await load(pointFile);
        await waitForFit(pointExtent, `${label} single point`);
        const collections = getFeatureSavingCollections();
        assert(view.getZoom() <= 16 && collections.annotations[0]?.get('gpmapPersistenceId') === saved.annotations[0].id
            && !collections.drawings.length && !collections.measurements.length, `${label} restores one point and caps zoom at 16`);
        removeNativeFeatures();
        navigateToStart();
    }

    await loadSavedFile(new File(['{'], 'malformed.json'));
    assert(empty() && viewAtStart() && hasFeedback('Load Failed'), 'Load Features rejects malformed JSON and keeps the view');
    await loadSavedFile();
    assert(empty() && viewAtStart(), 'Canceling Load Features keeps the view');

    await loadSavedFile(file);
    await waitForFit(mixedExtent, 'Load Features before the dataset checks');

    const geojson = JSON.stringify({ type: 'FeatureCollection', features: [standardFeature] });
    for (const [index, extension] of ['geojson', 'json'].entries()) {
        navigateToStart();
        await openGeoJSONUpload();
        selectFile('geojsonInput', new File([geojson], `standard-${extension}.${extension}`));
        await waitFor(() => !byId('geojsonFeedback').textContent, 'standard GeoJSON parsed');
        assert(byId('layerName').offsetWidth > 0, 'GeoJSON retains its layer name field');
        upload();
        await waitClosed('uploadModal');
        await waitForFit(pointExtent, `Standard .${extension} upload`);
        assert(view.getZoom() === view.getMaxZoom(), `Standard .${extension} keeps the existing point zoom`);
        assert(panelItems() === basePanelItems + index + 1, `Standard .${extension} file added a managed layer`);
        assert(map.getLayers().getArray().some(layer => layer.getSource()?.getFeatures?.()
            .some(feature => feature.get('name') === 'Standard')), 'Standard attributes reach the vector source');
    }
    assert(snapshot() === uploaded, 'Managed layer imports do not alter native features');

    const fit = view.fit;
    let fitAttempts = 0;
    view.fit = () => {
        fitAttempts++;
        throw new Error('Simulated Saved Features navigation failure');
    };
    try {
        for (const [label, load] of [['Upload Dataset', uploadSavedFile], ['Load Features', loadSavedFile]]) {
            removeNativeFeatures();
            navigateToStart();
            await load(file);
            assert(snapshot() === uploaded && viewAtStart(), `${label} preserves the restoration after a fit failure`);
            assert(hasFeedback('3 features loaded and ready to edit') && !hasFeedback('Simulated Saved Features navigation failure'),
                `${label} reports restoration success when navigation fails`);
        }
        assert(fitAttempts === 2, 'Both entry points attempted navigation');
    } finally {
        view.fit = fit;
    }

    await openGeoJSONUpload();
    selectFile('geojsonInput', file);
    await waitFor(savedFileReady, 'native file ready for layout verification');
    return true;
}

export async function waitForReviewReady() {
    await waitFor(() => !byId('toastContainer').children.length, 'notifications to clear');
}

export async function verifyGeoJSONModalLayout(width, height) {
    await waitFor(() => innerWidth === width && innerHeight === height, 'responsive viewport to settle');
    await nextFrame();
    await nextFrame();
    const dialog = byId('uploadModal').querySelector('.modal');
    const body = dialog.querySelector('.modal-body');
    const viewport = dialog.getBoundingClientRect();
    const footer = byId('addDataPrimaryAction').getBoundingClientRect();
    const picker = byId('geojsonSection').querySelector('[role="button"]');
    picker.focus();
    assert(document.activeElement === picker, 'The file picker is keyboard focusable');
    let pickedByKeyboard = false;
    byId('geojsonInput').addEventListener('click', event => {
        event.preventDefault();
        pickedByKeyboard = true;
    }, { once: true });
    picker.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    assert(pickedByKeyboard, 'Enter opens the file picker');
    assert(viewport.left >= 0 && viewport.right <= innerWidth && body.scrollWidth <= body.clientWidth + 1,
        'Upload Dataset fits the viewport without horizontal overflow');
    assert(footer.bottom <= innerHeight && footer.top >= 0, 'Upload remains reachable after resizing');
    const feedback = byId('geojsonFeedback');
    feedback.scrollIntoView({ block: 'nearest' });
    const feedbackBounds = feedback.getBoundingClientRect();
    const bodyBounds = body.getBoundingClientRect();
    assert(feedbackBounds.height > 0 && feedbackBounds.top >= bodyBounds.top && feedbackBounds.bottom <= bodyBounds.bottom + 1,
        'Saved Features status is reachable within the modal body');
    return true;
}
