import { wrapX } from 'ol/extent.js';
import ol from '../lib/ol.js';
import { getMap } from '../state/store.js';
import { getFeatureSavingCollections, restoreFeatureSavingCollections } from '../tools/annotation-tool.js';
import { fitFeaturesToView } from '../map/layer-manager.js';

const LEGACY_FORMAT = 'GPMapCompV2.FeatureSave';
const GEOJSON_METADATA = 'gpmapcomp';
const SCHEMA_VERSION = 1;
const GEOMETRY_PROJECTION = 'EPSG:4326';
const SAVE_EXTENSION = '.geojson';

const DRAWING_GEOMETRIES = {
    point: 'Point',
    line: 'LineString',
    polygon: 'Polygon',
    freehand: 'LineString'
};

const MEASUREMENT_GEOMETRIES = {
    distance: 'LineString',
    area: 'Polygon'
};

function createPersistenceId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }

    return `feature-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function getFeatureId(feature) {
    let id = feature.get('gpmapPersistenceId');
    if (!id) {
        id = createPersistenceId();
        feature.set('gpmapPersistenceId', id);
    }
    return id;
}

function getMapProjectionCode() {
    return getMap()?.getView?.()?.getProjection?.()?.getCode?.() || 'EPSG:3857';
}

function geometryToGeoJson(geometry) {
    const projection = ol.proj.get(getMapProjectionCode());
    const extent = geometry.getExtent();
    // Shift repeated world copies as a unit to preserve the geometry's shape.
    const wrapped = wrapX(extent.slice(), projection);
    if (projection.canWrapX()) {
        const world = projection.getExtent();
        if (wrapped[0] < world[0] - 1e-7 || wrapped[2] > world[2] + 1e-7) {
            fail('Save features that cross the antimeridian as separate parts on each side.');
        }
    }
    const offset = wrapped[0] - extent[0];
    if (offset) {
        geometry = geometry.clone();
        geometry.translate(offset, 0);
    }
    return new ol.format.GeoJSON().writeGeometryObject(geometry, {
        dataProjection: GEOMETRY_PROJECTION,
        featureProjection: projection,
        rightHanded: true
    });
}

function makeSavableItem(category, feature, type) {
    return {
        id: getFeatureId(feature),
        category,
        type,
        feature
    };
}

/**
 * Lists selectable items with their live OpenLayers features.
 */
export function getSavableFeatureItems() {
    const collections = getFeatureSavingCollections();
    return [
        ...collections.annotations.map((feature) => makeSavableItem('annotations', feature, 'text')),
        ...collections.drawings.map((feature) => makeSavableItem('drawings', feature, feature.get('drawingType'))),
        ...collections.measurements.map((feature) => makeSavableItem('measurements', feature, feature.get('measurementType')))
    ];
}

function selectedItemIds(selection) {
    if (!selection) {
        return null;
    }

    if (selection instanceof Set) {
        return selection;
    }

    if (Array.isArray(selection)) {
        return new Set(selection.map((entry) => typeof entry === 'string' ? entry : entry?.id).filter(Boolean));
    }

    if (selection.itemIds instanceof Set) {
        return selection.itemIds;
    }

    if (Array.isArray(selection.itemIds)) {
        return new Set(selection.itemIds);
    }

    return null;
}

function serializeFeature({ id, category, type, feature }) {
    const record = {
        type: 'Feature',
        id,
        geometry: geometryToGeoJson(feature.getGeometry()),
        properties: { category, kind: type }
    };
    if (category === 'annotations') {
        record.properties.text = feature.get('text');
        record[GEOJSON_METADATA] = {
            fontSize: feature.get('fontSize'),
            fontColor: feature.get('fontColor'),
            labelVisible: feature.get('annotationLabelHidden') !== true,
            pointVisible: feature.get('annotationPointVisible') !== false
        };
    }
    return record;
}

/** Creates a GeoJSON FeatureCollection containing the requested items. */
export function createFeatureSaveDocument(selection = null) {
    const includedIds = selectedItemIds(selection);
    const items = getSavableFeatureItems().filter((item) => !includedIds || includedIds.has(item.id));

    return validateFeatureSaveDocument({
        type: 'FeatureCollection',
        [GEOJSON_METADATA]: { schemaVersion: SCHEMA_VERSION },
        features: items.map(serializeFeature)
    });
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fail(message) {
    throw new Error(message);
}

function validateCoordinate(coordinate, path) {
    if (!Array.isArray(coordinate) || coordinate.length < 2 || coordinate.length > 3 || !coordinate.every(Number.isFinite)) {
        fail(`${path} must be a finite coordinate.`);
    }
    if (coordinate[0] < -180 || coordinate[0] > 180 || coordinate[1] < -90 || coordinate[1] > 90) {
        fail(`${path} is outside the EPSG:4326 coordinate range.`);
    }
}

function sameCoordinate(first, second) {
    return first.length === second.length && first.every((value, index) => value === second[index]);
}

function validateGeometry(geometry, expectedType, path) {
    if (!isPlainObject(geometry) || geometry.type !== expectedType) {
        fail(`${path} must be a ${expectedType} GeoJSON geometry.`);
    }

    const { coordinates } = geometry;
    if (expectedType === 'Point') {
        validateCoordinate(coordinates, `${path}.coordinates`);
        return;
    }

    if (expectedType === 'LineString') {
        if (!Array.isArray(coordinates) || coordinates.length < 2) {
            fail(`${path}.coordinates must contain at least two positions.`);
        }
        coordinates.forEach((coordinate, index) => validateCoordinate(coordinate, `${path}.coordinates[${index}]`));
        return;
    }

    if (!Array.isArray(coordinates) || coordinates.length === 0) {
        fail(`${path}.coordinates must contain at least one linear ring.`);
    }
    coordinates.forEach((ring, ringIndex) => {
        if (!Array.isArray(ring) || ring.length < 4) {
            fail(`${path}.coordinates[${ringIndex}] must contain at least four positions.`);
        }
        ring.forEach((coordinate, coordinateIndex) => validateCoordinate(coordinate, `${path}.coordinates[${ringIndex}][${coordinateIndex}]`));
        if (!sameCoordinate(ring[0], ring[ring.length - 1])) {
            fail(`${path}.coordinates[${ringIndex}] must be closed.`);
        }
    });
}

function validateId(value, path) {
    if (typeof value !== 'string' || value.trim() === '') {
        fail(`${path}.id must be a non-empty string.`);
    }
    return value;
}

function validateAnnotation(record, path, ids, legacy = false) {
    if (!isPlainObject(record) || record.type !== 'text') {
        fail(`${path} must be a text annotation record.`);
    }
    const id = validateId(record.id, path);
    if (ids.has(id)) fail(`${path}.id is duplicated.`);
    ids.add(id);
    validateGeometry(record.geometry, 'Point', `${path}.geometry`);
    if (!isPlainObject(record.properties)
        || typeof record.properties.text !== 'string' || record.properties.text.trim() === ''
        || !Number.isFinite(record.properties.fontSize)
        || (legacy && (record.properties.fontSize < 8 || record.properties.fontSize > 48))
        || typeof record.properties.fontColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(record.properties.fontColor)
        || typeof record.properties.labelVisible !== 'boolean'
        || typeof record.properties.pointVisible !== 'boolean') {
        fail(`${path}.properties is malformed.`);
    }
    if (!record.properties.labelVisible && !record.properties.pointVisible) {
        fail(`${path} cannot hide both its label and point.`);
    }
    return record;
}

function validateSimpleRecord(record, path, allowedTypes, ids) {
    if (!isPlainObject(record) || typeof record.type !== 'string' || !Object.hasOwn(allowedTypes, record.type)) {
        fail(`${path} has an unsupported type.`);
    }
    const id = validateId(record.id, path);
    if (ids.has(id)) fail(`${path}.id is duplicated.`);
    ids.add(id);
    validateGeometry(record.geometry, allowedTypes[record.type], `${path}.geometry`);
    return record;
}

function validateVersion(version) {
    if (version !== SCHEMA_VERSION) {
        fail(`Unsupported feature-save schema version: ${typeof version === 'number' ? version : 'missing or invalid'}.`);
    }
}

function decodeLegacyDocument(document) {
    if (document.application !== 'GPMapCompV2') fail('The legacy feature-save application is invalid.');
    validateVersion(document.schemaVersion);
    if (typeof document.savedAt !== 'string' || Number.isNaN(Date.parse(document.savedAt))) {
        fail('The save file timestamp is invalid.');
    }
    if (document.geometryProjection !== GEOMETRY_PROJECTION) {
        fail('The save file uses an unsupported geometry projection.');
    }
    for (const category of ['annotations', 'drawings', 'measurements']) {
        if (!Array.isArray(document[category])) fail(`${category} must be an array.`);
    }

    const ids = new Set();
    document.annotations.forEach((record, index) => validateAnnotation(record, `annotations[${index}]`, ids, true));
    document.drawings.forEach((record, index) => validateSimpleRecord(record, `drawings[${index}]`, DRAWING_GEOMETRIES, ids));
    document.measurements.forEach((record, index) => validateSimpleRecord(record, `measurements[${index}]`, MEASUREMENT_GEOMETRIES, ids));
    return document;
}

function hasGeoJSONMetadata(document) {
    return isPlainObject(document) && Object.hasOwn(document, GEOJSON_METADATA);
}

export function isFeatureSaveDocument(document) {
    return hasGeoJSONMetadata(document) || document?.format === LEGACY_FORMAT;
}

function decodeGeoJSONDocument(document) {
    if (document.type !== 'FeatureCollection' || !Array.isArray(document.features) || Object.hasOwn(document, 'crs')) {
        fail('A Map Composer GeoJSON file must be a WGS 84 FeatureCollection.');
    }
    const metadata = document[GEOJSON_METADATA];
    if (!isPlainObject(metadata)) fail('Map Composer GeoJSON metadata is malformed.');
    validateVersion(metadata.schemaVersion);

    const collections = { annotations: [], drawings: [], measurements: [] };
    const ids = new Set();
    document.features.forEach((feature, index) => {
        const path = `features[${index}]`;
        if (feature?.type !== 'Feature' || !isPlainObject(feature.properties)) {
            fail(`${path} must be a GeoJSON Feature with properties.`);
        }
        const { category, kind, text } = feature.properties;
        const record = { id: feature.id, type: kind, geometry: feature.geometry };
        switch (category) {
            case 'annotations': {
                const style = feature[GEOJSON_METADATA];
                if (!isPlainObject(style)) fail(`${path} is missing annotation metadata.`);
                const { fontSize, fontColor, labelVisible, pointVisible } = style;
                record.properties = { text, fontSize, fontColor, labelVisible, pointVisible };
                collections.annotations.push(validateAnnotation(record, path, ids));
                break;
            }
            case 'drawings':
                collections.drawings.push(validateSimpleRecord(record, path, DRAWING_GEOMETRIES, ids));
                break;
            case 'measurements':
                collections.measurements.push(validateSimpleRecord(record, path, MEASUREMENT_GEOMETRIES, ids));
                break;
            default:
                fail(`${path} has an unsupported feature category.`);
        }
    });
    return collections;
}

function decodeFeatureSaveDocument(document) {
    if (hasGeoJSONMetadata(document)) return decodeGeoJSONDocument(document);
    if (document?.format === LEGACY_FORMAT) return decodeLegacyDocument(document);
    fail('Select a file created with Map Composer Save Features.');
}

/** Validates a parsed document without changing map state. */
export function validateFeatureSaveDocument(document) {
    decodeFeatureSaveDocument(document);
    return document;
}

function readGeometry(geometry, path) {
    try {
        const restored = new ol.format.GeoJSON().readGeometry(geometry, {
            dataProjection: GEOMETRY_PROJECTION,
            featureProjection: getMapProjectionCode()
        });
        if (!restored) fail(`${path} could not be restored.`);
        return restored;
    } catch (error) {
        fail(`${path} could not be restored: ${error.message}`);
    }
}

function restoreAnnotation(record, index) {
    return new ol.Feature({
        geometry: readGeometry(record.geometry, `annotations[${index}].geometry`),
        gpmapPersistenceId: record.id,
        text: record.properties.text,
        fontSize: record.properties.fontSize,
        fontColor: record.properties.fontColor,
        isAnnotation: true,
        annotationLabelHidden: !record.properties.labelVisible,
        annotationPointVisible: record.properties.pointVisible
    });
}

function restoreSimpleFeature(record, index, category, propertyName) {
    return new ol.Feature({
        geometry: readGeometry(record.geometry, `${category}[${index}].geometry`),
        gpmapPersistenceId: record.id,
        [propertyName]: record.type
    });
}

/**
 * Validates and prepares every feature before merging it into the live map.
 * Existing items are never cleared or replaced.
 */
export function restoreFeatureSaveDocument(document) {
    const collections = decodeFeatureSaveDocument(document);
    // A load merges with the current map. Persistent IDs identify an item for
    // its whole lifetime, so an existing ID is a duplicate to skip, never an
    // occasion to generate a replacement ID.
    const itemsByCategory = getSavableFeatureItems().reduce((ids, item) => {
        ids[item.category].add(item.id);
        return ids;
    }, {
        annotations: new Set(),
        drawings: new Set(),
        measurements: new Set()
    });
    const restoreNewRecords = (records, category, restore) => {
        const existingIds = itemsByCategory[category];
        const newRecords = records.filter((record) => !existingIds.has(record.id));
        return {
            features: newRecords.map(restore),
            skipped: records.length - newRecords.length
        };
    };
    const annotations = restoreNewRecords(
        collections.annotations,
        'annotations',
        (record, index) => restoreAnnotation(record, index)
    );
    const drawings = restoreNewRecords(
        collections.drawings,
        'drawings',
        (record, index) => restoreSimpleFeature(record, index, 'drawings', 'drawingType')
    );
    const measurements = restoreNewRecords(
        collections.measurements,
        'measurements',
        (record, index) => restoreSimpleFeature(record, index, 'measurements', 'measurementType')
    );
    const restored = {
        annotations: annotations.features,
        drawings: drawings.features,
        measurements: measurements.features
    };

    restoreFeatureSavingCollections(restored);
    try {
        fitFeaturesToView([...restored.annotations, ...restored.drawings, ...restored.measurements]);
    } catch (error) {
        console.warn('Could not fit the map to the restored features:', error);
    }
    return {
        annotations: restored.annotations.length,
        drawings: restored.drawings.length,
        measurements: restored.measurements.length,
        skipped: annotations.skipped + drawings.skipped + measurements.skipped
    };
}

/** Reads and validates a user-selected feature-save file without restoring it. */
export async function readFeatureSaveFile(file) {
    if (!file || typeof file.text !== 'function') {
        fail('Select a Map Composer feature-save file first.');
    }

    let document;
    try {
        document = JSON.parse(await file.text());
    } catch {
        fail('The selected file is not valid JSON.');
    }
    return validateFeatureSaveDocument(document);
}

/** Reads, validates, then merge-restores a selected local save file. */
export async function loadFeatureSaveFile(file) {
    return restoreFeatureSaveDocument(await readFeatureSaveFile(file));
}

export function getDefaultFeatureSaveBasename(date = new Date()) {
    const pad = (value) => String(value).padStart(2, '0');
    const timestamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
    return `NAMRIA_GPMapComp_Features_${timestamp}`;
}

export function getFeatureSaveFilename(basename = getDefaultFeatureSaveBasename()) {
    const name = basename.trim().replace(/(?:\s*\.(?:geojson|json))+$/i, '').trimEnd();
    if (!name) fail('Enter a file name.');
    if (/[<>:"/\\|?*\u0000-\u001f\u007f]/u.test(name) || name.endsWith('.')) {
        fail('Use a file name without special characters or a trailing period.');
    }
    if (/^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i.test(name)) {
        fail('This file name is reserved. Enter a different name.');
    }
    const filename = name + SAVE_EXTENSION;
    if (new TextEncoder().encode(filename).length > 255) fail('Enter a shorter file name.');
    return filename;
}

/** Triggers a browser download; no browser storage or backend is used. */
export function downloadFeatureSaveFile(selection = null, filename = getFeatureSaveFilename()) {
    const document = createFeatureSaveDocument(selection);
    const blob = new Blob([JSON.stringify(document, null, 2)], { type: 'application/geo+json' });
    const url = URL.createObjectURL(blob);
    const link = window.document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    window.document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    return document;
}
