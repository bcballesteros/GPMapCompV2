import { GeoTiffError } from './geotiff-errors.js';

export const prs92Utm51n = Object.freeze({
    code: 'PRS92:UTM51N',
    label: 'PRS92 / UTM Zone 51N',
    // EPSG:15708 uses coordinate-frame rotations. proj4's towgs84 uses
    // position-vector rotations, so the three rotation signs are reversed.
    definition: '+proj=utm +zone=51 +ellps=clrk66 +towgs84=-127.62,-67.24,-47.04,-3.068,4.903,1.578,-1.06 +units=m +no_defs',
    area: Object.freeze([116.04, 3, 129.95, 22.18])
});

const userDefined = 32767;
const utm51nParameters = {
    ProjNatOriginLongGeoKey: [123, 1e-9],
    ProjNatOriginLatGeoKey: [0, 1e-9],
    ProjFalseEastingGeoKey: [500000, 1e-5],
    ProjFalseNorthingGeoKey: [0, 1e-5],
    ProjScaleAtNatOriginGeoKey: [0.9996, 1e-10]
};

const projectedKeys = new Set([
    'ProjectedCSTypeGeoKey', 'ProjectionGeoKey', 'ProjCoordTransGeoKey',
    'ProjLinearUnitsGeoKey', 'ProjLinearUnitSizeGeoKey', ...Object.keys(utm51nParameters)
]);

const matchesNumber = (value, expected, tolerance) =>
    Number.isFinite(value) && Math.abs(value - expected) <= tolerance;

function optionalKeysMatch(keys, expected) {
    return Object.entries(expected).every(([key, value]) => keys[key] === undefined || keys[key] === value);
}

function resolvePrs92(keys) {
    const hasConversion = keys.ProjectionGeoKey === 16051;
    const parametersMatch = Object.entries(utm51nParameters).every(([key, [value, tolerance]]) =>
        hasConversion && keys[key] === undefined || matchesNumber(keys[key], value, tolerance));
    const optionalNumbers = {
        GeogAngularUnitSizeGeoKey: [Math.PI / 180, 1e-12],
        GeogLinearUnitSizeGeoKey: [1, 1e-12],
        GeogSemiMajorAxisGeoKey: [6378206.4, 1e-5],
        GeogSemiMinorAxisGeoKey: [6356583.8, 1e-5],
        GeogInvFlatteningGeoKey: [294.9786982, 1e-6],
        GeogPrimeMeridianLongGeoKey: [0, 1e-10],
        ProjLinearUnitSizeGeoKey: [1, 1e-12]
    };
    const geographic = keys.GeographicTypeGeoKey;
    const hasPrs92Datum = geographic === 4683 ||
        (geographic === undefined || geographic === userDefined) && keys.GeogGeodeticDatumGeoKey === 6683;
    if (!hasPrs92Datum || keys.GTModelTypeGeoKey !== 1 || keys.ProjectedCSTypeGeoKey !== userDefined ||
        keys.GeogEllipsoidGeoKey !== 7008 || keys.GeogAngularUnitsGeoKey !== 9102 || keys.ProjLinearUnitsGeoKey !== 9001 ||
        (!hasConversion && (![undefined, userDefined].includes(keys.ProjectionGeoKey) || keys.ProjCoordTransGeoKey !== 1)) ||
        !parametersMatch || keys.GeogTOWGS84GeoKey !== undefined ||
        !optionalKeysMatch(keys, { GeogGeodeticDatumGeoKey: 6683, GeogPrimeMeridianGeoKey: 8901,
            GeogLinearUnitsGeoKey: 9001, GeogAzimuthUnitsGeoKey: 9102, ProjCoordTransGeoKey: 1 }) ||
        !Object.entries(optionalNumbers).every(([key, [value, tolerance]]) =>
            keys[key] === undefined || matchesNumber(keys[key], value, tolerance)) ||
        Object.keys(keys).some(key => key.startsWith('Proj') && !projectedKeys.has(key))) {
        throw new GeoTiffError('crs', 'The raster declares PRS92, but its GeoKeys do not establish PRS92 / UTM Zone 51N. Check the datum, projection and units in a GIS, or reproject with a verified datum transformation.');
    }
    return prs92Utm51n;
}

export function readRasterCrs(image) {
    const directory = image.fileDirectory.getValue('GeoKeyDirectory');
    if (!directory) throw new GeoTiffError('crs', 'The raster has no embedded CRS. Re-export it in a GIS with a supported CRS.');
    const keyCount = directory[3];
    const end = 4 + keyCount * 4;
    const ids = new Set();
    if (directory[0] !== 1 || directory[1] !== 1 || !(end <= directory.length)) {
        throw new GeoTiffError('crs', 'The embedded GeoKey directory is invalid. Re-export with a supported CRS in a GIS.');
    }
    for (let i = 4; i < end; i += 4) {
        if (ids.has(directory[i])) {
            throw new GeoTiffError('crs', 'The embedded GeoKey directory contains duplicate keys. Re-export with a supported CRS in a GIS.');
        }
        ids.add(directory[i]);
    }

    let keys;
    try {
        keys = image.getGeoKeys();
    } catch (cause) {
        throw new GeoTiffError('crs', 'The embedded GeoKeys could not be read. Re-export with a supported CRS in a GIS.', { cause });
    }
    if ((keys.GTRasterTypeGeoKey ?? 1) !== 1) {
        throw new GeoTiffError('format', 'Re-export with pixel-is-area georeferencing.');
    }
    if (Object.keys(keys).some(key => key.startsWith('Vertical'))) {
        throw new GeoTiffError('crs', 'The raster declares a vertical CRS. Re-export with a supported horizontal CRS in a GIS.');
    }
    if (keys.GeographicTypeGeoKey === 4683 || keys.GeogGeodeticDatumGeoKey === 6683) return resolvePrs92(keys);

    const geographic = keys.GTModelTypeGeoKey === 2;
    const projected = keys.GTModelTypeGeoKey === 1;
    const epsg = geographic ? keys.GeographicTypeGeoKey : keys.ProjectedCSTypeGeoKey;
    const utm = Number.isInteger(epsg) && (epsg >= 32601 && epsg <= 32660 || epsg >= 32701 && epsg <= 32760);
    if (!(geographic && epsg === 4326 || projected && (epsg === 3857 || utm)) ||
        !optionalKeysMatch(keys, { GeographicTypeGeoKey: 4326, GeogAngularUnitsGeoKey: 9102, ProjLinearUnitsGeoKey: 9001,
            GeogGeodeticDatumGeoKey: 6326, GeogEllipsoidGeoKey: 7030, GeogPrimeMeridianGeoKey: 8901, GeogPrimeMeridianLongGeoKey: 0 }) ||
        geographic && keys.ProjectedCSTypeGeoKey !== undefined) {
        throw new GeoTiffError('crs', 'The CRS keys are missing, conflicting, or unsupported. In a GIS, reproject to EPSG:4326, EPSG:3857, or WGS 84 UTM and embed the CRS.');
    }
    const code = `EPSG:${epsg}`;
    return { code, label: code };
}
