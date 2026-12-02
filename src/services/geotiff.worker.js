import { openGeoTiff, openRemoteCog, readGeoTiffTile } from './geotiff-reader.js';
import { describeReaderError, GeoTiffError, workerRetry } from './geotiff-errors.js';
import { readPreparedGeoTiffTile } from './geotiff-strip-pyramid.js';

let levels;
let preparePyramid;
let activeTile;
self.onmessageerror = () => {
    // A deserialization failure has no usable request ID.
    self.postMessage({ type: 'messageerror' });
};
self.onmessage = async ({ data: { id, file, remoteUrl, policy, prepare, z, x, y, width, height, cancel } }) => {
    if (cancel) {
        if (activeTile?.id === cancel) activeTile.controller.abort();
        return;
    }
    try {
        if (file || remoteUrl) {
            const raster = file ? await openGeoTiff(file, policy) : await openRemoteCog(remoteUrl, policy);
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
        const controller = new AbortController();
        activeTile = { id, controller };
        const value = level.tiles ? await readPreparedGeoTiffTile(level, x, y) : await readGeoTiffTile(level, x, y, width, height, controller.signal);
        self.postMessage({ id, value }, [value.buffer]);
    } catch (error) {
        const { code, detail } = error instanceof GeoTiffError ? error : new GeoTiffError('worker', workerRetry);
        const diagnostic = ['worker', 'module', 'file'].includes(code) ? describeReaderError(error.cause ?? error) : undefined;
        self.postMessage({ id, error: { code, detail }, diagnostic });
    } finally {
        if (activeTile?.id === id) activeTile = null;
    }
};
self.postMessage({ type: 'ready' });
