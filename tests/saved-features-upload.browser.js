import { boundingExtent, containsExtent, getCenter } from 'ol/extent.js';
import ol from '../src/lib/ol.js';
import { createFeatureSaveDocument, getDefaultFeatureSaveBasename, getFeatureSaveFilename } from '../src/services/feature-save-service.js';
import { getMap } from '../src/state/store.js';
import { getFeatureSavingCollections, restoreFeatureSavingCollections } from '../src/tools/annotation-tool.js';

const byId = id => document.getElementById(id);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
let downloadedGeoJSON;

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

async function saveFromDialog(selectionId, basename) {
    document.querySelector('[onclick="openFeatureSaveDialog()"]').click();
    await waitFor(() => byId('featureSaveModal').classList.contains('visible'), 'Save Features to open');
    const checkboxes = Array.from(byId('featureSaveItems').querySelectorAll('input'));
    const nameInput = byId('featureSaveBasename');
    assert(checkboxes.length === 7 && checkboxes.every(input => !input.checked), 'Save dialog lists all seven native items unchecked');
    assert(/^NAMRIA_GPMapComp_Features_\d{8}-\d{4}$/.test(nameInput.value), 'The default basename retains its timestamp pattern');
    assert(byId('featureSaveExtension').textContent === '.geojson', 'The fixed extension appears separately');
    assert(byId('featureSaveFileInput').accept.includes('.geojson') && byId('featureSaveFileInput').accept.includes('.json'),
        'Load Features accepts new and legacy file extensions');
    if (selectionId) checkboxes.find(input => input.value === selectionId).click();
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
        if (basename) {
            for (const invalid of ['', '../escape', 'NUL']) {
                nameInput.value = invalid;
                byId('featureSaveConfirmBtn').click();
                assert(!file && isOpen('featureSaveModal') && nameInput.getAttribute('aria-invalid') === 'true'
                    && document.activeElement === nameInput && byId('featureSaveFilenameError').textContent,
                'An invalid name keeps the dialog open and focuses the error field');
                assert(checkboxes.filter(input => input.checked).length === 1 && byId('featureSaveSelectAll').indeterminate,
                    'Filename validation preserves the feature selection');
            }
            nameInput.value = 'Temporary name';
            nameInput.dispatchEvent(new Event('input', { bubbles: true }));
            byId('featureSaveClear').click();
            assert(nameInput.value === '' && document.activeElement === nameInput
                && !byId('featureSaveFilenameError').textContent && nameInput.getAttribute('aria-invalid') === 'false',
            'Clear empties the editable filename, clears stale validation, and restores input focus');
            assert(checkboxes.filter(input => input.checked).length === 1 && byId('featureSaveSelectAll').indeterminate,
                'Clearing the filename preserves selected features');
            byId('featureSaveConfirmBtn').click();
            assert(!file && isOpen('featureSaveModal') && nameInput.getAttribute('aria-invalid') === 'true'
                && byId('featureSaveFilenameError').textContent,
            'An empty filename still fails validation without submitting the form');
            nameInput.value = basename;
            nameInput.dispatchEvent(new Event('input', { bubbles: true }));
            assert(!byId('featureSaveFilenameError').textContent, 'Editing clears the filename error');
        }
        byId('featureSaveConfirmBtn').click();
    } finally {
        URL.createObjectURL = createObjectURL;
        HTMLAnchorElement.prototype.click = click;
    }
    assert(basename ? file?.name === 'Survey features.geojson' : /^NAMRIA_GPMapComp_Features_\d{8}-\d{4}\.geojson$/.test(file?.name),
        'Save Features downloads the default or custom name with one .geojson suffix');
    assert(file.type === 'application/geo+json', 'The download uses the GeoJSON media type');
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
    assert(getDefaultFeatureSaveBasename(new Date(2026, 11, 15, 9, 5)) === 'NAMRIA_GPMapComp_Features_20261215-0905',
        'The timestamp uses the existing local date and time format');
    assert(getFeatureSaveFilename('Baguió.v2') === 'Baguió.v2.geojson'
        && getFeatureSaveFilename('survey.geojson.json.GEOJSON') === 'survey.geojson', 'Filename accepts Unicode and collapses repeated extensions');
    for (const name of ['   ', '.geojson', 'x\\y', 'a:b', 'query?', 'line\u0001break', 'LPT1.txt', 'trailing.', 'é'.repeat(124)]) {
        let invalid = false;
        try { getFeatureSaveFilename(name); } catch { invalid = true; }
        assert(invalid, `Filename validation rejected ${JSON.stringify(name)}`);
    }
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
    const polygon = (x, y) => new ol.geom.Polygon([[
        point(x, y), point(x, y + 0.002), point(x + 0.002, y + 0.002), point(x + 0.002, y), point(x, y)
    ]]);
    const original = {
        annotations: [annotation],
        drawings: [
            drawing,
            new ol.Feature({ geometry: new ol.geom.LineString([point(121.004, 14), point(121.004, 14.002)]), drawingType: 'line' }),
            new ol.Feature({ geometry: polygon(121.006, 14), drawingType: 'polygon' }),
            new ol.Feature({ geometry: new ol.geom.LineString([point(121.008, 14), point(121.009, 14.002), point(121.01, 14)]), drawingType: 'freehand' })
        ],
        measurements: [measurement, new ol.Feature({ geometry: polygon(121.016, 14), measurementType: 'area' })]
    };
    restoreFeatureSavingCollections(original);
    const file = await saveFromDialog();
    downloadedGeoJSON = await file.text();
    const saved = JSON.parse(downloadedGeoJSON);
    const [savedAnnotation] = saved.features;
    const pointFile = await saveFromDialog(savedAnnotation.id, ' Survey features.JSON.geoJSON ');
    const selected = JSON.parse(await pointFile.text());
    assert(selected.features.length === 1 && selected.features[0].id === savedAnnotation.id, 'Only the selected annotation was downloaded');
    const mixedExtent = boundingExtent([point(121, 14), point(121.024, 14.006)]);
    const pointExtent = annotation.getGeometry().getExtent();
    const standardFeature = {
        type: 'Feature', geometry: { type: 'Point', coordinates: [121, 14] }, properties: { name: 'Standard' }
    };
    const categories = Object.keys(original);
    const snapshot = () => JSON.stringify(createFeatureSaveDocument().features.sort((a, b) => a.id.localeCompare(b.id)));
    const savedInCategory = category => saved.features.filter(feature => feature.properties.category === category);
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

    assert(saved.type === 'FeatureCollection' && saved.gpmapcomp.schemaVersion === 1 && !Object.hasOwn(saved, 'crs'),
        'The collection uses the standard WGS 84 CRS and versioned metadata');
    assert(saved.features.map(record => record.properties.kind).join(',') === 'text,point,line,polygon,freehand,distance,area',
        'All seven application types are present');
    assert(new Set(saved.features.map(record => record.geometry.type)).size === 3, 'The collection mixes point, line and polygon geometry');
    assert(savedAnnotation.properties.text === 'Survey control point'
        && Math.abs(savedAnnotation.geometry.coordinates[0] - 121) < 1e-9
        && Math.abs(savedAnnotation.geometry.coordinates[1] - 14) < 1e-9, 'Annotation text and longitude/latitude are preserved');
    for (const feature of saved.features) {
        assert(feature.type === 'Feature' && !Object.hasOwn(feature.properties, 'geometry')
            && !Object.hasOwn(feature.gpmapcomp ?? {}, 'geometry'), 'Geometry appears only in the standard geometry member');
        if (feature.geometry.type !== 'Polygon') continue;
        const [ring] = feature.geometry.coordinates;
        const signedArea = ring.slice(1).reduce((sum, [x, y], i) => sum + ring[i][0] * y - x * ring[i][1], 0);
        assert(signedArea > 0 && JSON.stringify(ring[0]) === JSON.stringify(ring.at(-1)), 'Exterior rings are closed and counterclockwise');
    }
    removeNativeFeatures();
    navigateToStart();
    assert(empty(), 'Workspace cleared before importing');

    const world = view.getProjection().getExtent();
    const wrappedPoint = point(121, 14);
    wrappedPoint[0] += world[2] - world[0];
    const repeatedDrawing = new ol.Feature({ geometry: new ol.geom.Point(wrappedPoint), drawingType: 'point' });
    restoreFeatureSavingCollections({ drawings: [repeatedDrawing] });
    const [mainWorldFeature] = createFeatureSaveDocument().features;
    assert(Math.abs(mainWorldFeature.geometry.coordinates[0] - 121) < 1e-9
        && repeatedDrawing.getGeometry().getCoordinates()[0] === wrappedPoint[0],
    'The writer normalizes repeated world copies without moving the live feature');
    removeNativeFeatures();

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
        [{ ...saved, gpmapcomp: { schemaVersion: 999 } }, /Unsupported feature-save schema version/],
        [{ ...saved, gpmapcomp: null }, /metadata is malformed/],
        [{ ...saved, features: [saved.features[1], { ...savedAnnotation, gpmapcomp: null }] }, /missing annotation metadata/],
        [{ ...saved, features: [{ ...saved.features[5], geometry: { type: 'Point', coordinates: [121, 14] } }] },
            /features\[0\].geometry must be a LineString/],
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

    // Verify the unchanged download through Upload Dataset, then Load Features.
    await openGeoJSONUpload();
    selectFile('geojsonInput', file);
    await waitFor(savedFileReady, 'native file ready to upload');
    assert(getComputedStyle(byId('layerName').closest('.form-group')).display === 'none', 'Native features do not request a layer name');
    upload();
    await waitClosed('uploadModal');
    await waitForFit(mixedExtent, 'Upload Dataset');
    assert(hasFeedback('7 features loaded and ready to edit'), 'Upload reports the restored features');
    const uploaded = snapshot();
    const restored = getFeatureSavingCollections();
    for (const category of categories) {
        const records = savedInCategory(category);
        assert(restored[category].length === records.length, `Upload restored every ${category} record`);
        for (const [index, record] of records.entries()) {
            const feature = restored[category].find(item => item.get('gpmapPersistenceId') === record.id);
            assert(feature && feature.getGeometry().getType() === record.geometry.type, `Upload restored the ${record.properties.kind} ID and geometry type`);
            const property = { drawings: 'drawingType', measurements: 'measurementType' }[category];
            if (property) assert(feature.get(property) === record.properties.kind, `Upload restored the ${property}`);
            const coordinates = geometry => geometry.getCoordinates(true).flat(Infinity);
            const expected = coordinates(original[category][index].getGeometry());
            const actual = coordinates(feature.getGeometry());
            assert(actual.length === expected.length && actual.every((value, axis) => Math.abs(value - expected[axis]) < 1e-6),
                `Upload restored the original ${record.properties.kind} coordinates`);
        }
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
        selectAt(point(121.017, 14.001));
        const area = document.querySelector('[data-measure-area-value]').textContent;
        assert(area !== '--', 'Restored measurement reports an area');
        return JSON.stringify([distance, area]);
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
    assert(byId('toastContainer').textContent.includes('6 duplicates skipped'), 'Upload reuses mixed merge feedback');

    removeNativeFeatures();
    navigateToStart();
    await loadSavedFile(file);
    await waitForFit(mixedExtent, 'Load Features');
    assert(hasFeedback('7 features loaded and ready to edit'), 'Load Features reports the restored features');
    assert(snapshot() === uploaded, 'Load Features and Upload Dataset restore the same GeoJSON');
    assert(inspect() === uploadedDistance, 'Load Features and Upload Dataset restore the same measurement results');

    navigateToStart();
    await loadSavedFile(file);
    assert(snapshot() === uploaded && viewAtStart(), 'Repeated Load Features preserves identities and the map view');
    assert(hasFeedback('Features Already Loaded'), 'Load Features reports the duplicate import');

    removeNativeFeatures();
    const emptyFile = new File([JSON.stringify({ ...saved, features: [] })], 'empty.geojson');
    for (const [label, load] of [['Upload Dataset', uploadSavedFile], ['Load Features', loadSavedFile]]) {
        await load(emptyFile);
        assert(empty() && viewAtStart() && hasFeedback('No Features Found'), `${label} reports an empty file and keeps the view`);
        await load(pointFile);
        await waitForFit(pointExtent, `${label} single point`);
        const collections = getFeatureSavingCollections();
        assert(view.getZoom() <= 16 && collections.annotations[0]?.get('gpmapPersistenceId') === savedAnnotation.id
            && !collections.drawings.length && !collections.measurements.length, `${label} restores one point and caps zoom at 16`);
        removeNativeFeatures();
        navigateToStart();
    }

    await loadSavedFile(new File(['{'], 'malformed.json'));
    assert(empty() && viewAtStart() && hasFeedback('Load Failed'), 'Load Features rejects malformed JSON and keeps the view');
    const strippedGeoJSON = { type: 'FeatureCollection', features: selected.features };
    await loadSavedFile(new File([JSON.stringify(strippedGeoJSON)], 'metadata-stripped.geojson'));
    assert(empty() && viewAtStart() && hasFeedback('Select a file created with Map Composer Save Features'),
        'Load Features rejects GeoJSON without the collection metadata');
    const malformedStyle = { ...selected, features: [{ ...savedAnnotation, gpmapcomp: { ...savedAnnotation.gpmapcomp, pointVisible: 'yes' } }] };
    await loadSavedFile(new File([JSON.stringify(malformedStyle)], 'invalid-style.geojson'));
    assert(empty() && viewAtStart() && hasFeedback('features[0].properties is malformed'),
        'Load Features rejects marked GeoJSON with invalid annotation styling');
    await loadSavedFile();
    assert(empty() && viewAtStart(), 'Canceling Load Features keeps the view');

    const movedPoint = [121.03, 14.002];
    const updated = { ...selected, features: [{ ...savedAnnotation, geometry: { type: 'Point', coordinates: movedPoint } }] };
    await loadSavedFile(new File([JSON.stringify(updated)], 'moved-point.geojson'));
    const loadedPoint = getFeatureSavingCollections().annotations[0].getGeometry().getCoordinates();
    assert(loadedPoint.every((value, axis) => Math.abs(value - point(...movedPoint)[axis]) < 1e-6),
        'Restoration reads the standard GeoJSON geometry as the source of coordinates');
    removeNativeFeatures();
    navigateToStart();

    const legacy = new File([JSON.stringify({
        format: 'GPMapCompV2.FeatureSave', application: 'GPMapCompV2', schemaVersion: 1,
        savedAt: '2026-05-01T12:00:00Z', geometryProjection: 'EPSG:4326',
        annotations: [{
            id: 'legacy-text', type: 'text', geometry: { type: 'Point', coordinates: [121, 14] },
            properties: { text: 'Legacy annotation', fontSize: 12.5, fontColor: '#000000', labelVisible: true, pointVisible: false }
        }],
        drawings: [{ id: 'legacy-point', type: 'point', geometry: { type: 'Point', coordinates: [121, 14] } }],
        measurements: [{
            id: 'legacy-distance', type: 'distance',
            geometry: { type: 'LineString', coordinates: [[121, 14], [121, 14.002]] }
        }]
    })], 'legacy.json');
    for (const load of [uploadSavedFile, loadSavedFile]) {
        await load(legacy);
        const items = getFeatureSavingCollections();
        assert(items.annotations[0]?.get('text') === 'Legacy annotation' && items.annotations[0].get('fontSize') === 12.5
            && items.annotations[0].get('annotationPointVisible') === false
            && items.drawings[0]?.get('drawingType') === 'point' && items.measurements[0]?.get('measurementType') === 'distance',
        'Legacy JSON restores annotation properties, drawings, and measurements through both entry points');
        removeNativeFeatures();
        navigateToStart();
    }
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
    await openGeoJSONUpload();
    selectFile('geojsonInput', new File([JSON.stringify(strippedGeoJSON)], 'metadata-stripped.geojson'));
    await waitFor(() => !byId('geojsonFeedback').textContent, 'metadata-stripped GeoJSON parsed');
    upload();
    await waitClosed('uploadModal');
    assert(panelItems() === basePanelItems + 3 && snapshot() === uploaded,
        'Upload Dataset routes GeoJSON with the collection marker stripped to an ordinary vector layer');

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
            assert(hasFeedback('7 features loaded and ready to edit') && !hasFeedback('Simulated Saved Features navigation failure'),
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

export function getDownloadedGeoJSON() {
    return downloadedGeoJSON;
}

export async function openSaveLayoutReview() {
    window.closeModal('uploadModal');
    await waitClosed('uploadModal');
    document.querySelector('[onclick="openFeatureSaveDialog()"]').click();
    const modal = byId('featureSaveModal');
    await waitFor(() => modal.classList.contains('visible') && getComputedStyle(modal.querySelector('.modal')).opacity === '1',
        'Save Features to finish opening for layout review');
    byId('featureSaveSelectAll').click();
}

export async function verifySaveModalLayout(width, height) {
    await waitFor(() => innerWidth === width && innerHeight === height, 'responsive viewport to settle');
    await nextFrame();
    await nextFrame();
    const dialog = byId('featureSaveModal').querySelector('.modal');
    const body = dialog.querySelector('.modal-body');
    const footer = dialog.querySelector('.modal-footer').getBoundingClientRect();
    const input = byId('featureSaveBasename');
    input.scrollIntoView({ block: 'nearest' });
    input.focus();
    const bounds = input.getBoundingClientRect();
    const bodyBounds = body.getBoundingClientRect();
    const extension = byId('featureSaveExtension').getBoundingClientRect();
    assert(input.labels[0]?.textContent === 'File name' && document.activeElement === input, 'The filename input has an accessible label and takes focus');
    assert(bounds.width > 140 && bounds.top >= bodyBounds.top - 1 && bounds.bottom <= bodyBounds.bottom + 1
        && extension.left >= bounds.right && extension.right <= bodyBounds.right,
    'The filename and fixed extension are visible in the dialog body');
    assert(body.scrollWidth <= body.clientWidth + 1 && footer.bottom <= height && footer.top >= 0
        && footer.left >= 0 && footer.right <= width, 'The modal fits and the actions remain reachable');
    if (width <= 1024) {
        const font = getComputedStyle(input).fontSize;
        assert(font === '16px' && bounds.height >= 43.5, `Mobile uses a touch-sized filename input (${width}×${height}: ${font}, ${bounds.height}px)`);
    }
    const lastItem = byId('featureSaveItems').querySelector('.feature-save-group:last-child label:last-child');
    lastItem.scrollIntoView({ block: 'nearest' });
    const lastBounds = lastItem.getBoundingClientRect();
    assert(lastBounds.top >= bodyBounds.top - 1 && lastBounds.bottom <= bodyBounds.bottom + 1,
        'The last feature remains reachable inside the scrolling list');
    body.scrollTop = 0;
    input.blur();
    return true;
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
