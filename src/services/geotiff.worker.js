import { openGeoTiff, readGeoTiffTile } from './geotiff-reader.js';
import { describeReaderError, GeoTiffError, workerRetry } from './geotiff-errors.js';

let levels;
self.onmessageerror = () => {
    // A deserialization failure has no usable request ID.
    self.postMessage({ type: 'messageerror' });
};
self.onmessage = async ({ data: { id, file, policy, z, x, y, width, height } }) => {
    try {
        if (file) {
            const raster = await openGeoTiff(file, policy);
            levels = raster.levels;
            self.postMessage({ id, value: raster.metadata });
            return;
        }
        const value = await readGeoTiffTile(levels[z], x, y, width, height);
        self.postMessage({ id, value }, [value.buffer]);
    } catch (error) {
        const { code, detail } = error instanceof GeoTiffError ? error : new GeoTiffError('worker', workerRetry);
        const diagnostic = ['worker', 'module', 'file'].includes(code) ? describeReaderError(error.cause ?? error) : undefined;
        self.postMessage({ id, error: { code, detail }, diagnostic });
    }
};
self.postMessage({ type: 'ready' });
