import { intersects } from 'ol/extent.js';
import { transformExtent } from 'ol/proj.js';

const rasters = new WeakMap();

export function registerRasterLayer(layer, raster) {
    rasters.set(layer, raster);
}

export function unregisterRasterLayer(layer) {
    rasters.delete(layer);
}

export function cloneRasterLayer(layer, options, scope) {
    return rasters.get(layer)?.clone(options, scope);
}

export function isRasterLayer(layer) {
    return rasters.has(layer);
}

export function rasterIntersectsView(layer, view, size) {
    const { extent, projection } = rasters.get(layer);
    const mapExtent = transformExtent(extent, projection, view.getProjection(), 8);
    return intersects(mapExtent, view.calculateExtent(size));
}

export async function waitForRasterSource(source, signal) {
    signal.throwIfAborted();
    if (source.getState() === 'ready') return;
    await new Promise((resolve, reject) => {
        const finish = error => {
            source.un('change', check);
            signal.removeEventListener('abort', cancel);
            error ? reject(error) : resolve();
        };
        const cancel = () => finish(signal.reason);
        const check = () => {
            if (source.getState() === 'ready') finish();
            if (source.getState() === 'error') finish(new Error('GeoTIFF rendering could not initialize. Re-export the image in a GIS.', { cause: source.getError() }));
        };
        source.on('change', check);
        signal.addEventListener('abort', cancel, { once: true });
        check();
    });
}
