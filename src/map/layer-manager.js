import { createEmpty, extend } from 'ol/extent.js';
import { ensurePolygonSymbology, invalidatePolygonSymbology, getPolygonLegendDescriptors } from './polygon-symbology.js';
import { eligibleOverlays, insertOrderedOverlay, prepareOrderedBasemap } from './overlay-order.js';
import { invalidateSymbology } from './symbology-common.js';
import { isImportedVectorStyle, getImportedVectorLegendDescriptors } from './vector-sld-symbology.js';
import { DEFAULT_LAYER_COLOR, DEFAULT_LINE_STROKE_WIDTH, DEFAULT_POLYGON_STROKE_WIDTH, DEFAULT_POINT_SIZE, DEFAULT_VECTOR_OPACITY, ANNOTATION_LAYER_ID } from '../config/constants.js';
import { DEFAULT_VIEW_PADDING } from '../config/defaults.js';
import { getGeoTiffPolicy, rasterVisibilityLimitMessage } from '../services/geotiff-policy.js';
import ol from '../lib/ol.js';
import { createBasemapLayer } from '../config/basemaps.js';
import { getLayerRecord, getMap, getState, removeLayerRecord, setActiveBasemap, setCurrentLayerName, setLayerRecord } from '../state/store.js';
import { createAnnotationStyle, createManagedFeatureStyles, generatePresetMarkerSvg, normalizeSvgDataUrl, getAvailableLabelFields, pickDefaultLabelField } from './style-factory.js';

export function findLayerNameByLayer(targetLayer) {
    const uploadedLayers = getState().uploadedLayers;
    return Object.keys(uploadedLayers).find((name) => uploadedLayers[name].layer === targetLayer) || null;
}

function isPointGeometryType(type) {
    return type === 'Point' || type === 'MultiPoint';
}

function isLineGeometryType(type) {
    return type === 'LineString' || type === 'MultiLineString';
}

function isPolygonGeometryType(type) {
    return type === 'Polygon' || type === 'MultiPolygon';
}

function getLayerGeometryType(geojson) {
    const geometryTypes = (geojson?.features || [])
        .map((feature) => feature?.geometry?.type)
        .filter(Boolean);

    if (geometryTypes.length === 0) {
        return 'Unknown';
    }

    const uniqueTypes = [...new Set(geometryTypes)];
    return uniqueTypes.length === 1 ? uniqueTypes[0] : 'Mixed';
}

function isPointLayer(geojson) {
    const geometryTypes = (geojson?.features || [])
        .map((feature) => feature?.geometry?.type)
        .filter(Boolean);

    return geometryTypes.length > 0 && geometryTypes.every(isPointGeometryType);
}

function isLineLayer(geojson) {
    const geometryTypes = (geojson?.features || [])
        .map((feature) => feature?.geometry?.type)
        .filter(Boolean);

    return geometryTypes.length > 0 && geometryTypes.every(isLineGeometryType);
}

function isPolygonLayer(geojson) {
    const geometryTypes = (geojson?.features || [])
        .map((feature) => feature?.geometry?.type)
        .filter(Boolean);

    return geometryTypes.length > 0 && geometryTypes.every(isPolygonGeometryType);
}

export function addVectorLayer(layerName, layerColor, geojson, features, metadata = {}) {
    const source = new ol.source.Vector({ features });
    const layerRecord = {
        source,
        layer: null,
        geojson,
        features,
        color: layerColor,
        opacity: DEFAULT_VECTOR_OPACITY,
        pointSize: DEFAULT_POINT_SIZE,
        svgMarkerDataUrl: null,
        svgMarkerGallery: [],
        activeSvgMarkerIndex: 0,
        markerPresetType: null,
        markerStrokeColor: layerColor,
        markerStrokeWidth: 1,
        markerStrokeEnabled: false,
        lineStrokeWidth: DEFAULT_LINE_STROKE_WIDTH,
        polygonFillColor: layerColor,
        polygonStrokeColor: layerColor,
        polygonStrokeWidth: DEFAULT_POLYGON_STROKE_WIDTH,
        geometryType: getLayerGeometryType(geojson),
        isPointLayer: isPointLayer(geojson),
        isLineLayer: isLineLayer(geojson),
        isPolygonLayer: isPolygonLayer(geojson),
        isWMS: false,
        layerExtent: null,
        layerExtentProjection: '',
        zoomUnavailableReason: '',
        sourceCrs: metadata.sourceCrs || 'Unknown CRS',
        sourceCrsDetected: Boolean(metadata.sourceCrsDetected),
        sourceFormat: metadata.sourceFormat || '',
        sourceFileName: metadata.sourceFileName || '',
        sourceTableName: metadata.tableName || '',
        sourceSrsId: metadata.sourceSrsId ?? null,
        sourceCrsDefinition: metadata.sourceCrsDefinition || '',
        normalizedCrs: metadata.normalizedCrs || 'EPSG:4326',
        mapCrs: metadata.mapCrs || 'EPSG:3857',
        labelsVisible: false,
        labelField: pickDefaultLabelField(features)
    };
    if (layerRecord.isPolygonLayer) ensurePolygonSymbology(layerRecord);
    const layer = new ol.layer.Vector({
        source,
        style: (feature) => createManagedFeatureStyles(layerRecord, feature)
    });
    layerRecord.layer = layer;

    const map = getMap();
    const previousRecord = getLayerRecord(layerName);
    const previousName = getState().currentLayerName;
    try {
        map.addLayer(layer);
        setLayerRecord(layerName, layerRecord);
        insertOrderedOverlay(map, eligibleOverlays(getState().uploadedLayers), layer);
        setCurrentLayerName(layerName);
    } catch (error) {
        map.removeLayer(layer);
        if (previousRecord) setLayerRecord(layerName, previousRecord);
        else removeLayerRecord(layerName);
        setCurrentLayerName(previousName);
        layer.dispose();
        source.dispose();
        throw error;
    }

    return getLayerRecord(layerName);
}

export function addWmsLayer(layerName, source, layer, metadata = {}) {
    getMap().addLayer(layer);
    setLayerRecord(layerName, {
        source,
        layer,
        geojson: null,
        features: [],
        color: DEFAULT_LAYER_COLOR,
        opacity: DEFAULT_VECTOR_OPACITY,
        geometryType: 'WMS',
        isWMS: true,
        isGP: Boolean(metadata.isGP),
        layerExtent: Array.isArray(metadata.layerExtent) ? metadata.layerExtent : null,
        layerExtentProjection: metadata.layerExtentProjection || '',
        zoomUnavailableReason: metadata.zoomUnavailableReason || '',
        sourceCrs: metadata.sourceCrs || 'Unknown CRS',
        sourceCrsDetected: Boolean(metadata.sourceCrsDetected),
        wmsUrl: metadata.wmsUrl || '',
        wmsLayerName: metadata.wmsLayerName || '',
        gpUrl: metadata.gpUrl || '',
        gpLayerName: metadata.gpLayerName || '',
        gpLayerType: metadata.gpLayerType || '',
        gpTileUrl: metadata.gpTileUrl || '',
        displayName: metadata.displayName || layerName
    });
    insertOrderedOverlay(getMap(), eligibleOverlays(getState().uploadedLayers), layer);
    setCurrentLayerName(layerName);

    return getLayerRecord(layerName);
}

export function canShowRasterLayer() {
    const visible = Object.values(getState().uploadedLayers)
        .filter(record => record.isRaster && record.layer.getVisible()).length;
    return visible < getGeoTiffPolicy().visibleLayers;
}

export function addRasterLayer(layerName, layer, { metadata, sourceFileName, remote, policy }) {
    if (!canShowRasterLayer()) throw new Error(rasterVisibilityLimitMessage(policy));
    const record = {
        layer, source: layer.getSource(), isRaster: true, opacity: 1,
        sourceFormat: remote ? 'remote-cog' : 'geotiff', sourceFileName, sourceCrs: metadata.crsLabel,
        layerExtent: metadata.extent, layerExtentProjection: metadata.projectionCode
    };
    const map = getMap();
    const previousName = getState().currentLayerName;
    layer.set('name', layerName);
    try {
        map.addLayer(layer);
        setLayerRecord(layerName, record);
        insertOrderedOverlay(map, eligibleOverlays(getState().uploadedLayers), layer, { establish: true });
        setCurrentLayerName(layerName);
    } catch (error) {
        map.removeLayer(layer);
        removeLayerRecord(layerName);
        setCurrentLayerName(previousName);
        throw error;
    }
    return record;
}

function normalizeExtent(extent, allowDegenerate = false) {
    if (!Array.isArray(extent) || extent.length !== 4) {
        return null;
    }

    const normalized = extent.map((value) => Number(value));
    if (!normalized.every(Number.isFinite)) {
        return null;
    }

    const [minX, minY, maxX, maxY] = normalized;
    if (allowDegenerate ? minX > maxX || minY > maxY : minX >= maxX || minY >= maxY) {
        return null;
    }

    return normalized;
}

function normalizeProjectionCode(code) {
    const value = String(code || '').trim().toUpperCase();
    if (!value) {
        return '';
    }

    if (value.includes('CRS:84') || value.includes('OGC:1.3:CRS84')) {
        return 'EPSG:4326';
    }

    if (value.includes('EPSG:4326')) {
        return 'EPSG:4326';
    }

    if (value.includes('EPSG:3857') || value.includes('EPSG:900913')) {
        return 'EPSG:3857';
    }

    return value;
}

function getStoredRecordExtent(record) {
    const storedExtent = normalizeExtent(record?.layerExtent);
    if (!storedExtent) {
        return null;
    }

    const mapProjection = getMap()?.getView?.()?.getProjection?.()?.getCode?.() || 'EPSG:3857';
    const sourceProjection = normalizeProjectionCode(record?.layerExtentProjection) || mapProjection;
    if (sourceProjection === mapProjection) {
        return storedExtent;
    }

    try {
        return normalizeExtent(ol.proj.transformExtent(storedExtent, sourceProjection, mapProjection, record.isRaster ? 8 : undefined));
    } catch {
        return null;
    }
}

export function getZoomExtent(target) {
    if (target?.source) {
        return getZoomExtent(target.source) || getStoredRecordExtent(target);
    }

    if (typeof target?.getExtent === 'function') {
        const sourceExtent = normalizeExtent(target.getExtent(), true);
        if (sourceExtent && !ol.extent.isEmpty(sourceExtent)) {
            return sourceExtent;
        }
    }

    return null;
}

export function canZoomToLayer(target) {
    return Boolean(getZoomExtent(target));
}

export function removeManagedLayer(layerName) {
    const record = getLayerRecord(layerName);
    if (!record) {
        return;
    }

    getMap().removeLayer(record.layer);
    if (record.isRaster) record.layer.dispose();
    invalidateSymbology(record);
    removeLayerRecord(layerName);
}

export function fitLayerToView(source) {
    fitMapExtent(getZoomExtent(source));
}

function fitMapExtent(extent, maxZoom) {
    if (!extent) return;
    getMap()?.getView()?.fit(extent, {
        padding: DEFAULT_VIEW_PADDING,
        duration: 800,
        maxZoom
    });
}

export function fitFeaturesToView(features) {
    const combined = createEmpty();
    for (const feature of features) {
        const extent = normalizeExtent(feature.getGeometry()?.getExtent(), true);
        if (extent) extend(combined, extent);
    }
    if (ol.extent.isEmpty(combined)) return;

    const [minX, minY, maxX, maxY] = combined;
    const pointExtent = minX === maxX && minY === maxY;
    fitMapExtent(combined, pointExtent ? 16 : undefined);
}

export function updateManagedLayerStyle(layerName, styleFactory) {
    const record = getLayerRecord(layerName);
    if (!record) {
        return;
    }

    if (record.isWMS || record.isRaster) {
        record.layer.setOpacity(record.opacity);
        return;
    }

    if (!styleFactory && typeof record.color !== 'string') {
        return;
    }

    if (record.isPolygonLayer) invalidatePolygonSymbology(record);
    else invalidateSymbology(record);
    record.layer.setStyle(styleFactory || ((feature) => createManagedFeatureStyles(record, feature)));
    record.layer.changed();
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('gpmap:layerstylechange', { detail: { layerName } }));
    }
}

export function getManagedLayerLegendDescriptors(layerName) {
    const record = getLayerRecord(layerName);
    if (!record || record.isWMS || record.isRaster) return [];
    if (isImportedVectorStyle(record)) return getImportedVectorLegendDescriptors(record, layerName);
    if (record.isPolygonLayer) {
        return getPolygonLegendDescriptors(record, layerName).map(entry => ({
            ...entry, geometryType: record.geometryType, symbolType: 'polygon'
        }));
    }

    // Only homogeneous, supported geometry layers receive one-symbol legends.
    // Mixed layers are deliberately omitted because one preview could mislead.
    if (record.isPointLayer) {
        let src;
        if (record.markerPresetType) {
            src = generatePresetMarkerSvg(record.markerPresetType, record.color,
                record.markerStrokeEnabled ? record.markerStrokeColor : null,
                record.markerStrokeEnabled ? record.markerStrokeWidth : 0);
        } else if (record.svgMarkerDataUrl) {
            src = normalizeSvgDataUrl(record.svgMarkerDataUrl);
        } else {
            src = generatePresetMarkerSvg('circle', record.color,
                record.markerStrokeEnabled ? record.markerStrokeColor : null,
                record.markerStrokeEnabled ? record.markerStrokeWidth : 0);
        }
        return [{ layerIdentity: layerName, geometryType: record.geometryType, id: 'layer', label: layerName,
            order: 0, opacity: record.opacity, symbolType: 'point',
            symbol: { type: 'point', src, size: record.pointSize, opacity: record.opacity } }];
    }
    if (record.isLineLayer) {
        return [{ layerIdentity: layerName, geometryType: record.geometryType, id: 'layer', label: layerName,
            order: 0, opacity: record.opacity, symbolType: 'line',
            symbol: { type: 'line', color: record.color, width: record.lineStrokeWidth, opacity: record.opacity } }];
    }
    return [];
}

/**
 * Gets the non-system attribute fields that can be offered as label fields for
 * a managed vector layer.
 */
export function getManagedLayerLabelFields(layerName) {
    const record = getLayerRecord(layerName);
    if (!record || record.isWMS || record.isRaster) {
        return [];
    }

    return getAvailableLabelFields(record.features);
}

/**
 * Changes a vector layer's label field and reapplies its managed style.
 * Pass null (or an empty string) to clear the selected field.
 *
 * @returns {boolean} True when the field was applied.
 */
export function setManagedLayerLabelField(layerName, labelField) {
    const record = getLayerRecord(layerName);
    if (!record || record.isWMS || record.isRaster) {
        return false;
    }

    const normalizedField = typeof labelField === 'string' ? labelField.trim() : '';
    if (normalizedField && !getManagedLayerLabelFields(layerName).includes(normalizedField)) {
        return false;
    }

    record.labelField = normalizedField || null;
    updateManagedLayerStyle(layerName);
    return true;
}

export function ensureAnnotationLayer() {
    const existing = getLayerRecord(ANNOTATION_LAYER_ID);
    if (existing) {
        return existing;
    }

    const source = new ol.source.Vector();
    const layer = new ol.layer.Vector({
        source,
        style: createAnnotationStyle
    });

    getMap().addLayer(layer);
    setLayerRecord(ANNOTATION_LAYER_ID, { source, layer });

    return getLayerRecord(ANNOTATION_LAYER_ID);
}

export function changeBasemapLayer(basemapName) {
    const map = getMap();
    const basemapLayer = map.getLayers().item(0);

    if (basemapLayer) {
        map.removeLayer(basemapLayer);
    }

    map.getLayers().insertAt(0, prepareOrderedBasemap(map, createBasemapLayer(basemapName)));

    setActiveBasemap(basemapName);

    const basemapSelect = document.getElementById('basemapSelect');
    if (basemapSelect) {
        basemapSelect.value = basemapName;
        const selectedOption = basemapSelect.options[basemapSelect.selectedIndex];
        basemapSelect.title = selectedOption ? selectedOption.text : '';
    }
}
