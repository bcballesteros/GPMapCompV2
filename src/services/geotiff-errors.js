const labels = {
    format: 'Unsupported GeoTIFF format.',
    crs: 'Unsupported GeoTIFF CRS.',
    limit: 'GeoTIFF exceeds device limits.',
    corrupt: 'GeoTIFF data is damaged or incomplete.',
    startup: 'The GeoTIFF reader could not start.',
    module: 'A GeoTIFF reader module could not load.',
    file: 'The browser could not read the GeoTIFF file.',
    remote: 'The browser could not read the remote COG.',
    timeout: 'The GeoTIFF reader timed out.',
    protocol: 'The browser could not exchange data with the GeoTIFF reader.',
    worker: 'The GeoTIFF reader stopped unexpectedly.'
};

export const workerRetry = 'Reload the app and select the file again. If it keeps happening, check the browser console for reader diagnostics.';

export function describeReaderError(error) {
    if (!error || typeof error !== 'object') return String(error);
    return { name: error.name, message: error.message, stack: error.stack };
}

export class GeoTiffError extends Error {
    constructor(code, detail, options) {
        super(`${labels[code]} ${detail}`, options);
        this.code = code;
        this.detail = detail;
    }
}
