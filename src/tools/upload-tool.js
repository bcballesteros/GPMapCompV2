import { DEFAULT_LAYER_COLOR, DEFAULT_LAYER_NAME, REMOTE_COG_ENABLED } from '../config/constants.js';
import ol from '../lib/ol.js';
import { addRasterLayer, addVectorLayer, addWmsLayer, canShowRasterLayer, fitLayerToView } from '../map/layer-manager.js';
import { getCurrentLayerData, getLayerRecord, getState, setCurrentLayerData, setCurrentLayerName } from '../state/store.js';
import { formatFileSize } from '../utils/format.js';
import { parseGeoJSONDataset, parseUploadFile, readGeoJSON } from '../services/shapefile-service.js';
import { formatGeoPackageFileLimit, GEOPACKAGE_BASELINE_BYTES, getGeoPackageFileLimit, validateGeoPackageFile } from '../services/geopackage-file-policy.js';
import { describeReaderError, GeoTiffError, workerRetry } from '../services/geotiff-errors.js';
import { getGeoTiffPolicy, rasterVisibilityLimitMessage, validateGeoTiffFile } from '../services/geotiff-policy.js';
import { FEATURE_SAVE_FORMAT, restoreFeatureSaveDocument, validateFeatureSaveDocument } from '../services/feature-save-service.js';
import { geojsonToOpenLayers } from '../utils/geo.js';
import { createGpLayerConfig } from '../services/gp-service.js';
import { createWmsLayerConfig } from '../services/wms-service.js';
import { addLayerItem, removeLayerItem, selectLayer } from '../ui/layers-panel.js';
import { showFeatureLoadResult } from '../ui/feature-saving.js';
import { closeModal } from '../ui/modal.js';
import { showToast } from '../ui/toast.js';
import { GEOPORTAL_WMS_URL, WMS_URL } from '../config/constants.js';

let availableWmsLayers = [];
let wmsFetchRequestId = 0;
let availableGpLayers = [];
let gpFetchRequestId = 0;
let gpLayerCache = null;
let gpLayerFetchPromise = null;
let gpSearchDebounceId = null;
let gpHighlightedLayerIndex = -1;
const GP_SEARCH_DEBOUNCE_MS = 180;
let uploadBusy = false;
let geojsonSelection = null;
let gpkgSession = null;
let gpkgRequestId = 0;
let gpkgDiscovering = false;
let rasterSelection = null;

const remoteCogType = 'remote-cog';
const isRasterType = type => type === 'geotiff' || type === remoteCogType;

function formatLayerNameFromFileName(fileName = '') {
    const baseName = fileName
        .replace(/\.(tiff?|gpkg|geojson|json|kml|kmz|csv|zip|shp)$/i, '')
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!baseName) {
        return '';
    }

    return baseName.replace(/\w\S*/g, (word) => {
        return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    });
}

function makeUniqueLayerName(baseName) {
    const normalizedName = baseName || DEFAULT_LAYER_NAME;

    if (!getLayerRecord(normalizedName)) {
        return normalizedName;
    }

    let index = 2;
    while (getLayerRecord(`${normalizedName} ${index}`)) {
        index += 1;
    }

    return `${normalizedName} ${index}`;
}

function applyDefaultLayerName(file) {
    const layerNameInput = document.getElementById('layerName');
    if (!layerNameInput || !file) {
        return;
    }

    const shouldAutofill = !layerNameInput.value.trim() || layerNameInput.dataset.autoLayerName === 'true';
    if (!shouldAutofill) {
        return;
    }

    const defaultName = makeUniqueLayerName(formatLayerNameFromFileName(file.name));
    layerNameInput.value = defaultName;
    layerNameInput.dataset.autoLayerName = 'true';
}

function setUploadBusyState(isBusy, label = 'Processing file...') {
    uploadBusy = isBusy;
    const progress = document.getElementById('uploadProgress');
    const progressFill = document.getElementById('progressFill');
    const progressLabel = progress?.querySelector('div');
    const submitButton = document.getElementById('addDataPrimaryAction');

    if (progress) {
        progress.style.display = isBusy ? 'block' : 'none';
    }

    if (progressLabel) {
        progressLabel.textContent = label;
    }

    if (progressFill) {
        progressFill.style.width = isBusy ? '100%' : '0%';
        progressFill.classList.toggle('is-indeterminate', isBusy);
    }

    if (submitButton) {
        submitButton.disabled = isBusy;
        submitButton.dataset.uploadBusy = String(isBusy);
        submitButton.setAttribute('aria-busy', isBusy ? 'true' : 'false');
    }
    document.querySelectorAll('#uploadPanel input, #uploadPanel select, #uploadPanel .file-preview-clear').forEach(control => { control.disabled = isBusy; });
}

function gpkgFeedback(message = '') {
    const element = document.getElementById('gpkgFeedback');
    if (element) element.textContent = message;
}

export function syncGeoTiffUploadAction() {
    const action = document.getElementById('addDataPrimaryAction');
    if (!action || document.getElementById('uploadPanel').hidden) return;
    const type = document.getElementById('dataTypeSelect').value;
    const raster = isRasterType(type);
    const remote = REMOTE_COG_ENABLED && type === remoteCogType;
    const label = remote ? 'Add Layer' : 'Upload';
    if (action.textContent.trim() !== label) {
        action.innerHTML = remote ? '<i class="fas fa-plus" aria-hidden="true"></i> Add Layer' : '<i class="fas fa-upload"></i> Upload';
    }
    const busy = raster ? Boolean(rasterSelection?.pending) : uploadBusy || gpkgDiscovering;
    action.disabled = busy || raster && !rasterSelection?.dataset;
    document.getElementById('remoteCogCheck').disabled = !remote || busy || !document.getElementById('remoteCogUrl').value.trim();
    if (busy) action.setAttribute('aria-busy', 'true');
    else action.removeAttribute('aria-busy');
}

function rasterFeedback(message = '', state = '') {
    const feedback = document.getElementById('geotiffFeedback');
    if (!feedback) return;
    feedback.textContent = message;
    feedback.dataset.state = state;
}

export function clearGeoTiffSelection({ keepUrl = false } = {}) {
    const input = document.getElementById('geotiffInput');
    if (!input) return;
    rasterSelection?.controller.abort();
    rasterSelection?.dataset?.release();
    rasterSelection = null;
    input.value = '';
    if (!keepUrl) document.getElementById('remoteCogUrl').value = '';
    document.getElementById('geotiffFilePreview').classList.remove('active');
    rasterFeedback();
    if (isRasterType(getCurrentLayerData()?.type)) setCurrentLayerData(null);
}

function handleGeoTiffSelect(event) {
    const file = event.target.files[0];
    clearGeoTiffSelection();
    if (!file) {
        syncGeoTiffUploadAction();
        return;
    }
    document.getElementById('geotiffFileName').textContent = file.name;
    document.getElementById('geotiffFileSize').textContent = formatFileSize(file.size, { binaryUnits: true });
    document.getElementById('geotiffFilePreview').classList.add('active');
    void inspectRasterSelection({ type: 'geotiff', file });
}

function checkRemoteCog() {
    if (!document.getElementById('uploadModal').classList.contains('visible') || document.getElementById('remoteCogCheck').disabled) return;
    const url = document.getElementById('remoteCogUrl').value.trim();
    clearGeoTiffSelection({ keepUrl: true });
    void inspectRasterSelection({ type: remoteCogType }, url);
}

async function inspectRasterSelection(selection, remoteUrl) {
    const { file } = selection;
    selection.controller = new AbortController();
    selection.pending = true;
    rasterSelection = selection;
    setCurrentLayerData(selection);
    rasterFeedback(file ? 'Inspecting GeoTIFF metadata…' : 'Checking byte ranges and COG metadata…');
    syncGeoTiffUploadAction();
    let dataset;
    try {
        const policy = getGeoTiffPolicy();
        if (file) validateGeoTiffFile(file, policy);
        const { inspectLocalGeoTiff, inspectRemoteCog } = await import('../services/geotiff-service.js').catch(cause => {
            if (selection.controller.signal.aborted) throw selection.controller.signal.reason;
            console.error('GeoTIFF reader failure', { code: 'module', phase: 'service import', cause: describeReaderError(cause) });
            throw new GeoTiffError('module', workerRetry);
        });
        const signal = selection.controller.signal;
        dataset = file ? await inspectLocalGeoTiff(file, signal, policy) : await inspectRemoteCog(remoteUrl, signal, policy);
        if (rasterSelection !== selection) return;
        const { width, height, crsLabel, overviewCount, preparedOverviewCount, encodedBytes } = dataset.metadata;
        const overviews = overviewCount ? ` · ${overviewCount} internal ${overviewCount === 1 ? 'overview' : 'overviews'}` : '';
        const size = file ? '' : ` · ${formatFileSize(encodedBytes, { binaryUnits: true })}`;
        const uploadMessage = preparedOverviewCount ? 'Upload prepares temporary tiles and keeps the original resolution.' : file ? 'Ready to upload.' : 'Ready to add.';
        rasterFeedback(`${width.toLocaleString()} × ${height.toLocaleString()} pixels · ${crsLabel}${overviews}${size}. ${uploadMessage}`, 'success');
        if (file) applyDefaultLayerName(file);
        else {
            const name = document.getElementById('layerName');
            if (name.dataset.autoLayerName === 'true') name.value = makeUniqueLayerName('Remote COG');
        }
        selection.dataset = dataset;
        dataset = null;
    } catch (error) {
        if (rasterSelection === selection) {
            selection.file = null;
            setCurrentLayerData(null);
            rasterFeedback(error.message, 'warning');
        }
    } finally {
        dataset?.release();
        if (rasterSelection === selection) {
            selection.pending = false;
            syncGeoTiffUploadAction();
        }
    }
}

async function submitGeoTiff(selection, requestedLayerName) {
    if (!selection.dataset || selection.pending) return;
    const { dataset } = selection;
    if (!canShowRasterLayer()) {
        rasterFeedback(rasterVisibilityLimitMessage(dataset.policy), 'warning');
        return;
    }
    selection.pending = true;
    rasterFeedback('Preparing the raster layer…');
    syncGeoTiffUploadAction();
    let layer;
    try {
        const { createRasterLayer } = await import('../services/geotiff-service.js');
        selection.controller.signal.throwIfAborted();
        layer = createRasterLayer(dataset);
        if (dataset.metadata.preparedOverviewCount) {
            const progress = percent => rasterFeedback(`Preparing full-resolution GeoTIFF tiles… ${percent}%`);
            progress(0);
            await dataset.prepare(selection.controller.signal, progress);
        }
        selection.controller.signal.throwIfAborted();
        if (rasterSelection !== selection || !document.getElementById('uploadModal').classList.contains('visible')) return;
        const layerName = makeUniqueLayerName(requestedLayerName);
        const record = addRasterLayer(layerName, layer, dataset);
        layer.getSource().on('tileloaderror', event => {
            const error = event.error || event.tile?.getError?.();
            if (!record.layer.getVisible() || error?.name === 'AbortError') return;
            const message = error instanceof GeoTiffError || event.error ? error.message
                : 'A raster tile could not be rendered. Reopen the file or try a smaller tiled GeoTIFF.';
            showToast('GeoTIFF Tile Failed', message, 'error');
        });
        try {
            selectLayer(addLayerItem(layerName));
            fitLayerToView(record);
        } catch (error) {
            removeLayerItem(layerName);
            throw error;
        }
        layer = null; // The managed layer owns its raster resources from here.
        clearGeoTiffSelection();
        const nameInput = document.getElementById('layerName');
        nameInput.value = '';
        nameInput.dataset.autoLayerName = 'true';
        closeModal('uploadModal');
        showToast('Layer Added', `"${layerName}" was added as a ${dataset.remote ? 'Remote COG' : 'GeoTIFF'} layer.`, 'success');
    } catch (error) {
        if (rasterSelection === selection) {
            selection.dataset.release();
            selection.dataset = null;
            selection.file = null;
            setCurrentLayerData(null);
            rasterFeedback(`${error.message} ${dataset.remote ? 'Check the URL again to retry.' : 'Choose the file again to retry.'}`, 'warning');
            showToast('GeoTIFF Import Failed', error.message, 'error');
        }
    } finally {
        layer?.dispose();
        if (rasterSelection === selection) {
            selection.pending = false;
            syncGeoTiffUploadAction();
        }
    }
}

export function clearGeoPackageSelection() {
    gpkgRequestId++;
    gpkgSession?.dispose();
    gpkgSession = null;
    gpkgDiscovering = false;
    const input = document.getElementById('gpkgInput');
    if (input) input.value = '';
    document.getElementById('gpkgFilePreview')?.classList.remove('active');
    document.getElementById('gpkgTables')?.replaceChildren();
    document.getElementById('gpkgSizeNotice').textContent = '';
    gpkgFeedback();
    if (getCurrentLayerData()?.type === 'geopackage') setCurrentLayerData(null);
    if (!uploadBusy) setUploadBusyState(false);
}

export async function handleGeoPackageSelect(event) {
    if (uploadBusy) return;
    const file = event.target.files[0];
    clearGeoPackageSelection();
    if (!file) return;
    const requestId = gpkgRequestId;
    document.getElementById('gpkgFileName').textContent = file.name;
    document.getElementById('gpkgFileSize').textContent = formatFileSize(file.size, { binaryUnits: true });
    document.getElementById('gpkgFilePreview').classList.add('active');
    try {
        validateGeoPackageFile(file, getGeoPackageFileLimit());
    } catch (error) {
        gpkgFeedback(error.message);
        return;
    }
    if (file.size > GEOPACKAGE_BASELINE_BYTES) {
        document.getElementById('gpkgSizeNotice').textContent =
            'Large GeoPackage files may take longer to process and require additional device memory.';
    }
    setCurrentLayerData({ file, type: 'geopackage', tables: [] });
    gpkgDiscovering = true;
    gpkgFeedback('Inspecting vector feature tables...');
    // Keep clear/type controls usable so the worker can be cancelled during discovery.
    const action = document.getElementById('addDataPrimaryAction');
    action.disabled = true;
    action.dataset.uploadBusy = 'true';
    action.setAttribute('aria-busy', 'true');
    try {
        const { createGeoPackageSession } = await import('../services/geopackage-service.js');
        if (requestId !== gpkgRequestId) return;
        const session = createGeoPackageSession();
        gpkgSession = session;
        const result = await session.open(file);
        if (requestId !== gpkgRequestId) return;
        const container = document.getElementById('gpkgTables');
        result.tables.forEach(table => {
            const label = document.createElement('label');
            label.className = 'gpkg-table-option';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = table.name;
            checkbox.checked = true;
            const text = document.createElement('span');
            text.textContent = `${table.name} — ${table.geometryType} · ${table.count.toLocaleString()} features · ${table.sourceCrs}${table.crsName ? ` (${table.crsName})` : ''}`;
            label.append(checkbox, text);
            container.append(label);
        });
        setCurrentLayerData({ file, type: 'geopackage', tables: result.tables });
        const skipped = result.unsupported.map(table => `${table.name}: ${table.reason}`);
        gpkgFeedback(`${result.tables.length} vector table(s) available. Select tables to import.${result.rasterTables ? ` ${result.rasterTables} raster/tile table(s) ignored.` : ''}${skipped.length ? ` Unavailable tables: ${skipped.join(' ')}` : ''}`);
    } catch (error) {
        if (requestId !== gpkgRequestId) return;
        gpkgSession?.dispose();
        gpkgSession = null;
        gpkgFeedback(error.message);
    } finally {
        if (requestId === gpkgRequestId) {
            gpkgDiscovering = false;
            setUploadBusyState(false);
        }
    }
}

export function handleFileSelect(event) {
    const file = event.target.files[0];
    if (!file) {
        return;
    }

    document.getElementById('fileName').textContent = file.name;
    document.getElementById('fileSize').textContent = formatFileSize(file.size);
    document.getElementById('filePreview').classList.add('active');
    setCurrentLayerData({ file, type: 'shapefile' });
    applyDefaultLayerName(file);
}

function geojsonFeedback(message = '', state = '') {
    const element = document.getElementById('geojsonFeedback');
    if (element) {
        element.textContent = message;
        element.dataset.state = state;
    }
}

function updateUploadLayerOptions(dataType) {
    const isFeatureSave = dataType === 'geojson' && Boolean(geojsonSelection?.featureSaveDocument);
    document.getElementById('layerName').closest('.form-group').style.display =
        dataType === 'geopackage' || isFeatureSave ? 'none' : 'block';
    document.getElementById('layerName').placeholder = dataType === remoteCogType ? 'Defaults to Remote COG' : 'Defaults to uploaded filename';
    document.getElementById('layerColor').closest('.form-group').style.display = isFeatureSave || isRasterType(dataType) ? 'none' : 'block';
}

export async function handleGeoJSONSelect(event) {
    if (uploadBusy) return;
    const file = event.target.files[0];
    if (!file) {
        clearGeoJSONSelection();
        return;
    }

    const selection = { file, type: 'geojson' };
    geojsonSelection = selection;
    setCurrentLayerData(selection);
    updateUploadLayerOptions('geojson');
    document.getElementById('geojsonFileName').textContent = file.name;
    document.getElementById('geojsonFileSize').textContent = formatFileSize(file.size);
    document.getElementById('geojsonFilePreview').classList.add('active');
    geojsonFeedback('Inspecting file…');

    try {
        const raw = await readGeoJSON(file);
        if (geojsonSelection !== selection) return;
        if (raw?.format === FEATURE_SAVE_FORMAT) {
            selection.featureSaveDocument = validateFeatureSaveDocument(raw);
            geojsonFeedback('Saved Features file ready. Select Upload to restore its features.');
        } else {
            selection.vectorDataset = parseGeoJSONDataset(raw);
            geojsonFeedback();
            if (getCurrentLayerData() === selection) applyDefaultLayerName(file);
        }
        if (getCurrentLayerData() === selection) updateUploadLayerOptions('geojson');
    } catch (error) {
        if (geojsonSelection !== selection) return;
        geojsonFeedback(error.message || 'The selected file could not be read.', 'warning');
    }
}

export function handleKmlSelect(event) {
    const file = event.target.files[0];
    if (!file) {
        return;
    }

    document.getElementById('kmlFileName').textContent = file.name;
    document.getElementById('kmlFileSize').textContent = formatFileSize(file.size);
    document.getElementById('kmlFilePreview').classList.add('active');
    setCurrentLayerData({ file, type: 'kml' });
    applyDefaultLayerName(file);
}

export function handleCsvSelect(event) {
    const file = event.target.files[0];
    if (!file) {
        return;
    }

    document.getElementById('csvFileName').textContent = file.name;
    document.getElementById('csvFileSize').textContent = formatFileSize(file.size);
    document.getElementById('csvFilePreview').classList.add('active');
    setCurrentLayerData({ file, type: 'csv' });
    applyDefaultLayerName(file);
}

export function clearFileSelection() {
    document.getElementById('fileInput').value = '';
    document.getElementById('filePreview').classList.remove('active');
    setCurrentLayerData(null);
}

export function clearGeoJSONSelection() {
    geojsonSelection = null;
    document.getElementById('geojsonInput').value = '';
    document.getElementById('geojsonFilePreview').classList.remove('active');
    geojsonFeedback();
    if (getCurrentLayerData()?.type === 'geojson') setCurrentLayerData(null);
    updateUploadLayerOptions(document.getElementById('dataTypeSelect').value);
}

export function clearKmlSelection() {
    document.getElementById('kmlInput').value = '';
    document.getElementById('kmlFilePreview').classList.remove('active');
    setCurrentLayerData(null);
}

export function clearCsvSelection() {
    document.getElementById('csvInput').value = '';
    document.getElementById('csvFilePreview').classList.remove('active');
    setCurrentLayerData(null);
}

export function updateDataSection() {
    const selector = document.getElementById('dataTypeSelect');
    if (!REMOTE_COG_ENABLED && selector.value === remoteCogType) selector.value = 'shapefile';
    const dataType = selector.value;
    if (dataType !== 'geopackage') clearGeoPackageSelection();
    const rasterTypeChanged = rasterSelection && rasterSelection.type !== dataType;
    const leavingRemote = dataType !== remoteCogType && !document.getElementById('remoteCogFields').hidden;
    if (!isRasterType(dataType) || rasterTypeChanged || leavingRemote) clearGeoTiffSelection();
    if (getCurrentLayerData()?.type !== dataType) {
        if (dataType === 'geojson') {
            setCurrentLayerData(geojsonSelection);
            if (geojsonSelection?.vectorDataset) applyDefaultLayerName(geojsonSelection.file);
        } else {
            const inputId = { shapefile: 'fileInput', kml: 'kmlInput', csv: 'csvInput' }[dataType];
            const file = document.getElementById(inputId)?.files?.[0];
            setCurrentLayerData(file ? { file, type: dataType } : null);
            if (file) applyDefaultLayerName(file);
        }
    }

    document.getElementById('shapefileSection').style.display = dataType === 'shapefile' ? 'block' : 'none';
    document.getElementById('geojsonSection').style.display = dataType === 'geojson' ? 'block' : 'none';
    document.getElementById('kmlSection').style.display = dataType === 'kml' ? 'block' : 'none';
    document.getElementById('csvSection').style.display = dataType === 'csv' ? 'block' : 'none';
    document.getElementById('gpkgSection').style.display = dataType === 'geopackage' ? 'block' : 'none';
    document.getElementById('geotiffSection').hidden = !isRasterType(dataType);
    document.getElementById('geotiffLocalFields').hidden = dataType !== 'geotiff';
    document.getElementById('remoteCogFields').hidden = dataType !== remoteCogType;
    if (dataType === 'geotiff') {
        document.getElementById('geotiffFileLimit').textContent = `${getGeoTiffPolicy().fileMiB} MiB`;
    }
    if (dataType === 'geopackage') {
        document.getElementById('gpkgFileLimit').textContent = formatGeoPackageFileLimit(getGeoPackageFileLimit());
    }
    updateUploadLayerOptions(dataType);
    syncGeoTiffUploadAction();
}

export async function submitUpload() {
    if (uploadBusy || gpkgDiscovering) return;
    const currentLayerData = getCurrentLayerData();
    if (!currentLayerData) {
        showToast('No File Selected', 'Select a file before uploading.', 'warning');
        return;
    }
    if (currentLayerData.type === 'geojson' && (
        !document.getElementById('uploadModal').classList.contains('visible')
        || (!currentLayerData.vectorDataset && !currentLayerData.featureSaveDocument)
    )) return;

    const enteredLayerName = document.getElementById('layerName').value.trim();
    const defaultName = currentLayerData.type === remoteCogType ? 'Remote COG' : formatLayerNameFromFileName(currentLayerData.file?.name);
    const requestedLayerName = enteredLayerName || defaultName || DEFAULT_LAYER_NAME;
    if (isRasterType(currentLayerData.type)) {
        await submitGeoTiff(currentLayerData, requestedLayerName);
        return;
    }
    const layerColor = document.getElementById('layerColor').value || DEFAULT_LAYER_COLOR;
    setUploadBusyState(true, 'Uploading...');

    try {
        if (currentLayerData.type === 'geopackage') {
            if (!gpkgSession) throw new Error('Select the GeoPackage again before importing.');
            const selected = [...document.querySelectorAll('#gpkgTables input:checked')].map(input => input.value);
            if (!selected.length) throw new Error('Select at least one vector feature table.');
            setUploadBusyState(true, 'Reading and transforming selected tables...');
            let prepared;
            try { prepared = await gpkgSession.read(selected); }
            finally { gpkgSession = null; }
            // Strict conversion: reject the entire batch if OpenLayers omitted anything.
            prepared.forEach(table => {
                table.features = geojsonToOpenLayers(table.geojson);
                if (table.features.length !== table.geojson.features.length) throw new Error(`${table.tableName}: map feature conversion failed.`);
            });
            const added = [];
            const previousLayerName = getState().currentLayerName;
            try {
                for (const table of prepared) {
                    const name = makeUniqueLayerName(formatLayerNameFromFileName(table.tableName));
                    added.push(name); // Also covers a failure during layer/panel registration.
                    addVectorLayer(name, layerColor, table.geojson, table.features, {
                        ...table, sourceFormat: 'geopackage', sourceFileName: currentLayerData.file.name
                    });
                    addLayerItem(name, layerColor, table.features.length);
                }
            } catch (error) {
                for (const name of added.reverse()) removeLayerItem(name);
                setCurrentLayerName(previousLayerName);
                document.querySelectorAll('.layer-item').forEach(item => item.classList.toggle('active', item.dataset.layerName === previousLayerName));
                throw error;
            }
            const extent = [Infinity, Infinity, -Infinity, -Infinity];
            added.forEach(name => {
                const bounds = getLayerRecord(name).source.getExtent();
                extent[0] = Math.min(extent[0], bounds[0]); extent[1] = Math.min(extent[1], bounds[1]);
                extent[2] = Math.max(extent[2], bounds[2]); extent[3] = Math.max(extent[3], bounds[3]);
            });
            fitLayerToView({ getExtent: () => extent });
            clearGeoPackageSelection();
            closeModal('uploadModal');
            showToast('Layers Added', `${added.length} GeoPackage vector layer(s) added.`, 'success');
            return;
        }
        if (currentLayerData.featureSaveDocument) {
            const counts = restoreFeatureSaveDocument(currentLayerData.featureSaveDocument);
            clearGeoJSONSelection();
            closeModal('uploadModal');
            showFeatureLoadResult(counts);
            return;
        }

        const dataset = currentLayerData.vectorDataset ?? await parseUploadFile(currentLayerData);
        const { features } = dataset;
        if (features.length === 0) {
            showToast('No Features Found', 'The selected file did not contain any usable features.', 'warning');
            return;
        }

        const layerName = makeUniqueLayerName(requestedLayerName);
        registerUploadedVector(dataset, layerName, layerColor);

        closeModal('uploadModal');
        document.getElementById('layerName').value = '';
        document.getElementById('layerName').dataset.autoLayerName = 'true';
        clearFileSelection();
        clearGeoJSONSelection();
        clearKmlSelection();
        clearCsvSelection();

        const skippedRows = dataset.invalidRows?.length ?? 0;
        const skippedRowNumbers = dataset.invalidRows?.slice(0, 5).map(({ row }) => row).join(', ');
        const additionalSkippedRows = skippedRows > 5 ? `, and ${skippedRows - 5} more` : '';
        const rowFeedback = skippedRows
            ? ` ${skippedRows} invalid row${skippedRows === 1 ? ' was' : 's were'} skipped (CSV rows ${skippedRowNumbers}${additionalSkippedRows}).`
            : '';
        showToast(skippedRows ? 'Layer Added with Skipped Rows' : 'Layer Added', `"${layerName}" was added with ${features.length} feature${features.length === 1 ? '' : 's'}.${rowFeedback}`, skippedRows ? 'warning' : 'success', 6000);
    } catch (error) {
        console.error('Error processing upload:', error);
        if (currentLayerData.type === 'geopackage') {
            gpkgFeedback(error.message);
        }
        showToast('Upload Failed', error.message || 'The file could not be loaded.', 'error');
    } finally {
        setUploadBusyState(false);
    }
}

export function registerExternalKmlLayer(dataset, filename) {
    const name = makeUniqueLayerName(formatLayerNameFromFileName(filename));
    registerUploadedVector(dataset, name, DEFAULT_LAYER_COLOR, 'external-kml');
}

function registerUploadedVector({ geojson, features, sourceCrs, sourceCrsDetected }, name, color, sourceFormat) {
    const previousName = getState().currentLayerName;
    const record = addVectorLayer(name, color, geojson, features, { sourceCrs, sourceCrsDetected, sourceFormat });
    try {
        addLayerItem(name, color, features.length);
        fitLayerToView(record.source);
    } catch (error) {
        removeLayerItem(name);
        const previousItem = [...document.querySelectorAll('.layer-item')]
            .find(item => item.dataset.layerName === previousName);
        if (previousItem) selectLayer(previousItem);
        else setCurrentLayerName(previousName);
        throw error;
    }
}

export function initializeUploadForm() {
    const rasterInput = document.getElementById('geotiffInput');
    const rasterPicker = document.getElementById('geotiffPicker');
    rasterInput?.addEventListener('change', handleGeoTiffSelect);
    rasterPicker?.addEventListener('click', () => rasterInput.click());
    rasterPicker?.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        rasterPicker.click();
    });
    document.getElementById('geotiffClear')?.addEventListener('click', () => {
        clearGeoTiffSelection();
        syncGeoTiffUploadAction();
        rasterPicker.focus();
    });
    if (REMOTE_COG_ENABLED) {
        document.getElementById('dataTypeSelect').add(new Option('Remote COG URL', remoteCogType));
        const remoteUrl = document.getElementById('remoteCogUrl');
        remoteUrl.addEventListener('input', () => {
            clearGeoTiffSelection({ keepUrl: true });
            syncGeoTiffUploadAction();
        });
        remoteUrl.addEventListener('keydown', event => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            checkRemoteCog();
        });
        document.getElementById('remoteCogCheck').addEventListener('click', checkRemoteCog);
    }
    window.addEventListener('gpmap:modalclosing', event => {
        if (event.detail?.modalId !== 'uploadModal') return;
        clearGeoTiffSelection();
        syncGeoTiffUploadAction();
    });
    window.addEventListener('gpmap:modalchange', event => {
        if (event.detail?.modalId !== 'uploadModal' || event.detail.isOpen) return;
        clearGeoTiffSelection();
        if (isRasterType(document.getElementById('dataTypeSelect').value)) {
            document.getElementById('dataTypeSelect').value = 'shapefile';
            updateDataSection();
        }
        clearGeoPackageSelection();
        if (geojsonSelection) clearGeoJSONSelection();
    });
    const layerNameInput = document.getElementById('layerName');
    if (!layerNameInput) {
        return;
    }

    layerNameInput.dataset.autoLayerName = 'true';
    layerNameInput.addEventListener('input', () => {
        layerNameInput.dataset.autoLayerName = layerNameInput.value.trim() ? 'false' : 'true';
    });
}

function getWmsFeedbackElement() {
    return document.getElementById('wmsFetchFeedback');
}

function setWmsFetchFeedback(message = '', state = '') {
    const feedback = getWmsFeedbackElement();
    if (!feedback) {
        return;
    }

    feedback.textContent = message;
    feedback.dataset.state = state;
}

function resetWmsFetchFeedback() {
    setWmsFetchFeedback('', '');
}

function setWmsFetchBusyState(isBusy) {
    const fetchButton = document.getElementById('wmsFetchButton');
    if (!fetchButton) {
        return;
    }

    fetchButton.disabled = isBusy;
    fetchButton.setAttribute('aria-busy', isBusy ? 'true' : 'false');
    fetchButton.innerHTML = isBusy
        ? '<i class="fas fa-spinner fa-spin"></i> Fetching'
        : '<i class="fas fa-cloud-arrow-down"></i> Fetch';
}

function setWmsLayerChecklistEmpty(message = 'Fetch WMS capabilities to show available layers.') {
    const checklist = document.getElementById('wmsLayerChecklist');
    if (!checklist) {
        return;
    }

    checklist.replaceChildren(Object.assign(document.createElement('div'), {
        className: 'wms-layer-empty',
        textContent: message
    }));
}

function updateWmsFetchButtonVisibility() {
    const input = document.getElementById('wmsUrl');
    const fetchButton = document.getElementById('wmsFetchButton');
    if (!input || !fetchButton) {
        return;
    }

    fetchButton.hidden = input.value.trim().length === 0;
}

function buildCapabilitiesUrl(wmsUrl) {
    const url = new URL(wmsUrl, window.location.href);
    url.searchParams.set('SERVICE', 'WMS');
    url.searchParams.set('REQUEST', 'GetCapabilities');
    return url.toString();
}

function normalizeLayerExtent(extent) {
    if (!Array.isArray(extent) || extent.length !== 4) {
        return null;
    }

    const normalized = extent.map((value) => Number(value));
    if (!normalized.every(Number.isFinite)) {
        return null;
    }

    const [minX, minY, maxX, maxY] = normalized;
    if (minX >= maxX || minY >= maxY) {
        return null;
    }

    return normalized;
}

function normalizeExtentProjection(code) {
    const value = String(code || '').trim().toUpperCase();
    if (!value) {
        return null;
    }

    if (value.includes('CRS:84') || value.includes('OGC:1.3:CRS84') || value.includes('EPSG:4326')) {
        return 'EPSG:4326';
    }

    if (value.includes('EPSG:3857') || value.includes('EPSG:900913')) {
        return 'EPSG:3857';
    }

    return null;
}

function extractLayerExtentInfo(layer) {
    const geographicExtent = normalizeLayerExtent(layer?.EX_GeographicBoundingBox);
    if (geographicExtent) {
        return {
            layerExtent: geographicExtent,
            layerExtentProjection: 'EPSG:4326',
            zoomUnavailableReason: ''
        };
    }

    const latLonExtent = normalizeLayerExtent(layer?.LatLonBoundingBox?.extent);
    if (latLonExtent) {
        return {
            layerExtent: latLonExtent,
            layerExtentProjection: 'EPSG:4326',
            zoomUnavailableReason: ''
        };
    }

    const bbox = (layer?.BoundingBox || [])
        .map((entry) => ({
            extent: normalizeLayerExtent(entry?.extent),
            projection: normalizeExtentProjection(entry?.crs || entry?.srs)
        }))
        .find((entry) => entry.extent && entry.projection);

    if (bbox) {
        return {
            layerExtent: bbox.extent,
            layerExtentProjection: bbox.projection,
            zoomUnavailableReason: ''
        };
    }

    return {
        layerExtent: null,
        layerExtentProjection: '',
        zoomUnavailableReason: 'This service does not advertise a usable geographic extent for this layer.'
    };
}

function flattenWmsCapabilityLayers(layer, layers = []) {
    if (!layer) {
        return layers;
    }

    if (layer.Name) {
        const extentInfo = extractLayerExtentInfo(layer);
        layers.push({
            name: layer.Name,
            title: layer.Title || layer.Name,
            ...extentInfo
        });
    }

    (layer.Layer || []).forEach((childLayer) => flattenWmsCapabilityLayers(childLayer, layers));
    return layers;
}

function normalizeWmsUrl(wmsUrl) {
    try {
        const url = new URL(wmsUrl, window.location.href);
        url.search = '';
        return url.toString().replace(/\/$/, '');
    } catch {
        return wmsUrl.replace(/\?.*$/, '').replace(/\/$/, '');
    }
}

function getWmsLayerKey(wmsUrl, wmsLayerName) {
    return `${normalizeWmsUrl(wmsUrl)}::${wmsLayerName}`;
}

function getWmsRecordKey(record) {
    return getWmsLayerKey(record?.wmsUrl || '', record?.wmsLayerName || '');
}

function findExistingWmsLayerName(wmsUrl, wmsLayerName) {
    const key = getWmsLayerKey(wmsUrl, wmsLayerName);
    return Object.entries(getState().uploadedLayers)
        .find(([, record]) => record?.isWMS && getWmsRecordKey(record) === key)?.[0] || null;
}

function buildWmsDisplayName(layerInfo) {
    const baseName = layerInfo.title && layerInfo.title !== layerInfo.name
        ? layerInfo.title
        : layerInfo.name;

    if (!getLayerRecord(baseName)) {
        return baseName;
    }

    const wmsName = `${baseName} (WMS)`;
    if (!getLayerRecord(wmsName)) {
        return wmsName;
    }

    let index = 2;
    while (getLayerRecord(`${wmsName} ${index}`)) {
        index += 1;
    }
    return `${wmsName} ${index}`;
}

function getSelectedWmsLayerCount() {
    const wmsUrl = document.getElementById('wmsUrl')?.value?.trim() || '';
    return availableWmsLayers.filter((layerInfo) => findExistingWmsLayerName(wmsUrl, layerInfo.name)).length;
}

function updateWmsLayerPickerSummary() {
    const summary = document.getElementById('wmsLayerPickerSummary');
    if (!summary) {
        return;
    }

    if (availableWmsLayers.length === 0) {
        summary.textContent = 'Fetch layers to select';
        return;
    }

    const selectedCount = getSelectedWmsLayerCount();
    summary.textContent = selectedCount > 0
        ? `${selectedCount} WMS layer${selectedCount === 1 ? '' : 's'} selected`
        : `${availableWmsLayers.length} layers available`;
}

function setWmsLayerChecklistOpen(isOpen) {
    const trigger = document.getElementById('wmsLayerPickerTrigger');
    const checklist = document.getElementById('wmsLayerChecklist');
    if (!trigger || !checklist) {
        return;
    }

    checklist.hidden = !isOpen;
    trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
}

function removeWmsLayerFromMap(wmsUrl, wmsLayerName) {
    const existingLayerName = findExistingWmsLayerName(wmsUrl, wmsLayerName);
    if (!existingLayerName) {
        return;
    }

    removeLayerItem(existingLayerName);
}

function addWmsLayerToMap(wmsUrl, layerInfo) {
    const existingLayerName = findExistingWmsLayerName(wmsUrl, layerInfo.name);
    if (existingLayerName) {
        const record = getLayerRecord(existingLayerName);
        record?.layer?.setVisible?.(true);
        return;
    }

    try {
        const displayName = buildWmsDisplayName(layerInfo);
        const { source, layer } = createWmsLayerConfig(wmsUrl, layerInfo.name);
        addWmsLayer(displayName, source, layer, {
            wmsUrl,
            wmsLayerName: layerInfo.name,
            displayName,
            layerExtent: layerInfo.layerExtent,
            layerExtentProjection: layerInfo.layerExtentProjection,
            zoomUnavailableReason: layerInfo.zoomUnavailableReason,
            sourceCrs: 'Unknown CRS',
            sourceCrsDetected: false
        });
        addLayerItem(displayName, DEFAULT_LAYER_COLOR, 0, { isWMS: true });
    } catch (error) {
        console.error('Error previewing WMS layer:', error);
        showToast('WMS Preview Failed', 'Could not preview the WMS layer.', 'error');
    }
}

function handleWmsLayerChecklistChange(event) {
    const checkbox = event.target;
    if (!(checkbox instanceof HTMLInputElement)) {
        return;
    }

    const wmsUrl = document.getElementById('wmsUrl')?.value?.trim() || '';
    const layerInfo = availableWmsLayers.find((layer) => layer.name === checkbox.value);
    if (!wmsUrl || !layerInfo) {
        checkbox.checked = false;
        return;
    }

    if (checkbox.checked) {
        addWmsLayerToMap(wmsUrl, layerInfo);
    } else {
        removeWmsLayerFromMap(wmsUrl, layerInfo.name);
    }

    updateWmsLayerPickerSummary();
}

function renderWmsLayerChecklist(layers) {
    const checklist = document.getElementById('wmsLayerChecklist');
    if (!checklist) {
        return;
    }

    const wmsUrl = document.getElementById('wmsUrl')?.value?.trim() || '';

    if (layers.length === 0) {
        setWmsLayerChecklistEmpty();
        updateWmsLayerPickerSummary();
        return;
    }

    checklist.replaceChildren(...layers.map((layerInfo) => {
        const label = document.createElement('label');
        label.className = 'wms-layer-checklist-item';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = layerInfo.name;
        checkbox.checked = Boolean(findExistingWmsLayerName(wmsUrl, layerInfo.name));
        checkbox.addEventListener('change', handleWmsLayerChecklistChange);

        const text = document.createElement('span');
        const title = document.createElement('span');
        title.className = 'wms-layer-checklist-title';
        title.textContent = layerInfo.title || layerInfo.name;

        const name = document.createElement('span');
        name.className = 'wms-layer-checklist-name';
        name.textContent = layerInfo.name;

        text.append(title, name);
        label.append(checkbox, text);
        return label;
    }));

    updateWmsLayerPickerSummary();
}

export async function fetchWmsCapabilitiesFromForm() {
    const input = document.getElementById('wmsUrl');
    const wmsUrl = input?.value?.trim() || '';
    const requestId = wmsFetchRequestId + 1;
    wmsFetchRequestId = requestId;

    resetWmsFetchFeedback();

    if (!wmsUrl) {
        updateWmsFetchButtonVisibility();
        return;
    }

    setWmsFetchBusyState(true);

    try {
        const response = await fetch(buildCapabilitiesUrl(wmsUrl));
        if (requestId !== wmsFetchRequestId) {
            return;
        }

        if (!response.ok) {
            throw new Error(`GetCapabilities failed with HTTP ${response.status}`);
        }

        const xmlText = await response.text();
        if (requestId !== wmsFetchRequestId) {
            return;
        }

        const parsedCapabilities = new ol.format.WMSCapabilities().read(xmlText);
        const layers = flattenWmsCapabilityLayers(parsedCapabilities?.Capability?.Layer);
        if (requestId !== wmsFetchRequestId) {
            return;
        }

        availableWmsLayers = layers;

        renderWmsLayerChecklist(layers);
        setWmsLayerChecklistOpen(true);

        if (layers.length === 0) {
            setWmsFetchFeedback('No named WMS layers were found in the capabilities response.', 'warning');
            return;
        }

        setWmsFetchFeedback(`${layers.length} WMS layer${layers.length === 1 ? '' : 's'} available.`, 'success');
    } catch (error) {
        if (requestId !== wmsFetchRequestId) {
            return;
        }

        console.warn('WMS GetCapabilities request failed:', error);
        availableWmsLayers = [];
        renderWmsLayerChecklist([]);
        setWmsFetchFeedback('Could not fetch WMS capabilities. Check the URL, network access, or CORS settings.', 'warning');
        showToast('WMS Fetch Failed', 'Could not fetch WMS layers.', 'error');
    } finally {
        if (requestId === wmsFetchRequestId) {
            setWmsFetchBusyState(false);
            updateWmsFetchButtonVisibility();
        }
    }
}

export function resetWmsLayerFormSession({ restoreDefaultUrl = true } = {}) {
    const input = document.getElementById('wmsUrl');

    wmsFetchRequestId += 1;
    availableWmsLayers = [];

    if (restoreDefaultUrl && input) {
        input.value = WMS_URL;
    }

    resetWmsFetchFeedback();
    setWmsFetchBusyState(false);
    setWmsLayerChecklistEmpty();
    updateWmsLayerPickerSummary();
    setWmsLayerChecklistOpen(false);
    updateWmsFetchButtonVisibility();
}

export function initializeWmsLayerForm() {
    const input = document.getElementById('wmsUrl');
    const fetchButton = document.getElementById('wmsFetchButton');
    const pickerTrigger = document.getElementById('wmsLayerPickerTrigger');
    const checklist = document.getElementById('wmsLayerChecklist');
    if (!input || !fetchButton || !pickerTrigger || !checklist) {
        return;
    }

    if (!input.value.trim()) {
        input.value = WMS_URL;
    }

    updateWmsFetchButtonVisibility();
    input.addEventListener('input', () => {
        resetWmsLayerFormSession({ restoreDefaultUrl: false });
    });
    fetchButton.addEventListener('click', () => fetchWmsCapabilitiesFromForm());
    pickerTrigger.addEventListener('click', () => {
        setWmsLayerChecklistOpen(checklist.hidden);
    });
}

function getGpFeedbackElement() {
    return document.getElementById('gpFetchFeedback');
}

function setGpFetchFeedback(message = '', state = '') {
    const feedback = getGpFeedbackElement();
    if (!feedback) {
        return;
    }

    feedback.textContent = message;
    feedback.dataset.state = state;
}

function setGpLayerChecklistEmpty(message, { retry = false } = {}) {
    const checklist = document.getElementById('gpLayerChecklist');
    if (!checklist) {
        return;
    }

    const emptyState = Object.assign(document.createElement('div'), {
        className: 'wms-layer-empty',
        textContent: message
    });

    if (!retry) {
        checklist.replaceChildren(emptyState);
        return;
    }

    const retryButton = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'btn btn-secondary gp-layer-retry',
        textContent: 'Retry'
    });
    retryButton.addEventListener('click', () => fetchGpLayersFromForm());
    checklist.replaceChildren(emptyState, retryButton);
}

function setGpLayerLoadingState(isLoading) {
    const search = document.getElementById('gpLayerSearch');
    if (search) {
        search.disabled = isLoading;
        search.setAttribute('aria-busy', isLoading ? 'true' : 'false');
    }
    const clearButton = document.getElementById('gpLayerSearchClear');
    if (clearButton) clearButton.hidden = isLoading || !search?.value;
}

function setGpLayerLoadingMessage() {
    const checklist = document.getElementById('gpLayerChecklist');
    if (!checklist) return;
    checklist.replaceChildren(Object.assign(document.createElement('div'), {
        className: 'wms-layer-empty gp-layer-loading',
        innerHTML: '<i class="fas fa-spinner fa-spin" aria-hidden="true"></i><span>Loading official Geoportal layers...</span>'
    }));
}

function normalizeGpUrl(gpUrl) {
    try {
        const url = new URL(gpUrl, window.location.href);
        url.search = '';
        return url.toString().replace(/\/$/, '');
    } catch {
        return gpUrl.replace(/\?.*$/, '').replace(/\/$/, '');
    }
}

function getGpLayerKey(gpUrl, gpLayerName) {
    return `${normalizeGpUrl(gpUrl)}::${gpLayerName}`;
}

function getGpRecordKey(record) {
    return getGpLayerKey(record?.gpUrl || '', record?.gpLayerName || '');
}

function findExistingGpLayerName(gpUrl, gpLayerName) {
    const key = getGpLayerKey(gpUrl, gpLayerName);
    return Object.entries(getState().uploadedLayers)
        .find(([, record]) => record?.isGP && getGpRecordKey(record) === key)?.[0] || null;
}

function buildGpDisplayName(layerInfo) {
    const baseName = layerInfo.title && layerInfo.title !== layerInfo.name
        ? layerInfo.title
        : layerInfo.name;
    const gpName = `${baseName} (GP)`;

    if (!getLayerRecord(gpName)) {
        return gpName;
    }

    let index = 2;
    while (getLayerRecord(`${gpName} ${index}`)) {
        index += 1;
    }
    return `${gpName} ${index}`;
}

function removeGpLayerFromMap(gpUrl, gpLayerName) {
    const existingLayerName = findExistingGpLayerName(gpUrl, gpLayerName);
    if (!existingLayerName) {
        return;
    }

    removeLayerItem(existingLayerName);
}

function addGpLayerToMap(gpUrl, layerInfo) {
    const existingLayerName = findExistingGpLayerName(gpUrl, layerInfo.name);
    if (existingLayerName) {
        const record = getLayerRecord(existingLayerName);
        record?.layer?.setVisible?.(true);
        return;
    }

    try {
        const displayName = buildGpDisplayName(layerInfo);
        const { source, layer } = createGpLayerConfig(gpUrl, layerInfo);
        addWmsLayer(displayName, source, layer, {
            isGP: true,
            gpUrl,
            gpLayerName: layerInfo.name,
            gpLayerType: layerInfo.type || 'xyz',
            gpTileUrl: layerInfo.tileUrl || '',
            wmsUrl: layerInfo.type === 'wms' ? (layerInfo.url || gpUrl) : '',
            wmsLayerName: layerInfo.type === 'wms' ? layerInfo.name : '',
            displayName,
            layerExtent: layerInfo.layerExtent || null,
            layerExtentProjection: layerInfo.layerExtentProjection || '',
            zoomUnavailableReason: layerInfo.zoomUnavailableReason || 'This Geoportal layer does not expose a geographic extent in the configured catalog.',
            sourceCrs: 'Unknown CRS',
            sourceCrsDetected: false
        });
        addLayerItem(displayName, DEFAULT_LAYER_COLOR, 0, { isWMS: true, isGP: true });
    } catch (error) {
        console.error('Error previewing Geoportal layer:', error);
        showToast('Geoportal Preview Failed', 'Could not preview the Geoportal layer.', 'error');
    }
}

function handleGpLayerChecklistChange(event) {
    const checkbox = event.target;
    if (!(checkbox instanceof HTMLInputElement)) {
        return;
    }

    const gpUrl = GEOPORTAL_WMS_URL;
    const layerInfo = availableGpLayers.find((layer) => layer.name === checkbox.value);
    if (!gpUrl || !layerInfo) {
        checkbox.checked = false;
        return;
    }

    if (checkbox.checked) {
        addGpLayerToMap(gpUrl, layerInfo);
    } else {
        removeGpLayerFromMap(gpUrl, layerInfo.name);
    }

}

function renderGpLayerChecklist(layers) {
    const checklist = document.getElementById('gpLayerChecklist');
    if (!checklist) {
        return;
    }

    if (layers.length === 0) {
        gpHighlightedLayerIndex = -1;
        const query = document.getElementById('gpLayerSearch')?.value.trim() || '';
        const emptyState = document.createElement('div');
        emptyState.className = 'gp-layer-no-results';
        emptyState.innerHTML = `<div class="gp-layer-no-results-icon" aria-hidden="true">🔍</div><div class="gp-layer-no-results-title">No Geoportal layers found</div><div>No layers match &quot;${query.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')}&quot;.</div><div>Try another keyword.</div>`;
        checklist.replaceChildren(emptyState);
        return;
    }

    checklist.replaceChildren(...layers.map((layerInfo, index) => {
        const label = document.createElement('label');
        label.className = 'wms-layer-checklist-item';
        label.dataset.gpLayerIndex = String(index);

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = layerInfo.name;
        checkbox.checked = Boolean(findExistingGpLayerName(GEOPORTAL_WMS_URL, layerInfo.name));
        checkbox.addEventListener('change', handleGpLayerChecklistChange);
        label.addEventListener('click', () => setGpHighlightedLayer(index));
        label.addEventListener('pointerenter', () => setGpHighlightedLayer(index));

        const text = document.createElement('span');
        const title = document.createElement('span');
        title.className = 'wms-layer-checklist-title';
        title.textContent = layerInfo.title || layerInfo.name;

        const name = document.createElement('span');
        name.className = 'wms-layer-checklist-name';
        name.textContent = layerInfo.name;

        text.append(title, name);
        label.append(checkbox, text);
        return label;
    }));

    if (gpHighlightedLayerIndex >= 0) {
        setGpHighlightedLayer(Math.min(gpHighlightedLayerIndex, layers.length - 1));
    }
}

function getVisibleGpLayerItems() {
    return Array.from(document.querySelectorAll('#gpLayerChecklist .wms-layer-checklist-item'));
}

function setGpHighlightedLayer(index, { scrollIntoView = false } = {}) {
    const items = getVisibleGpLayerItems();
    if (items.length === 0) {
        gpHighlightedLayerIndex = -1;
        return;
    }

    gpHighlightedLayerIndex = Math.min(Math.max(index, 0), items.length - 1);
    items.forEach((item, itemIndex) => {
        const isHighlighted = itemIndex === gpHighlightedLayerIndex;
        item.classList.toggle('is-active', isHighlighted);
    });

    if (scrollIntoView) {
        items[gpHighlightedLayerIndex].scrollIntoView({ block: 'nearest' });
    }
}

function handleGpLayerSearchKeydown(event) {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        const items = getVisibleGpLayerItems();
        if (items.length === 0) return;

        event.preventDefault();
        const direction = event.key === 'ArrowUp' ? -1 : 1;
        const startIndex = gpHighlightedLayerIndex < 0
            ? (direction > 0 ? 0 : items.length - 1)
            : gpHighlightedLayerIndex + direction;
        setGpHighlightedLayer(startIndex, { scrollIntoView: true });
        return;
    }

    if (event.key === 'Enter' && gpHighlightedLayerIndex >= 0) {
        const checkbox = getVisibleGpLayerItems()[gpHighlightedLayerIndex]?.querySelector('input[type="checkbox"]');
        if (!checkbox) return;

        event.preventDefault();
        if (!checkbox.checked) {
            checkbox.checked = true;
            checkbox.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }
}

export async function fetchGpLayersFromForm() {
    const requestId = gpFetchRequestId + 1;
    gpFetchRequestId = requestId;
    const gpUrl = GEOPORTAL_WMS_URL;
    setGpFetchFeedback('Loading official Geoportal layers...', '');
    setGpLayerLoadingState(true);
    setGpLayerLoadingMessage();

    try {
        gpLayerFetchPromise ||= (async () => {
            const response = await fetch(buildCapabilitiesUrl(gpUrl));
            if (!response.ok) {
                throw new Error(`Geoportal capabilities failed with HTTP ${response.status}`);
            }
            const parsedCapabilities = new ol.format.WMSCapabilities().read(await response.text());
            return flattenWmsCapabilityLayers(parsedCapabilities?.Capability?.Layer)
                .map((layerInfo) => ({ ...layerInfo, type: 'wms', url: gpUrl }))
                .sort((a, b) => (a.title || a.name).localeCompare(b.title || b.name, undefined, { sensitivity: 'base' }));
        })();
        const layers = await gpLayerFetchPromise;
        if (requestId !== gpFetchRequestId) {
            return;
        }
        gpLayerCache = layers;
        availableGpLayers = layers;
        renderGpLayerChecklist(getFilteredGpLayers());
        updateGpLayerCount();
        setGpLayerLoadingState(false);
        document.getElementById('gpLayerSearch')?.focus();
    } catch (error) {
        if (requestId !== gpFetchRequestId) return;
        console.warn('Geoportal layer fetch failed:', error);
        gpLayerFetchPromise = null;
        setGpFetchFeedback('Could not load official Geoportal layers. Please check your connection and try again.', 'warning');
        setGpLayerChecklistEmpty('Unable to load official Geoportal layers.', { retry: true });
        setGpLayerLoadingState(false);
        document.getElementById('gpLayerSearch')?.focus();
    }
}

function getFilteredGpLayers() {
    const query = document.getElementById('gpLayerSearch')?.value.trim().toLocaleLowerCase() || '';
    return !query ? availableGpLayers : availableGpLayers.filter((layer) =>
        `${layer.title || ''} ${layer.name || ''}`.toLocaleLowerCase().includes(query)
    );
}

function updateGpLayerCount() {
    const filteredCount = getFilteredGpLayers().length;
    const hasSearch = Boolean(document.getElementById('gpLayerSearch')?.value.trim());
    setGpFetchFeedback(hasSearch
        ? `${filteredCount.toLocaleString()} matching layer${filteredCount === 1 ? '' : 's'}`
        : `${availableGpLayers.length.toLocaleString()} layers available`, 'success');
}

function handleGpLayerSearch() {
    const search = document.getElementById('gpLayerSearch');
    const clearButton = document.getElementById('gpLayerSearchClear');
    if (clearButton) clearButton.hidden = !search?.value;
    renderGpLayerChecklist(getFilteredGpLayers());
    updateGpLayerCount();
}

function scheduleGpLayerSearch() {
    const search = document.getElementById('gpLayerSearch');
    const clearButton = document.getElementById('gpLayerSearchClear');
    if (clearButton) clearButton.hidden = !search?.value;

    window.clearTimeout(gpSearchDebounceId);
    gpSearchDebounceId = window.setTimeout(handleGpLayerSearch, GP_SEARCH_DEBOUNCE_MS);
}

export function prepareGpLayerDialog() {
    const search = document.getElementById('gpLayerSearch');
    window.clearTimeout(gpSearchDebounceId);
    gpHighlightedLayerIndex = -1;
    if (search) search.value = '';
    if (gpLayerCache) {
        availableGpLayers = gpLayerCache;
        setGpLayerLoadingState(false);
        renderGpLayerChecklist(availableGpLayers);
        updateGpLayerCount();
        search?.focus();
        return;
    }
    fetchGpLayersFromForm();
}

export function initializeGpLayerForm() {
    const search = document.getElementById('gpLayerSearch');
    if (!search || !document.getElementById('gpLayerChecklist')) {
        return;
    }
    search.addEventListener('input', scheduleGpLayerSearch);
    search.addEventListener('keydown', handleGpLayerSearchKeydown);
    document.getElementById('gpLayerSearchClear')?.addEventListener('click', () => {
        search.value = '';
        window.clearTimeout(gpSearchDebounceId);
        handleGpLayerSearch();
        search.focus();
    });
}
