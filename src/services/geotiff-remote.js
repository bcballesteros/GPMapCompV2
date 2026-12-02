import { GeoTiffError } from './geotiff-errors.js';
import { validateGeoTiffSize } from './geotiff-policy.js';

const timeoutMs = 8000;
const rangeError = 'The server must return HTTP 206 with an exact Content-Range and expose Content-Range through CORS.';
const refreshedLink = 'Check access or obtain a fresh direct HTTPS link, then add the raster again.';
const remoteError = detail => new GeoTiffError('remote', detail);

function directUrl(value) {
    let url;
    try { url = new URL(value); } catch { /* Show the same message for malformed and relative URLs. */ }
    if (!url || url.protocol !== 'https:' || url.username || url.password) {
        throw remoteError('Enter a direct HTTPS URL without embedded credentials.');
    }
    const host = url.hostname.replace(/\.$/, '');
    if (/^(drive|docs)\.google\.com$|(^|\.)drive\.usercontent\.google\.com$/.test(host) ||
        (/(^|\.)googleapis\.com$/.test(host) && /^\/drive\//.test(url.pathname))) {
        throw remoteError('Google Drive links require a supported, authorized media integration. Use a COG hosted at a direct range-enabled URL.');
    }
    url.hash = '';
    return url.href;
}

async function readBody(response, length) {
    if (!response.body) throw remoteError('The server returned an empty range response.');
    const stream = response.body.getReader();
    try {
        const buffer = new Uint8Array(length);
        let received = 0;
        for (;;) {
            const { value, done } = await stream.read();
            if (done) break;
            if (received + value.byteLength > length) throw remoteError('The response exceeded the requested byte range.');
            buffer.set(value, received);
            received += value.byteLength;
        }
        if (received !== length) throw remoteError('The server returned an incomplete byte range.');
        return buffer.buffer;
    } catch (error) {
        void stream.cancel().catch(() => {});
        throw error;
    } finally {
        stream.releaseLock();
    }
}

export async function openRemoteCogSource(value, policy) {
    const url = directUrl(value);
    let size, validator, unavailable, retryError, retryAt = 0;

    function rejectEndpoint(detail) {
        unavailable = remoteError(detail);
        return unavailable;
    }

    async function getRange(offset, length, signal) {
        signal?.throwIfAborted();
        if (unavailable) throw unavailable;
        if (Date.now() < retryAt) throw retryError;
        const timeout = AbortSignal.timeout(timeoutMs);
        const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const end = offset + length - 1;
        let response;
        try {
            response = await fetch(url, { headers: { Range: `bytes=${offset}-${end}` }, mode: 'cors',
                credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: requestSignal });
            if (response.status === 429 || response.status === 503) {
                const retryAfter = response.headers.get('Retry-After');
                const delay = /^\d+$/.test(retryAfter ?? '') ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
                retryAt = Date.now() + Math.max(1000, Number.isFinite(delay) ? delay : 30000);
                retryError = remoteError('The server is rate limiting range requests or is temporarily unavailable. Wait before trying again.');
                throw retryError;
            }
            if ([401, 403, 404, 410].includes(response.status)) throw rejectEndpoint(refreshedLink);
            if (response.status === 416 && size !== undefined) {
                throw rejectEndpoint('The remote file changed or the server rejected a previously valid range. ' + refreshedLink);
            }
            const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range'));
            const total = Number(range?.[3]);
            const coding = response.headers.get('Content-Encoding');
            const contentLength = response.headers.get('Content-Length');
            if (response.status !== 206 || Number(range?.[1]) !== offset || Number(range?.[2]) !== end ||
                !Number.isSafeInteger(total) || total <= end || coding && coding.toLowerCase() !== 'identity' ||
                contentLength !== null && Number(contentLength) !== length) {
                throw rejectEndpoint(rangeError);
            }
            const etag = response.headers.get('ETag');
            const modified = response.headers.get('Last-Modified');
            if (size === undefined) {
                validateGeoTiffSize(total, policy);
                size = total;
                validator = etag ? ['ETag', etag] : modified ? ['Last-Modified', modified] : null;
            } else if (size !== total || validator && response.headers.get(validator[0]) !== validator[1]) {
                throw rejectEndpoint('The remote file changed while it was in use. ' + refreshedLink);
            }
            return await readBody(response, length).catch(error => {
                if (error instanceof GeoTiffError) unavailable = error;
                throw error;
            });
        } catch (error) {
            void response?.body?.cancel().catch(() => {});
            signal?.throwIfAborted();
            if (error instanceof GeoTiffError) throw error;
            retryAt = Date.now() + 5000;
            retryError = remoteError(timeout.aborted
                ? 'A range request timed out. Check the connection and try again.'
                : 'Check the URL, access and CORS settings. Use the final HTTPS URL for a server that redirects.');
            throw retryError;
        }
    }

    let prefix = new Uint8Array(await getRange(0, 8));
    return {
        size,
        async readBytes(offset, length, metadata, signal) {
            if (!metadata) prefix = null;
            const end = offset + length;
            if (!prefix || offset > prefix.length) return getRange(offset, length, signal);
            // Reuse overlapping TIFF header and IFD probes during admission.
            if (end > prefix.length) {
                if (end > 8192) return getRange(offset, length, signal);
                const extended = new Uint8Array(end);
                extended.set(prefix);
                extended.set(new Uint8Array(await getRange(prefix.length, end - prefix.length, signal)), prefix.length);
                prefix = extended;
            }
            return prefix.slice(offset, end).buffer;
        }
    };
}
