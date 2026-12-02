const work = [];
const active = new Set();
let queuedBytes = 0;
let activeBytes = 0;

function removeJob(index) {
    const [job] = work.splice(index, 1);
    queuedBytes -= job.tileBytes;
    job.signal.removeEventListener('abort', job.cancel);
    return job;
}

function drainTiles() {
    for (let i = 0; i < work.length; ) {
        const { owner, policy, bytes } = work[i];
        const maxTileBytes = policy.tileAxis ** 2 * 4;
        if (active.has(owner) || active.size >= policy.tileLoads ||
            activeBytes + bytes > policy.tileLoads * (2 * policy.blockBytes + maxTileBytes)) {
            i++;
            continue;
        }
        const job = removeJob(i);
        active.add(owner);
        activeBytes += bytes;
        job.run().then(job.resolve, job.reject).finally(() => {
            active.delete(owner);
            activeBytes -= bytes;
            drainTiles();
        });
    }
}

function scheduleTile(owner, policy, tileBytes, bytes, signal, run) {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (work.length >= policy.queuedTiles || queuedBytes + tileBytes > policy.queuedTiles * policy.tileAxis ** 2 * 4) {
        return Promise.reject(new Error('The GeoTIFF tile queue is full. Zoom in or hide a raster layer.'));
    }
    return new Promise((resolve, reject) => {
        const job = { owner, policy, tileBytes, bytes, run, signal, resolve, reject, cancel() {
            removeJob(work.indexOf(job));
            reject(signal.reason);
        } };
        queuedBytes += tileBytes;
        work.push(job);
        signal.addEventListener('abort', job.cancel, { once: true });
        drainTiles();
    });
}

// One LRU for all datasets, including reads requested by detached renderers.
// Entries keep only the normalized worker result, whose buffer was transferred.
const decoded = new Map();
let decodedBytes = 0;

function evict(entry) {
    if (decoded.delete(entry)) decodedBytes -= entry.data.byteLength;
    entry.forget();
}

export function createGeoTiffTileLoader(reader, policy, blockWorkBytes, { cancelActive = false } = {}) {
    const entries = new Map();
    let closed;
    return {
        load(z, x, y, [width, height], signal) {
            if (closed || signal.aborted) return Promise.reject(closed ?? signal.reason);
            const key = `${z}/${x}/${y}/${width}/${height}`;
            let entry = entries.get(key);
            if (entry?.data) {
                decoded.delete(entry);
                decoded.set(entry, true);
                return Promise.resolve(entry.data);
            }
            if (!entry) {
                const request = { z, x, y, width, height };
                const queue = new AbortController();
                const consumers = new Set();
                let running = false;
                const pending = { consumers, forget() {
                    if (entries.get(key) === pending) entries.delete(key);
                }, cancel(reason) {
                    if (running && !cancelActive) return;
                    pending.forget();
                    queue.abort(reason);
                } };
                entry = pending;
                entries.set(key, entry);
                const tileBytes = width * height * 4;
                const finish = (error, data) => {
                    if (error || !consumers.size || closed || data.byteLength > policy.sourceCacheBytes) pending.forget();
                    else {
                        pending.data = data;
                        decoded.set(pending, true);
                        decodedBytes += data.byteLength;
                        while (decodedBytes > policy.sourceCacheBytes) evict(decoded.keys().next().value);
                    }
                    for (const consumer of consumers) consumer.finish(error, data);
                };
                scheduleTile(reader, policy, tileBytes, blockWorkBytes[z] + tileBytes, queue.signal, () => {
                    running = true;
                    return reader.read(request, undefined, cancelActive ? queue.signal : undefined);
                }).then(data => finish(null, data), error => finish(error));
            }
            return new Promise((resolve, reject) => {
                const consumer = { finish(error, data) {
                    entry.consumers.delete(consumer);
                    signal.removeEventListener('abort', cancel);
                    if (error) reject(error);
                    else resolve(data);
                } };
                const cancel = () => {
                    consumer.finish(signal.reason);
                    if (!entry.consumers.size) entry.cancel(signal.reason);
                };
                entry.consumers.add(consumer);
                signal.addEventListener('abort', cancel, { once: true });
            });
        },
        close() {
            if (closed) return;
            closed = new DOMException('GeoTIFF reading was cancelled.', 'AbortError');
            for (const entry of entries.values()) {
                if (entry.data) evict(entry);
                else {
                    entry.cancel(closed);
                    for (const consumer of entry.consumers) consumer.finish(closed);
                }
            }
            entries.clear();
            reader.close(closed);
        }
    };
}
