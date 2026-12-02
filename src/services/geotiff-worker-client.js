import { describeReaderError, GeoTiffError, workerRetry } from './geotiff-errors.js';

const deadlineMs = 15000;
const startupHelp = 'Reload the app and try again. If it persists, check the browser console and network log for failed worker module requests.';
const fatalCodes = new Set(['file', 'module', 'worker', 'protocol']);

export function openGeoTiffReader(url) {
    let worker;
    let ready = false;
    let request;
    let nextId = 0;
    let closed;

    function diagnose(error, phase, cause) {
        console.error('GeoTIFF reader failure', { code: error.code, phase, url, requestId: request?.id, cause });
        return error;
    }

    try {
        worker = new Worker(url, { type: 'module' });
    } catch (cause) {
        throw diagnose(new GeoTiffError('startup', startupHelp), 'startup', describeReaderError(cause));
    }

    const startupTimer = setTimeout(() => fail(new GeoTiffError('timeout',
        'The worker did not start within 15 seconds. ' + startupHelp), 'startup'), deadlineMs);

    function finish(error, value) {
        if (!request) return;
        const { resolve, reject, timer } = request;
        request = null;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
    }

    function close(reason = new DOMException('GeoTIFF reading was cancelled.', 'AbortError')) {
        if (closed) return;
        closed = reason;
        clearTimeout(startupTimer);
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        worker.terminate();
        finish(reason);
    }

    function fail(error, phase, cause) {
        close(diagnose(error, phase, cause));
    }

    function phase() {
        return ready ? request?.phase ?? 'idle' : 'startup';
    }

    function dispatch(options) {
        const detail = options.prepare
            ? 'Preparation did not finish within 60 seconds. Try a tiled GeoTIFF with internal overviews or clip the raster.'
            : 'No read completed within 15 seconds. Try a local copy or a smaller tiled GeoTIFF with internal overviews.';
        request.timer = setTimeout(() => fail(new GeoTiffError('timeout',
            detail), phase()), options.prepare ? 60000 : deadlineMs);
        try {
            worker.postMessage({ id: request.id, ...options });
        } catch (cause) {
            fail(new GeoTiffError('protocol', workerRetry), phase(), describeReaderError(cause));
        }
    }

    worker.onmessage = ({ data }) => {
        if (closed) return;
        if (data?.type === 'ready' && !ready) {
            ready = true;
            clearTimeout(startupTimer);
            if (request) dispatch(request.options);
            return;
        }
        if (data?.type === 'messageerror') {
            fail(new GeoTiffError('protocol', 'The worker could not deserialize the read request. ' + workerRetry), phase());
            return;
        }
        if (!ready || !request || data?.id !== request.id) return;
        if (data.error) {
            const error = new GeoTiffError(data.error.code, data.error.detail);
            if (fatalCodes.has(error.code)) fail(error, phase(), data.diagnostic);
            else finish(error);
        } else if (typeof data.progress === 'number') {
            request.onProgress?.(data.progress);
        } else {
            finish(null, data.value);
        }
    };
    worker.onerror = event => {
        event.preventDefault();
        fail(ready ? new GeoTiffError('worker', workerRetry) : new GeoTiffError('startup', startupHelp), phase(), {
            message: event.message || 'The browser supplied no worker exception details.',
            url: event.filename, line: event.lineno, column: event.colno,
            exception: event.error && describeReaderError(event.error)
        });
    };
    worker.onmessageerror = () => fail(new GeoTiffError('protocol',
        'The reader reply could not be deserialized. ' + workerRetry), phase());

    return {
        close,
        assertOpen() {
            if (closed) throw closed;
        },
        read(options, onProgress) {
            if (closed) return Promise.reject(closed);
            if (request) return Promise.reject(new Error('A GeoTIFF read is already pending.'));
            return new Promise((resolve, reject) => {
                request = { id: ++nextId, phase: options.file ? 'metadata' : options.prepare ? 'preparation' : 'tile',
                    options, onProgress, resolve, reject };
                if (ready) dispatch(options);
            });
        }
    };
}
