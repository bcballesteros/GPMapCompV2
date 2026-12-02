import { isNonTouchDesktop } from './geopackage-file-policy.js';
import { GeoTiffError } from './geotiff-errors.js';

const MIB = 1024 * 1024;
// Opt in only for deployments with qualified workstation capacity. Vite
// replaces this build-time setting; unset or any value other than "true" is off.
const ALLOW_UNKNOWN_MEMORY_STRIP_PREPARATION = import.meta.env?.VITE_GEOTIFF_PREPARE_UNKNOWN_MEMORY === 'true';

export function getGeoTiffPolicy(device = globalThis.navigator, { allowUnknownMemoryStripPreparation = ALLOW_UNKNOWN_MEMORY_STRIP_PREPARATION } = {}) {
    const desktop = isNonTouchDesktop(device);
    const reportedMemory = device?.deviceMemory;
    const unknownMemoryFallback = allowUnknownMemoryStripPreparation && desktop && reportedMemory == null;
    return {
        fileMiB: desktop ? 512 : 128,
        prepareStrips: desktop && (reportedMemory >= 8 || unknownMemoryFallback),
        stripPreparationUnavailable: desktop && reportedMemory == null && !unknownMemoryFallback,
        axis: desktop ? 32768 : 16384,
        pixels: desktop ? 256000000 : 64000000,
        noOverviewPixels: desktop ? 32000000 : 16000000,
        noOverviewBytes: (desktop ? 128 : 64) * MIB,
        blockBytes: (desktop ? 4 : 2) * MIB,
        metadataBytes: (desktop ? 4 : 2) * MIB,
        frameTextureBytes: (desktop ? 64 : 32) * MIB,
        sourceCacheBytes: (desktop ? 24 : 8) * MIB,
        projectedBytes: (desktop ? 256 : 96) * MIB,
        liveProjectedReserve: (desktop ? 32 : 16) * MIB,
        reprojectionBatchBytes: (desktop ? 8 : 4) * MIB,
        surfaceBytes: (desktop ? 384 : 256) * MIB,
        directories: desktop ? 16 : 12,
        tileAxis: 512,
        overviewAxis: 1024,
        maxPixelAspect: 2,
        tileLoads: desktop ? 4 : 2,
        visibleLayers: desktop ? 2 : 1,
        // Each visible layer can also have an offscreen renderer. Entries
        // contain up to 512² RGBA bytes before OpenLayers reprojection overhead.
        cacheEntries: 16,
        frameEntries: desktop ? 256 : 128,
        queuedTiles: desktop ? 1024 : 512
    };
}

export function validateGeoTiffFile(file, policy) {
    if (!file || !/\.tiff?$/i.test(file.name)) throw new GeoTiffError('format', 'Choose a local .tif or .tiff file.');
    validateGeoTiffSize(file.size, policy);
}

export function validateGeoTiffSize(size, policy) {
    if (size > policy.fileMiB * MIB) {
        throw new GeoTiffError('limit', `This device allows GeoTIFF files up to ${policy.fileMiB} MiB. Clip the raster or export a smaller file in a GIS.`);
    }
    if (size < 8) throw new GeoTiffError('corrupt', 'The file is too short to contain a TIFF header. Obtain a fresh copy or re-export it from a GIS.');
}

export function rasterVisibilityLimitMessage(policy) {
    return `This device can display up to ${policy.visibleLayers} GeoTIFF ${policy.visibleLayers === 1 ? 'layer' : 'layers'} at once. Hide a GeoTIFF layer in the Layers panel first.`;
}
