import { KmlImportError } from './kmlImportError.js';

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const KML_MEDIA_TYPES = new Set(['application/vnd.google-earth.kml+xml', 'application/xml', 'text/xml']);
const FORM_MEDIA_TYPES = new Set(['multipart/form-data', 'application/x-www-form-urlencoded']);
const PARAMETER = /[ \t]*;[ \t]*([!#$%&'*+.^_`|~\w-]+)[ \t]*=[ \t]*(?:"((?:[^"\\\r\n]|\\[^\r\n])*)"|([!#$%&'*+.^_`|~\w-]+))/y;
const FIELD_NAME = /^[a-zA-Z0-9-]+$/;

export function invalidImportRequest() {
  return new KmlImportError(400, 'INVALID_REQUEST', 'The import request is malformed or contains unexpected fields.');
}

export function importTooLarge() {
  return new KmlImportError(413, 'PAYLOAD_TOO_LARGE', 'The KML or request body exceeds the allowed size.');
}

function unsupportedMediaType() {
  return new KmlImportError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use a supported content type and UTF-8 without compression.');
}

function parseHeader(header, error) {
  if (!header) throw error();
  const separator = header.indexOf(';');
  const type = (separator < 0 ? header : header.slice(0, separator)).trim().toLowerCase();
  const parameters = new Map();
  let position = separator;
  while (position >= 0 && position < header.length) {
    if (/^[ \t]*$/.test(header.slice(position))) break;
    PARAMETER.lastIndex = position;
    const match = PARAMETER.exec(header);
    if (!match) throw error();
    const name = match[1].toLowerCase();
    if (parameters.has(name)) throw error();
    parameters.set(name, match[2]?.replace(/\\(.)/g, '$1') ?? match[3]);
    position = PARAMETER.lastIndex;
  }
  return { type, parameters };
}

export function readImportMediaType(req, { json = false } = {}) {
  const { type, parameters } = parseHeader(req.get('content-type'), unsupportedMediaType);
  const encoding = req.get('content-encoding');
  if (encoding && encoding.toLowerCase() !== 'identity') throw unsupportedMediaType();

  if (type === 'multipart/form-data' && !json) {
    const boundary = parameters.get('boundary');
    if (parameters.size !== 1 || !/^[0-9a-zA-Z'()+_,./:=? -]{1,70}$/.test(boundary ?? '')
      || boundary.endsWith(' ')) throw invalidImportRequest();
    return { type, boundary, form: true };
  }

  const charset = parameters.get('charset');
  if (parameters.size > (charset === undefined ? 0 : 1)
    || (charset !== undefined && charset.toLowerCase() !== 'utf-8')) throw unsupportedMediaType();
  const supported = json ? type === 'application/json' : KML_MEDIA_TYPES.has(type) || FORM_MEDIA_TYPES.has(type);
  if (!supported) throw unsupportedMediaType();
  return { type, form: FORM_MEDIA_TYPES.has(type) };
}

function decodeUtf8(bytes, error) {
  try {
    return UTF8.decode(bytes);
  } catch {
    throw error();
  }
}

function hexDigit(byte) {
  if (byte >= 48 && byte <= 57) return byte - 48;
  const lower = byte | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

function decodeFormField(bytes, limit) {
  let length = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (++length > limit) throw importTooLarge();
    if (bytes[index] !== 37) continue;
    if (index + 2 >= bytes.length || hexDigit(bytes[index + 1]) < 0 || hexDigit(bytes[index + 2]) < 0) {
      throw invalidImportRequest();
    }
    index += 2;
  }
  if (length === bytes.length && !bytes.includes(43)) return bytes;

  const decoded = Buffer.allocUnsafe(length);
  for (let source = 0, target = 0; source < bytes.length; source++, target++) {
    const byte = bytes[source];
    if (byte === 37) {
      decoded[target] = hexDigit(bytes[source + 1]) * 16 + hexDigit(bytes[source + 2]);
      source += 2;
    } else {
      decoded[target] = byte === 43 ? 32 : byte;
    }
  }
  return decoded;
}

function parseUrlEncoded(body, maxBytes) {
  const fields = new Map();
  let start = 0;
  let metadataBytes = 0;
  while (start < body.length) {
    const ampersand = body.indexOf(38, start);
    const end = ampersand < 0 ? body.length : ampersand;
    const equals = body.indexOf(61, start);
    if (equals < 0 || equals >= end || equals - start > 27 || fields.size >= 3) throw invalidImportRequest();
    const key = decodeUtf8(decodeFormField(body.subarray(start, equals), 27), invalidImportRequest);
    if (!['kml', 'filename', 'formToken'].includes(key) || fields.has(key)) throw invalidImportRequest();
    metadataBytes += key === 'kml' ? equals + 1 - start : end - start + 1;
    if (metadataBytes > 4 * 1024) throw importTooLarge();
    const value = decodeFormField(body.subarray(equals + 1, end), key === 'kml' ? maxBytes : 4 * 1024);
    fields.set(key, key === 'kml' ? value : decodeUtf8(value, invalidImportRequest));
    start = end + 1;
  }
  if (!fields.has('kml')) throw invalidImportRequest();
  return { kml: fields.get('kml'), filename: fields.get('filename'), formToken: fields.get('formToken') };
}

function parsePartHeaders(bytes) {
  const headers = new Map();
  for (const line of decodeUtf8(bytes, invalidImportRequest).split('\r\n')) {
    const colon = line.indexOf(':');
    const key = line.slice(0, colon).toLowerCase();
    if (colon < 0 || !FIELD_NAME.test(key) || headers.has(key)
      || !['content-disposition', 'content-type'].includes(key)) throw invalidImportRequest();
    headers.set(key, line.slice(colon + 1).trim());
  }
  const { type, parameters } = parseHeader(headers.get('content-disposition'), invalidImportRequest);
  const name = parameters.get('name');
  const filename = parameters.get('filename');
  if (type !== 'form-data' || parameters.size !== (filename === undefined ? 1 : 2)
    || (name !== 'file' && name !== 'formToken') || (name === 'file') !== (filename !== undefined)) {
    throw invalidImportRequest();
  }
  return { name, filename };
}

function parseMultipart(body, boundary) {
  // Accept standard browser/curl delimiters and at most a file plus a form grant.
  const opening = Buffer.from(`--${boundary}`);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const startsWith = (bytes, offset) => body.subarray(offset, offset + bytes.length).equals(bytes);
  const crlf = Buffer.from('\r\n');
  const headerEnd = Buffer.from('\r\n\r\n');
  const final = Buffer.from('--');
  if (!startsWith(opening, 0)) throw invalidImportRequest();
  const fields = new Map();
  let filename;
  let position = opening.length;

  while (fields.size < 2 && startsWith(crlf, position)) {
    const headersStart = position + crlf.length;
    const headersEnd = body.indexOf(headerEnd, headersStart);
    if (headersEnd < 0 || headersEnd - headersStart > 2048) throw invalidImportRequest();
    const part = parsePartHeaders(body.subarray(headersStart, headersEnd));
    if (fields.has(part.name)) throw invalidImportRequest();
    const dataStart = headersEnd + headerEnd.length;
    let next = body.indexOf(delimiter, dataStart);
    while (next >= 0) {
      position = next + delimiter.length;
      const finalEnd = position + final.length;
      const closed = startsWith(final, position)
        && (finalEnd === body.length || startsWith(crlf, finalEnd));
      if (closed || startsWith(crlf, position)) {
        fields.set(part.name, body.subarray(dataStart, next));
        if (part.name === 'file') filename = part.filename;
        if (closed) {
          if (!fields.has('file') || body.length > finalEnd + crlf.length) throw invalidImportRequest();
          const grant = fields.get('formToken');
          const formToken = grant && (grant.length === 43 ? grant.toString('latin1') : '');
          return { kml: fields.get('file'), filename, formToken };
        }
        break;
      }
      next = body.indexOf(delimiter, position);
    }
    if (next < 0) throw invalidImportRequest();
  }
  throw invalidImportRequest();
}

export function readImportPayload(body, { type, boundary }, maxBytes) {
  if (!Buffer.isBuffer(body) || !body.length) throw invalidImportRequest();
  if (type === 'multipart/form-data') return parseMultipart(body, boundary);
  if (type === 'application/x-www-form-urlencoded') return parseUrlEncoded(body, maxBytes);
  return { kml: body };
}

export function decodeKml(bytes, maxBytes, { type }) {
  if (bytes.length > maxBytes) throw importTooLarge();
  const invalidUtf8 = type === 'application/x-www-form-urlencoded' ? invalidImportRequest
    : () => new KmlImportError(400, 'INVALID_KML', 'Submit a well-formed UTF-8 KML document.');
  const kml = decodeUtf8(bytes, invalidUtf8);
  return kml.startsWith('\uFEFF') ? { kml: kml.slice(1), bytes: bytes.subarray(3) } : { kml, bytes };
}

export function safeKmlFilename(filename = '') {
  const basename = filename.slice(-512).split(/[\\/]/).at(-1);
  const stem = basename.trim().replace(/\.kml$/i, '').replace(/[^a-zA-Z0-9 ._-]+/g, '_')
    .slice(0, 91).replace(/^[. ]+|[. ]+$/g, '');
  if (!stem) return 'import.kml';
  const reserved = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(stem);
  return `${reserved ? '_' : ''}${stem}.kml`;
}

export function readRedemptionToken(body) {
  let request;
  try {
    request = JSON.parse(UTF8.decode(body));
  } catch {
    throw invalidImportRequest();
  }
  if (!request || typeof request.token !== 'string' || Object.keys(request).length !== 1) {
    throw invalidImportRequest();
  }
  return request.token;
}
