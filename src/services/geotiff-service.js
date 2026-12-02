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
import { createGeoTiffTileLoader } from './geotiff-tile-cache.js';
import { planGeoTiffFrames, RasterBudgetError, rasterSurfaceBytesPerPixel, recordGeoTiffReprojection, releaseGeoTiffFrame } from './geotiff-render-budget.js';
import workerUrl from './geotiff.worker.js?worker&url';
import { registerRasterLayer, unregisterRasterLayer } from '../map/raster-layer.js';

const framePlans = new WeakMap();
let preparedRasterInUse = false;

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
    return inspectRaster({ file }, signal, policy);
}

export function inspectRemoteCog(remoteUrl, signal, policy = getGeoTiffPolicy()) {
    return inspectRaster({ remoteUrl }, signal, policy);
}

async function inspectRaster(input, signal, policy) {
    signal.throwIfAborted();
    const reader = openGeoTiffReader(workerUrl);
    const cancel = () => reader.close(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    try {
        const metadata = await reader.read({ ...input, policy });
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

        const remote = !input.file;
        const tiles = createGeoTiffTileLoader(reader, policy, metadata.blockWorkBytes, { cancelActive: remote });
        let references = 1;
        let ownsPreparedRaster = false;
        const dataset = {
            sourceFileName: input.file?.name, remote, metadata, projection, policy,
            assertReadable: reader.assertOpen,
            async prepare(signal, onProgress) {
                if (!metadata.preparedOverviewCount) return;
                signal.throwIfAborted();
                if (preparedRasterInUse) throw new GeoTiffError('limit',
                    'Only one GeoTIFF that needs temporary tiles can be open. Remove the prepared raster and close any output using it, then try again.');
                preparedRasterInUse = ownsPreparedRaster = true;
                const cancel = () => reader.close(signal.reason);
                signal.addEventListener('abort', cancel, { once: true });
                try {
                    await reader.read({ prepare: true }, onProgress);
                    signal.throwIfAborted();
                } finally {
                    signal.removeEventListener('abort', cancel);
                }
            },
            retain() { references++; },
            release() {
                if (--references !== 0) return;
                tiles.close();
                if (ownsPreparedRaster) preparedRasterInUse = false;
            },
            loadTile: tiles.load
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

class GeoTiffSource extends DataTileSource {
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
            const signal = this.tileController.signal;
            tile.addEventListener('change', () => {
                if (tile.getState() === TileState.ERROR) this.dispatchEvent({ type: 'tileloaderror', tile });
                if (tile.getState() === TileState.LOADED) {
                    recordGeoTiffReprojection(tile.getData().byteLength, this.dataset.policy, signal.aborted);
                }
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

class GeoTiffLayer extends WebGLTile {
    constructor(dataset, options, scope) {
        const source = new GeoTiffSource(dataset);
        super({ ...options, source, cacheSize: dataset.policy.cacheEntries });
        this.dataset = dataset;
        this.scope = scope;
        registerRasterLayer(this, {
            clone: (options, scope) => new GeoTiffLayer(dataset, options, scope),
            extent: dataset.metadata.extent, projection: dataset.projection
        });
        dataset.retain();
        this.on('change:visible', () => {
            if (!this.getVisible()) this.releaseFrame();
        });
        this.on('change:map', () => {
            if (!this.getMapInternal()) this.releaseFrame();
        });
    }

    releaseFrame() {
        this.frameTiles = null;
        this.getSource()?.cancelTiles();
        if (this.hasRenderer()) this.clearRenderer();
        releaseGeoTiffFrame(this, this.scope);
    }

    createRenderer() {
        const renderer = super.createRenderer();
        const cache = renderer.tileRepresentationCache;
        const expireCache = cache.expireCache.bind(cache);
        cache.expireCache = () => {
            if (cache.canExpireCache() && this.frameTiles) {
                const { contains } = this.frameTiles;
                const visibleKeys = [];
                cache.forEach(({ tile }, key) => {
                    if (contains(tile.tileCoord)) visibleKeys.push(key);
                });
                // OL 10.8 looks up fallback tiles after the current tiles, making
                // them newer in the LRU. Protect current tiles through eviction.
                for (const key of visibleKeys) cache.get(key);
            }
            expireCache();
            if (!this.frameTiles) return;
            const { retainedBytes, maxEntryBytes, entryBytes, contains } = this.frameTiles;
            if (cache.getCount() * maxEntryBytes <= retainedBytes) return;
            let bytes = 0;
            const stale = [];
            cache.forEach(({ tile }, key) => {
                const size = entryBytes(tile.tileCoord[0]);
                bytes += size;
                if (!contains(tile.tileCoord)) stale.push({ key, size });
            });
            for (const { key, size } of stale) {
                if (bytes <= retainedBytes) break;
                cache.remove(key).dispose();
                bytes -= size;
            }
        };
        return renderer;
    }

    estimateFrame(frameState) {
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
        const ratio = isNative ? 1 : this.dataset.metadata.reprojectionRatio;
        const entryBytes = level => {
            const size = isNative ? source.getTileSize(level) : grid.getTileSize(level);
            const [width, height] = Array.isArray(size) ? size : [size, size];
            // Count the retained RGBA data and its uploaded texture.
            return Math.ceil(width * ratio) * Math.ceil(height * ratio) * 8;
        };
        const frameBytes = tileCount * entryBytes(z);
        const { cacheEntries, frameEntries, frameTextureBytes } = this.dataset.policy;
        if (tileCount > frameEntries || frameBytes > frameTextureBytes * 2) {
            return { error: new Error('This view exceeds the GeoTIFF tile budget. Try a different zoom or use a smaller tiled GeoTIFF with overviews.') };
        }
        const maxEntryBytes = Math.max(...grid.getResolutions().map((_, level) => entryBytes(level)));
        const [width, height] = frameState.size.map(size => Math.ceil(size * frameState.pixelRatio));
        return {
            maxEntryBytes, entryBytes, frameBytes, tileCount,
            contains: coord => coord[0] === z && range.contains(coord),
            retainedBytes: Math.max(frameBytes, cacheEntries * maxEntryBytes),
            surfaceBytes: width * height * rasterSurfaceBytesPerPixel
        };
    }

    render(frameState, target) {
        let plans = framePlans.get(frameState);
        if (!plans) {
            plans = new Map();
            const demands = new Map();
            const layers = [];
            for (const state of frameState.layerStatesArray) {
                const { layer } = state;
                if (!(layer instanceof GeoTiffLayer)) continue;
                layers.push(layer);
                const plan = state.opacity > 0 && layer.isVisible(frameState) && layer.estimateFrame(frameState);
                if (plan) plans.set(layer, plan);
                if (plan && !plan.error) demands.set(layer, plan);
            }
            if (!planGeoTiffFrames(layers, demands, this.dataset.policy, this.scope)) {
                for (const plan of demands.values()) plan.error = new RasterBudgetError();
            }
            for (const layer of layers) {
                if (layer.hasRenderer() && (!plans.has(layer) || plans.get(layer).error)) layer.releaseFrame();
            }
            framePlans.set(frameState, plans);
        }
        const plan = plans.get(this);
        if (!plan || plan.error) {
            if (plan?.error) this.getSource().dispatchEvent({ type: 'tileloaderror', error: plan.error });
            return null;
        }
        this.frameTiles = plan;
        this.getRenderer().tileRepresentationCache.highWaterMark = Math.max(this.dataset.policy.cacheEntries, plan.tileCount);
        return super.render(frameState, target);
    }

    disposeInternal() {
        const source = this.getSource();
        releaseGeoTiffFrame(this, this.scope);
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
    return new GeoTiffLayer(dataset);
}
