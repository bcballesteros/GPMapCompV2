import { prepareExternalKml } from '../services/external-kml-safety.js';
import { parseExternalKmlDataset } from '../services/shapefile-service.js';
import { registerExternalKmlLayer } from '../tools/upload-tool.js';
import { dismissToast, showToast } from '../ui/toast.js';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
// Match the API's highest configurable size. JSON escaping can double valid XML bytes.
const MAX_KML_BYTES = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * MAX_KML_BYTES + 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RETRY_WAIT_MS = 60_000;
const INVALID_LINK = 'This import link is invalid or has expired. Request a new link.';
const SERVER_FAILURE = 'The import server could not return the dataset.';
const NETWORK_FAILURE = 'Could not reach the import server.';

let captured = false;
let pendingToken;

export function captureExternalKmlLink() {
    if (captured) return;
    captured = true;
    const url = new URL(window.location.href);
    const tokens = [];
    const remaining = url.hash.slice(1).split('&').filter(part => {
        const values = new URLSearchParams(part).getAll('import');
        tokens.push(...values);
        return values.length === 0;
    });
    if (!tokens.length) return;
    url.hash = remaining.join('&');
    window.history.replaceState(window.history.state, '', url);
    pendingToken = tokens.length === 1 && TOKEN_PATTERN.test(tokens[0]) ? tokens[0] : null;
}

class RedemptionError extends Error {
    constructor(message, { retryAfter, warning = false } = {}) {
        super(message);
        this.retryAfter = retryAfter;
        this.warning = warning;
    }
}

function retryDelay(header, fallback) {
    if (!header) return fallback;
    if (/^\d+$/.test(header)) return Number(header) * 1000;
    const time = Date.parse(header);
    return Number.isFinite(time) ? Math.max(0, time - Date.now()) : fallback;
}

async function readJson(response, maxBytes) {
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('Content-Type') ?? '') ||
        !response.body || Number(response.headers.get('Content-Length')) > maxBytes) {
        throw new RedemptionError(SERVER_FAILURE);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const chunks = [];
    let bytes = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            bytes += value?.byteLength ?? 0;
            if (bytes > maxBytes) {
                throw new RedemptionError(SERVER_FAILURE);
            }
            try {
                chunks.push(decoder.decode(value, { stream: !done }));
            } catch {
                throw new RedemptionError(SERVER_FAILURE);
            }
            if (done) break;
        }
    } finally {
        reader.releaseLock();
    }
    try {
        return JSON.parse(chunks.join(''));
    } catch {
        throw new RedemptionError(SERVER_FAILURE);
    }
}

async function readDataset(response) {
    const data = await readJson(response, MAX_RESPONSE_BYTES);
    if (data?.success !== true || typeof data.kml !== 'string' || !data.kml ||
        typeof data.filename !== 'string' || !/^[a-z0-9 ._-]{1,92}\.kml$/i.test(data.filename) ||
        data.kml.length > MAX_KML_BYTES || new Blob([data.kml]).size > MAX_KML_BYTES) {
        throw new RedemptionError(SERVER_FAILURE);
    }
    return data;
}

async function redeem(token) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        const response = await fetch('/api/import/kml/redeem', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token }),
            credentials: 'same-origin',
            cache: 'no-store',
            redirect: 'error',
            signal: controller.signal
        });
        if (response.ok) return await readDataset(response);
        if (response.status === 400 || response.status === 410) {
            throw new RedemptionError(INVALID_LINK, { warning: true });
        }
        if (response.status === 404) {
            throw new RedemptionError('External KML import is disabled or unavailable on this deployment.', { warning: true });
        }
        if (response.status === 503 &&
            (await readJson(response, 8192).catch(() => null))?.error?.code === 'IMPORT_UNAVAILABLE') {
            throw new RedemptionError('External KML import is unavailable on this deployment.', { warning: true });
        }
        const limited = response.status === 429;
        const transient = limited || response.status === 408 || response.status >= 500;
        throw new RedemptionError(limited ? 'The import server is rate-limiting requests.' : SERVER_FAILURE, {
            retryAfter: transient ? retryDelay(response.headers.get('Retry-After'), limited ? 5000 : 1000) : undefined,
            warning: limited
        });
    } catch (error) {
        if (error instanceof RedemptionError) throw error;
        if (error instanceof TypeError || controller.signal.aborted) {
            throw new RedemptionError(NETWORK_FAILURE, { retryAfter: 1000 });
        }
        throw new RedemptionError(SERVER_FAILURE);
    } finally {
        controller.abort();
        window.clearTimeout(timer);
    }
}

export async function initializeExternalKmlImport() {
    let token = pendingToken;
    pendingToken = undefined;
    if (token === undefined) return;
    if (token === null) {
        showToast('External KML', INVALID_LINK, 'warning');
        return;
    }

    let progress = showToast('Retrieving External KML', 'Contacting the import server…', 'loading', REQUEST_TIMEOUT_MS);
    try {
        let data;
        try {
            data = await redeem(token);
        } catch (error) {
            if (!(error.retryAfter <= MAX_RETRY_WAIT_MS)) throw error;
            dismissToast(progress);
            const seconds = Math.ceil(error.retryAfter / 1000);
            progress = showToast('Retrieving External KML', `${error.message} Retrying once in ${seconds} s.`, 'loading', error.retryAfter + REQUEST_TIMEOUT_MS);
            await new Promise(resolve => window.setTimeout(resolve, error.retryAfter));
            data = await redeem(token);
        }
        token = undefined;
        dismissToast(progress);
        progress = showToast('Importing KML', 'Processing features and adding the layer…', 'loading');
        // Give the browser a chance to paint the loading toast before synchronous XML work.
        await new Promise(resolve => {
            const timer = window.setTimeout(resolve, 100);
            requestAnimationFrame(() => requestAnimationFrame(() => {
                window.clearTimeout(timer);
                resolve();
            }));
        });

        let dataset;
        try {
            dataset = parseExternalKmlDataset(prepareExternalKml(data.kml));
        } catch (error) {
            showToast('External KML Could Not Be Imported',
                error.code === 'KML_TOO_COMPLEX'
                    ? error.message
                    : 'The dataset contains invalid or unsupported KML.', 'warning');
            return;
        }
        if (!dataset.features.length || dataset.features.length !== dataset.geojson.features.length || dataset.features.some(feature =>
            !feature.getGeometry()?.getExtent().every(Number.isFinite))) {
            showToast('External KML Could Not Be Imported', 'The dataset does not contain usable geometries.', 'warning');
            return;
        }
        registerExternalKmlLayer(dataset, data.filename);
        const count = dataset.features.length;
        showToast('External KML Imported', `Added a layer with ${count} feature${count === 1 ? '' : 's'}.`, 'success');
    } catch (error) {
        if (error instanceof RedemptionError) {
            const wait = error.retryAfter > 1000 && Number.isFinite(error.retryAfter)
                ? ` Wait at least ${Math.ceil(error.retryAfter / 1000)} seconds.` : '';
            const recovery = error.retryAfter === undefined ? '' : `${wait} Reopen the original link to try again.`;
            showToast('External KML Could Not Be Retrieved', error.message + recovery, error.warning ? 'warning' : 'error');
        } else {
            showToast('External KML Could Not Be Imported', 'The layer could not be added to the map.', 'error');
        }
    } finally {
        dismissToast(progress);
    }
}
