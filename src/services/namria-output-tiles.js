import TileState from 'ol/TileState.js';
import { MapRenderError } from './map-render-readiness.js';

const tilePath = /^\/tiles\/v2\/PGP\/(\d+)\/(\d+)\/(\d+)\.png$/;
const tileErrors = new WeakMap();

export class NamriaOutputError extends MapRenderError {
    constructor(message, { retryable = false, cause } = {}) {
        super(message, { cause });
        this.retryable = retryable;
    }
}

function rateLimitDelay(header, now) {
    if (header && /^\d+$/.test(header)) {
        const seconds = Number(header);
        if (Number.isSafeInteger(seconds * 1000)) return Math.max(1000, seconds * 1000);
    } else if (header) {
        const date = Date.parse(header);
        if (Number.isFinite(date)) return Math.max(1000, date - now);
    }
    return 30000;
}

// Shared by detached Export and Share maps in this page. Keep only source
// blobs and confirmed misses. Cropped canvases belong to the render attempt.
export function createNamriaTileRequests({
    maxEntries = 512,
    maxBytes = 32 * 1024 * 1024,
    successTtl = 10 * 60 * 1000,
    missingTtl = 60 * 1000,
    concurrency = 4,
    now = Date.now
} = {}) {
    const cache = new Map();
    const pending = new Map();
    const queue = new Set();
    let bytes = 0;
    let active = 0;
    let retryAt = 0;

    function forget(url) {
        bytes -= cache.get(url)?.blob?.size ?? 0;
        cache.delete(url);
    }

    function remember(url, blob) {
        const size = blob?.size ?? 0;
        if (size > maxBytes) return;
        forget(url);
        bytes += size;
        cache.set(url, { blob, expires: now() + (blob ? successTtl : missingTtl) });
        while (cache.size > maxEntries || bytes > maxBytes) forget(cache.keys().next().value);
    }

    function rateLimitError() {
        const seconds = Math.max(1, Math.ceil((retryAt - now()) / 1000));
        return new NamriaOutputError(`The NAMRIA basemap is rate limited (HTTP 429). Try again in ${seconds} seconds or select another basemap.`);
    }

    async function fetchTile(url, signal) {
        if (retryAt > now()) throw rateLimitError();
        try {
            const response = await fetch(url, { credentials: 'omit', signal });
            if (response.ok) return await response.blob();
            if (response.status === 429) {
                const received = now();
                retryAt = Math.max(retryAt, received + rateLimitDelay(response.headers.get('Retry-After'), received));
            }
            await response.body?.cancel().catch(() => {});
            if (response.status === 404) return null;
            if (response.status === 429) throw rateLimitError();
            if (response.status) {
                throw new NamriaOutputError(`A required NAMRIA basemap tile failed to load (HTTP ${response.status}). Try again later or select another basemap.`, {
                    retryable: response.status >= 500 && response.status <= 599
                });
            }
            throw new Error('The tile response status is unavailable');
        } catch (error) {
            if (signal.aborted || error instanceof NamriaOutputError) throw error;
            throw new NamriaOutputError('A required NAMRIA basemap tile could not be read. Check your connection, try again later, or select another basemap. The service may be unavailable or may have blocked this browser request.', { cause: error });
        }
    }

    async function run(job) {
        try {
            const blob = await fetchTile(job.url, job.controller.signal);
            job.controller.signal.throwIfAborted();
            remember(job.url, blob);
            for (const subscriber of job.subscribers) subscriber.finish(blob);
        } catch (error) {
            for (const subscriber of job.subscribers) subscriber.fail(error);
        } finally {
            if (pending.get(job.url) === job) pending.delete(job.url);
            active -= 1;
            // Give the renderer a chance to cancel the attempt after failures.
            queueMicrotask(pump);
        }
    }

    function pump() {
        while (active < concurrency && queue.size) {
            const job = queue.values().next().value;
            queue.delete(job);
            active += 1;
            void run(job);
        }
    }

    return {
        async get(url, signal) {
            signal.throwIfAborted();
            const entry = cache.get(url);
            if (entry) {
                if (entry.expires > now()) {
                    cache.delete(url);
                    cache.set(url, entry);
                    return entry.blob;
                }
                forget(url);
            }
            if (retryAt > now()) throw rateLimitError();

            let job = pending.get(url);
            if (!job) {
                job = { url, controller: new AbortController(), subscribers: new Set() };
                pending.set(url, job);
                queue.add(job);
            }
            return new Promise((resolve, reject) => {
                function detach() {
                    job.subscribers.delete(subscriber);
                    signal.removeEventListener('abort', abort);
                }
                function abort() {
                    subscriber.fail(signal.reason);
                    if (!job.subscribers.size) {
                        pending.delete(url);
                        queue.delete(job);
                        job.controller.abort(signal.reason);
                    }
                }
                const subscriber = {
                    finish(blob) { detach(); resolve(blob); },
                    fail(error) { detach(); reject(error); }
                };
                job.subscribers.add(subscriber);
                signal.addEventListener('abort', abort, { once: true });
                pump();
            });
        },
        discard(url, blob) {
            if (cache.get(url)?.blob === blob) forget(url);
        }
    };
}

const outputTileRequests = createNamriaTileRequests();

export function getNamriaOutputTileError(tile) {
    return tileErrors.get(tile);
}

// PGP's highest available tile level varies by location. For an explicitly
// missing tile, crop the nearest available parent to the exact requested area.
export function setNamriaOutputTileLoader(source, signal) {
    const loadDefault = source.getTileLoadFunction();

    async function load(tile, url, z, x, y) {
        const minZoom = source.getTileGrid().getMinZoom();
        for (let level = z; level >= minZoom; level--) {
            const scale = 2 ** (z - level);
            const tileX = Math.floor(x / scale);
            const tileY = Math.floor(y / scale);
            url.pathname = `/tiles/v2/PGP/${level}/${tileX}/${tileY}.png`;
            const blob = await outputTileRequests.get(url.href, signal);
            if (!blob) continue;
            signal.throwIfAborted();
            const image = await createImageBitmap(blob).catch(error => {
                outputTileRequests.discard(url.href, blob);
                throw new NamriaOutputError('A required NAMRIA basemap tile could not be decoded. Try again later or select another basemap.', { cause: error });
            });
            try {
                if (signal.aborted || tile.getState() !== TileState.LOADING) return;
                const canvas = document.createElement('canvas');
                canvas.width = image.width;
                canvas.height = image.height;
                const context = canvas.getContext('2d');
                const width = image.width / scale;
                const height = image.height / scale;
                context.imageSmoothingEnabled = false;
                context.drawImage(image, (x % scale) * width, (y % scale) * height, width, height,
                    0, 0, canvas.width, canvas.height);
                tile.setImage(canvas);
                return;
            } finally {
                image.close();
            }
        }
        throw new NamriaOutputError('The NAMRIA basemap has no tile coverage for the requested area. Select another basemap or change the map view.');
    }

    source.setTileLoadFunction((tile, src) => {
        // Preserve customized URL functions and the other NAMRIA products.
        if (!src.startsWith('https://basemapserver.geoportal.gov.ph/')) return loadDefault(tile, src);
        const url = new URL(src);
        const coordinates = tilePath.exec(url.pathname);
        if (!coordinates) return loadDefault(tile, src);
        const [z, x, y] = coordinates.slice(1).map(Number);
        void load(tile, url, z, x, y).catch(error => {
            if (signal.aborted || tile.getState() !== TileState.LOADING) return;
            tileErrors.set(tile, error instanceof NamriaOutputError ? error :
                new NamriaOutputError('A required NAMRIA basemap tile could not be rendered. Try again or select another basemap.', { cause: error }));
            tile.setState(TileState.ERROR);
        });
    });
}
