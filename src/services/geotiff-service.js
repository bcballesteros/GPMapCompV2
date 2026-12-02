import DataTileSource from 'ol/source/DataTile.js';
import WebGLTile from 'ol/layer/WebGLTile.js';
import TileGrid from 'ol/tilegrid/TileGrid.js';
import TileState from 'ol/TileState.js';
import { getIntersection, isEmpty } from 'ol/extent.js';
import { equivalent, get as getProjection, transformExtent } from 'ol/proj.js';
import { register } from 'ol/proj/proj4.js';
import { getContext } from 'ol/webgl.js';
import proj4 from 'proj4';
import { wgs84UtmDefinition } from './vector-crs.js';
import { GeoTiffError } from './geotiff-errors.js';
import { prs92Utm51n } from './geotiff-crs.js';
import { getGeoTiffPolicy, validateGeoTiffFile } from './geotiff-policy.js';
import { openGeoTiffReader } from './geotiff-worker-client.js';
import workerUrl from './geotiff.worker.js?worker&url';
import { registerRasterLayer, unregisterRasterLayer } from '../map/raster-layer.js';

const work = [];
const active = new Set();

function drainTiles() {
    for (let i = 0; i < work.length; ) {
        const job = work[i];
        if (active.size >= job.limit || active.has(job.owner)) {
            i++;
            continue;
        }
        work.splice(i, 1);
        active.add(job.owner);
        job.signal.removeEventListener('abort', job.cancel);
        job.run().then(job.resolve, job.reject).finally(() => {
            active.delete(job.owner);
            drainTiles();
        });
    }
}

function scheduleTile(owner, policy, signal, run) {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (work.length >= policy.queuedTiles) return Promise.reject(new Error('The GeoTIFF tile queue is full. Zoom in or hide a raster layer.'));
    return new Promise((resolve, reject) => {
        const job = { owner, limit: policy.tileLoads, run, signal, resolve, reject, cancel() {
            const index = work.indexOf(job);
            if (index >= 0) work.splice(index, 1);
            reject(signal.reason);
        } };
        work.push(job);
        signal.addEventListener('abort', job.cancel, { once: true });
        drainTiles();
    });
}

function getRasterProjection(code) {
    if (!getProjection(code)) {
        const definition = code === prs92Utm51n.code ? prs92Utm51n.definition : wgs84UtmDefinition(Number(code.slice(5)));
        proj4.defs(code, definition);
        register(proj4);
    }
    return getProjection(code);
}

export async function inspectLocalGeoTiff(file, signal, policy = getGeoTiffPolicy()) {
    validateGeoTiffFile(file, policy);
    signal.throwIfAborted();
    const reader = openGeoTiffReader(workerUrl);
    const cancel = () => reader.close(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    try {
        const metadata = await reader.read({ file, policy });
        signal.throwIfAborted();
        const projection = getRasterProjection(metadata.projectionCode);
        const [west, south, east, north] = transformExtent(metadata.extent, projection, 'EPSG:4326', 8);
        if (![west, south, east, north].every(Number.isFinite) ||
            west < -180.000001 || east > 180.000001 || south < -85.051129 || north > 85.051129 ||
            east <= west || north <= south) {
            throw new GeoTiffError('crs', 'The raster falls outside the supported Web Mercator map area. Check its declared CRS and bounds.');
        }
        const [areaWest, areaSouth, areaEast, areaNorth] = prs92Utm51n.area;
        if (metadata.projectionCode === prs92Utm51n.code &&
            (west < areaWest || south < areaSouth || east > areaEast || north > areaNorth)) {
            throw new GeoTiffError('crs', 'The PRS92 raster extends outside the Philippines bounds of the supported datum transformation. Check its CRS and extent, or reproject it in a GIS.');
        }

        const controller = new AbortController();
        let references = 1;
        const dataset = {
            file, metadata, projection, policy,
            assertReadable: reader.assertOpen,
            retain() { references++; },
            release() {
                if (--references !== 0) return;
                controller.abort();
                reader.close();
            },
            loadTile(z, x, y, size, tileSignal) {
                const signal = AbortSignal.any([tileSignal, controller.signal]);
                const [width, height] = size;
                return scheduleTile(reader, policy, signal, async () => {
                    const data = await reader.read({ z, x, y, width, height });
                    signal.throwIfAborted();
                    return data;
                });
            }
        };
        return dataset;
    } catch (error) {
        reader.close();
        throw error;
    } finally {
        signal.removeEventListener('abort', cancel);
    }
}

export function requireRasterWebGL() {
    const context = getContext(document.createElement('canvas'));
    if (!context || context.isContextLost()) throw new Error('GeoTIFF needs WebGL. Enable browser hardware acceleration or try another browser.');
    context.getExtension('WEBGL_lose_context')?.loseContext();
}

class LocalGeoTiffSource extends DataTileSource {
    constructor(dataset) {
        // Configure the grid from the admitted metadata without reopening the file.
        const { metadata } = dataset;
        const [west, south, east, north] = metadata.extent;
        const resolutions = metadata.dimensions.map(([width]) => (east - west) / width);
        const tileSizes = metadata.dimensions.map(([, height], z) => {
            const [tileWidth, tileHeight] = metadata.tileSizes[z];
            return [tileWidth, tileHeight * (north - south) / height / resolutions[z]];
        });
        const tileGrid = new TileGrid({ extent: metadata.extent, origin: [west, north], resolutions, tileSizes });
        super({ projection: dataset.projection, tileGrid, bandCount: 4, interpolate: false, transition: 0, wrapX: false });
        this.dataset = dataset;
        this.tileController = new AbortController();
        this.setTileSizes(metadata.tileSizes);
        this.setLoader((z, x, y, { signal }) => dataset.loadTile(z, x, y, metadata.tileSizes[z],
            AbortSignal.any([signal, this.tileController.signal])));
    }

    cancelTiles() {
        this.tileController.abort();
        this.tileController = new AbortController();
    }

    disposeInternal() {
        this.tileController.abort();
        super.disposeInternal();
    }

    getTile(z, x, y, pixelRatio, projection, cache) {
        const tile = super.getTile(z, x, y, pixelRatio, projection, cache);
        if (!tile || !projection || projection === this.getProjection()) return tile;
        // OL reports source DataTile errors, but does not forward errors
        // from the reprojected tiles that the WebGL renderer actually draws.
        const seen = this.reprojectedTiles ??= new WeakSet();
        if (!seen.has(tile)) {
            seen.add(tile);
            tile.addEventListener('change', () => {
                if (tile.getState() === TileState.ERROR) this.dispatchEvent({ type: 'tileloaderror', tile });
            });
        }
        return tile;
    }

    getTileGridForProjection(projection) {
        if (!this.tileGrid || equivalent(this.getProjection(), projection)) return super.getTileGridForProjection(projection);
        const grids = this.projectedGrids ??= new WeakMap();
        if (!grids.has(projection)) {
            const grid = super.getTileGridForProjection(projection);
            const extent = transformExtent(this.dataset.metadata.extent, this.getProjection(), projection, 8);
            const projectedGrid = new TileGrid({
                extent, origin: grid.getOrigin(0), resolutions: grid.getResolutions(), tileSize: grid.getTileSize(0)
            });
            grids.set(projection, projectedGrid);
        }
        return grids.get(projection);
    }
}

class LocalGeoTiffLayer extends WebGLTile {
    constructor(dataset, options) {
        const source = new LocalGeoTiffSource(dataset);
        super({ ...options, source, cacheSize: dataset.policy.cacheEntries });
        this.dataset = dataset;
        registerRasterLayer(this, {
            clone: options => new LocalGeoTiffLayer(dataset, options),
            extent: dataset.metadata.extent, projection: dataset.projection
        });
        dataset.retain();
        this.on('change:visible', () => {
            if (!this.getVisible()) {
                source.cancelTiles();
                this.clearRenderer();
            }
        });
    }

    createRenderer() {
        const renderer = super.createRenderer();
        const cache = renderer.tileRepresentationCache;
        const expireCache = cache.expireCache.bind(cache);
        cache.expireCache = () => {
            if (cache.canExpireCache() && this.frameTiles) {
                const { z, range } = this.frameTiles;
                const visibleKeys = [];
                cache.forEach(({ tile }, key) => {
                    if (tile.tileCoord[0] === z && range.contains(tile.tileCoord)) visibleKeys.push(key);
                });
                // OL 10.8 looks up fallback tiles after the current tiles, making
                // them newer in the LRU. Protect current tiles through eviction.
                for (const key of visibleKeys) cache.get(key);
            }
            expireCache();
        };
        return renderer;
    }

    render(frameState, target) {
        const source = this.getSource();
        if (source.getState() !== 'ready') return null;
        const { projection, resolution } = frameState.viewState;
        const grid = source.getTileGridForProjection(projection);
        const extent = getIntersection(grid.getExtent(), frameState.extent);
        if (isEmpty(extent)) return null;
        const z = grid.getZForResolution(resolution, source.zDirection);
        const range = grid.getTileRangeForExtentAndZ(extent, z);
        const tileCount = range.getWidth() * range.getHeight();
        const isNative = equivalent(source.getProjection(), projection);
        const gridSize = grid.getTileSize(z);
        const [tileWidth, tileHeight] = isNative ? source.getTileSize(z)
            : Array.isArray(gridSize) ? gridSize : [gridSize, gridSize];
        const ratio = isNative ? 1 : this.dataset.metadata.reprojectionRatio;
        const bytes = tileCount * Math.ceil(tileWidth * ratio) * Math.ceil(tileHeight * ratio) * 4;
        const { cacheEntries, frameEntries, frameTextureBytes } = this.dataset.policy;
        if (tileCount > frameEntries || bytes > frameTextureBytes) {
            source.dispatchEvent({ type: 'tileloaderror', error: new Error(
                'This view exceeds the GeoTIFF tile budget. Try a different zoom or use a smaller tiled GeoTIFF with overviews.') });
            return null;
        }
        this.frameTiles = { z, range };
        this.getRenderer().tileRepresentationCache.highWaterMark = Math.max(cacheEntries, tileCount);
        return super.render(frameState, target);
    }

    disposeInternal() {
        const source = this.getSource();
        super.disposeInternal();
        source?.dispose();
        this.dataset.release();
        this.dataset = null;
        unregisterRasterLayer(this);
    }
}

export function createRasterLayer(dataset) {
    dataset.assertReadable();
    requireRasterWebGL();
    return new LocalGeoTiffLayer(dataset);
}
