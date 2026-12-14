import shp from 'shpjs';
import { iter } from 'but-unzip';
import ol from '../lib/ol.js';
import { geojsonToOpenLayers } from '../utils/geo.js';
import { hasValidGeojsonCoordinates, normalizeDeclaredGeojson } from './vector-crs.js';

export async function readShapefile(file) {
    const arrayBuffer = await file.arrayBuffer();
    const sourceCrs = await detectShapefileZipCrs(arrayBuffer);
    const raw = await shp(arrayBuffer);

    return { raw, sourceCrs };
}

export async function readGeoJSON(file) {
    const text = await file.text();
    try {
        return JSON.parse(text);
    } catch {
        throw new Error('The selected file is not valid JSON.');
    }
}

export async function readKml(file) {
    return parseKml(await file.text());
}

function parseKml(source, options) {
    const format = new ol.format.KML(options);
    const features = format.readFeatures(source, {
        dataProjection: 'EPSG:4326',
        featureProjection: 'EPSG:3857'
    });

    return new ol.format.GeoJSON().writeFeaturesObject(features, {
        dataProjection: 'EPSG:4326',
        featureProjection: 'EPSG:3857'
    });
}

export function parseExternalKmlDataset(source) {
    return prepareKmlDataset(parseKml(source, { extractStyles: false }));
}

function prepareKmlDataset(raw) {
    return prepareVectorDataset(normalizeGeojson(raw), { sourceCrs: 'EPSG:4326', sourceCrsDetected: true });
}

function uniqueValues(values) {
    return [...new Set(values.filter(Boolean))];
}

function readZipTextEntries(arrayBuffer, extension) {
    const decoder = new TextDecoder();
    const entries = [];

    for (const entry of iter(new Uint8Array(arrayBuffer))) {
        if (!entry.filename.toLowerCase().endsWith(extension)) {
            continue;
        }

        entries.push(Promise.resolve(entry.read()).then((bytes) => ({
            filename: entry.filename,
            text: decoder.decode(bytes)
        })));
    }

    return Promise.all(entries);
}

function normalizeCrsText(value) {
    return String(value || '').trim().replace(/\s+/g, ' ');
}

function parseCrsFromText(value) {
    const text = normalizeCrsText(value);
    if (!text) {
        return null;
    }

    if (/PRS[_\s-]*1992|Philippine Reference System 1992/i.test(text)) {
        const epsgMatch = text.match(/AUTHORITY\s*\[\s*["']EPSG["']\s*,\s*["']?(\d+)["']?\s*\]/i)
            || text.match(/EPSG[:"'\s,]+(\d{3,6})/i);
        return epsgMatch ? `PRS92 (EPSG:${epsgMatch[1]})` : 'PRS92';
    }

    const authorityMatch = text.match(/AUTHORITY\s*\[\s*["']EPSG["']\s*,\s*["']?(\d+)["']?\s*\]/i);
    if (authorityMatch) {
        return `EPSG:${authorityMatch[1]}`;
    }

    const epsgMatch = text.match(/EPSG[:"'\s,]+(\d{3,6})/i);
    if (epsgMatch) {
        return `EPSG:${epsgMatch[1]}`;
    }

    const nameMatch = text.match(/^(?:GEOGCS|PROJCS)\s*\[\s*["']([^"']+)["']/i);
    return nameMatch ? nameMatch[1] : null;
}

function buildCrsMetadata(crsValues, fallback = 'Unknown CRS') {
    const uniqueCrs = uniqueValues(crsValues);

    if (uniqueCrs.length === 1) {
        return {
            sourceCrs: uniqueCrs[0],
            sourceCrsDetected: uniqueCrs[0] !== 'Unknown CRS'
        };
    }

    if (uniqueCrs.length > 1) {
        return {
            sourceCrs: `Multiple CRS (${uniqueCrs.join(', ')})`,
            sourceCrsDetected: true
        };
    }

    return {
        sourceCrs: fallback,
        sourceCrsDetected: fallback !== 'Unknown CRS'
    };
}

async function detectShapefileZipCrs(arrayBuffer) {
    const prjEntries = await readZipTextEntries(arrayBuffer, '.prj');
    return buildCrsMetadata(prjEntries.map((entry) => parseCrsFromText(entry.text)));
}

function detectGeojsonCrs(geojson) {
    const crs = geojson?.crs;
    const crsText = crs?.properties?.name || crs?.properties?.href || crs?.name || '';
    const parsedCrs = parseCrsFromText(crsText);

    return {
        sourceCrs: parsedCrs || 'EPSG:4326',
        sourceCrsDetected: Boolean(parsedCrs) || geojson?.type === 'FeatureCollection' || geojson?.type === 'Feature'
    };
}

function parseCsvLine(line) {
    const values = [];
    let current = '';
    let inQuotes = false;

    for (let index = 0; index < line.length; index += 1) {
        const char = line[index];
        const nextChar = line[index + 1];

        if (char === '"') {
            if (inQuotes && nextChar === '"') {
                current += '"';
                index += 1;
            } else {
                inQuotes = !inQuotes;
            }
            continue;
        }

        if (char === ',' && !inQuotes) {
            values.push(current.trim());
            current = '';
            continue;
        }

        current += char;
    }

    values.push(current.trim());
    return values;
}

function getCoordinateHeader(headers, aliases) {
    return headers.find((header) => aliases.includes(header.trim().toLowerCase())) || null;
}

export async function readCsv(file) {
    const text = await file.text();
    const lines = text
        .split(/\r?\n/)
        .map((line, index) => ({ line: line.trim(), number: index + 1 }))
        .filter(({ line }) => line);

    if (lines.length < 2) {
        throw new Error('CSV must include a header row and at least one data row');
    }

    const headers = parseCsvLine(lines[0].line);
    const latitudeHeader = getCoordinateHeader(headers, ['latitude', 'lat', 'y', 'ycoord', 'y_coord']);
    const longitudeHeader = getCoordinateHeader(headers, ['longitude', 'lon', 'lng', 'long', 'x', 'xcoord', 'x_coord']);

    if (!latitudeHeader || !longitudeHeader) {
        throw new Error('CSV must include latitude/longitude columns');
    }

    const latitudeIndex = headers.indexOf(latitudeHeader);
    const longitudeIndex = headers.indexOf(longitudeHeader);
    const invalidRows = [];
    const decimalDegrees = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
    const features = lines.slice(1).flatMap(({ line, number }) => {
        const values = parseCsvLine(line);
        const latitudeText = values[latitudeIndex]?.trim() ?? '';
        const longitudeText = values[longitudeIndex]?.trim() ?? '';
        const latitude = decimalDegrees.test(latitudeText) ? Number(latitudeText) : NaN;
        const longitude = decimalDegrees.test(longitudeText) ? Number(longitudeText) : NaN;

        let reason = '';
        if (!latitudeText || !longitudeText) reason = 'empty latitude or longitude';
        else if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) reason = 'non-numeric latitude or longitude';
        else if (latitude < -90 || latitude > 90) reason = 'latitude outside -90 to 90';
        else if (longitude < -180 || longitude > 180) reason = 'longitude outside -180 to 180';
        if (reason) {
            invalidRows.push({ row: number, reason });
            return [];
        }

        const properties = headers.reduce((result, header, index) => {
            result[header] = values[index] ?? '';
            return result;
        }, {});

        return [{
            type: 'Feature',
            geometry: {
                type: 'Point',
                coordinates: [longitude, latitude]
            },
            properties
        }];
    });

    if (!features.length) {
        const rowDetails = invalidRows.map(({ row, reason }) => `row ${row}: ${reason}`).join('; ');
        const error = new Error(`CSV contains no valid coordinates. Check that latitude and longitude are numeric WGS 84 decimal degrees within their valid ranges.${rowDetails ? ` Invalid ${rowDetails}.` : ''}`);
        error.invalidRows = invalidRows;
        throw error;
    }

    return {
        type: 'FeatureCollection',
        features,
        invalidRows
    };
}

/**
 * shpjs can return either a single FeatureCollection or an array of them
 * (one per .shp file inside the zip). Normalize to a single FeatureCollection
 * so the rest of the app always works with one consistent shape.
 */
function normalizeGeojson(raw) {
    if (Array.isArray(raw)) {
        // Merge all FeatureCollections into one
        const allFeatures = raw.flatMap((fc) => (fc?.features ?? []));
        return { type: 'FeatureCollection', features: allFeatures };
    }
    // Already a FeatureCollection
    return raw;
}

export function parseGeoJSONDataset(raw) {
    const isCollection = (value) => value?.type === 'FeatureCollection' && Array.isArray(value.features);
    let geojson = raw;
    if (Array.isArray(raw) ? raw.every(isCollection) : isCollection(raw)) {
        geojson = normalizeGeojson(raw);
    } else if (raw?.type === 'Feature' || hasValidGeojsonCoordinates(raw)) {
        geojson = {
            type: 'FeatureCollection',
            features: [raw.type === 'Feature' ? raw : { type: 'Feature', geometry: raw, properties: {} }]
        };
    } else {
        throw new Error('Select a GeoJSON file or a JSON file created with Save Features.');
    }
    if (!geojson.features.every(feature => feature?.type === 'Feature'
        && (feature.geometry === null || hasValidGeojsonCoordinates(feature.geometry)))) {
        throw new Error('The GeoJSON contains an invalid feature or geometry.');
    }

    const sourceCrsMetadata = detectGeojsonCrs(raw);
    sourceCrsMetadata.sourceCrs = normalizeDeclaredGeojson(raw);
    const dataset = prepareVectorDataset(geojson, sourceCrsMetadata);
    if (dataset.features.length !== geojson.features.length) {
        throw new Error('The GeoJSON contains features that could not be read.');
    }
    return dataset;
}

function prepareVectorDataset(geojson, sourceCrsMetadata) {
    return {
        geojson,
        features: geojsonToOpenLayers(geojson),
        sourceCrs: sourceCrsMetadata?.sourceCrs || 'Unknown CRS',
        sourceCrsDetected: Boolean(sourceCrsMetadata?.sourceCrsDetected),
        normalizedCrs: 'EPSG:4326',
        mapCrs: 'EPSG:3857'
    };
}

export async function parseUploadFile(layerData) {
    let raw;
    let sourceCrsMetadata;
    switch (layerData.type) {
    case 'shapefile':
        ({ raw, sourceCrs: sourceCrsMetadata } = await readShapefile(layerData.file));
        break;
    case 'geojson':
        return parseGeoJSONDataset(await readGeoJSON(layerData.file));
    case 'kml':
        return prepareKmlDataset(await readKml(layerData.file));
    case 'csv':
        raw = await readCsv(layerData.file);
        sourceCrsMetadata = { sourceCrs: 'EPSG:4326', sourceCrsDetected: true };
        return { ...prepareVectorDataset(raw, sourceCrsMetadata), invalidRows: raw.invalidRows };
    default:
        throw new Error(`Unsupported upload type: ${layerData.type}`);
    }

    return prepareVectorDataset(normalizeGeojson(raw), sourceCrsMetadata);
}
