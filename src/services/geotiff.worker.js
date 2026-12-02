import { openGeoTiff, readGeoTiffTile } from './geotiff-reader.js';
import { describeReaderError, GeoTiffError, workerRetry } from './geotiff-errors.js';
import { readPreparedGeoTiffTile } from './geotiff-strip-pyramid.js';

let levels;
let preparePyramid;
self.onmessageerror = () => {
    // A deserialization failure has no usable request ID.
    self.postMessage({ type: 'messageerror' });
};
self.onmessage = async ({ data: { id, file, policy, prepare, z, x, y, width, height } }) => {
    try {
        if (file) {
            const raster = await openGeoTiff(file, policy);
            levels = raster.levels;
            preparePyramid = raster.prepare;
            self.postMessage({ id, value: raster.metadata });
            return;
        }
        if (prepare) {
            levels = await preparePyramid(progress => self.postMessage({ id, progress }));
            preparePyramid = null;
            self.postMessage({ id });
            return;
        }
        const level = levels[z];
        const value = level.tiles ? await readPreparedGeoTiffTile(level, x, y) : await readGeoTiffTile(level, x, y, width, height);
        self.postMessage({ id, value }, [value.buffer]);
    } catch (error) {
        const { code, detail } = error instanceof GeoTiffError ? error : new GeoTiffError('worker', workerRetry);
        const diagnostic = ['worker', 'module', 'file'].includes(code) ? describeReaderError(error.cause ?? error) : undefined;
        self.postMessage({ id, error: { code, detail }, diagnostic });
    }
};
self.postMessage({ type: 'ready' });
