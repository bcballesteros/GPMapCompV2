const MIB = 1024 * 1024;
export const GEOPACKAGE_BASELINE_BYTES = 50 * MIB;
export const GEOPACKAGE_DESKTOP_BYTES = 500 * MIB;

// Restrict the higher cap to recognizable non-touch desktops. Browser identity
// is approximate and does not measure available memory.
export function isNonTouchDesktop(device = globalThis.navigator) {
    const hints = device?.userAgentData;
    const platform = hints?.platform || device?.platform || '';
    const desktop = /^(Windows|Win32|Win64|macOS|MacIntel|Linux(?: x86_64| i[36]86)?|Chrome OS)$/i.test(platform);
    const mobile = hints?.mobile === true || /Android|Mobile|Tablet|iPhone|iPad|iPod/i.test(device?.userAgent || '');
    return desktop && !mobile && device?.maxTouchPoints === 0;
}

export function getGeoPackageFileLimit(device) {
    return isNonTouchDesktop(device)
        ? GEOPACKAGE_DESKTOP_BYTES
        : GEOPACKAGE_BASELINE_BYTES;
}

export function formatGeoPackageFileLimit(bytes) {
    return `${bytes / MIB} MiB`;
}

// The worker receives the main-thread cap because touch capability is a window
// signal. Missing or unrecognized caps fall back to the baseline.
export function validateGeoPackageFile(file, requestedLimit) {
    const limit = requestedLimit === GEOPACKAGE_DESKTOP_BYTES ? GEOPACKAGE_DESKTOP_BYTES : GEOPACKAGE_BASELINE_BYTES;
    if (!file || !/\.gpkg$/i.test(file.name)) throw new Error('Select a GeoPackage (.gpkg) file.');
    if (file.size < 100) throw new Error('The GeoPackage is empty or too short to be a SQLite database.');
    if (file.size > limit) throw new Error(`GeoPackage files are limited to ${formatGeoPackageFileLimit(limit)}. Split the dataset in a GIS first.`);
}
