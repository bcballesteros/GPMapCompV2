import { StringDecoder } from 'node:string_decoder';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { KML_IMPORT_TOKEN_PATTERN } from '../config/kmlImport.js';
import { KmlImportError, unauthorizedImport } from '../services/kmlImportError.js';
import {
  decodeKml, invalidImportRequest, readImportPayload, readRedemptionToken, safeKmlFilename,
} from '../services/kmlImportPayload.js';
import { validateKmlXml } from '../services/kmlImportXml.js';

function capacityError(res) {
  res.set('Retry-After', '5');
  return new KmlImportError(503, 'IMPORT_CAPACITY', 'Temporary import capacity is full. Try again later.');
}

function* datasetJson({ filename, kml }) {
  yield `{"success":true,"filename":${JSON.stringify(filename)},"kml":"`;
  const decoder = new StringDecoder('utf8');
  const chunkSize = 64 * 1024;
  for (let offset = 0; offset < kml.length; offset += chunkSize) {
    const chunk = decoder.write(kml.subarray(offset, offset + chunkSize));
    yield JSON.stringify(chunk).slice(1, -1);
  }
  yield '"}';
}

export function createKmlImportController(config, store) {
  return {
    submit(req, res) {
      if (res.headersSent || res.destroyed) return;
      const media = res.locals.kmlImportMedia;
      const { kml: payload, filename, formToken } = readImportPayload(req.body, media, config.maxBytes);
      req.body = undefined;
      if (req.get('authorization') === undefined) {
        if (!KML_IMPORT_TOKEN_PATTERN.test(formToken ?? '')) throw unauthorizedImport();
        store.requireFormToken(formToken);
      } else if (formToken !== undefined) {
        throw invalidImportRequest();
      }

      const { kml, bytes } = decodeKml(payload, config.maxBytes, media);
      validateKmlXml(kml);
      const token = store.save(bytes, safeKmlFilename(filename), formToken);
      if (!token) throw capacityError(res);

      const importUrl = `${config.appUrl}#import=${token}`;
      if (formToken !== undefined) return res.set('Location', importUrl).status(303).end();
      return res.status(201).json({ success: true, importUrl, expiresIn: config.ttlSeconds });
    },

    issueFormToken(req, res) {
      const length = req.get('content-length');
      if (req.get('transfer-encoding') !== undefined || (length !== undefined && length !== '0')) {
        throw invalidImportRequest();
      }
      const formToken = store.issueFormToken();
      if (!formToken) throw capacityError(res);
      return res.status(201).json({ success: true, formToken, expiresIn: config.formTtlSeconds });
    },

    redeem(req, res) {
      if (res.headersSent || res.destroyed) return;
      const token = readRedemptionToken(req.body);
      if (!KML_IMPORT_TOKEN_PATTERN.test(token)) throw invalidImportRequest();
      const dataset = store.redeem(token);
      if (!dataset) {
        throw new KmlImportError(410, 'IMPORT_GONE', 'The import link is invalid or expired.');
      }
      res.type('json');
      return pipeline(Readable.from(datasetJson(dataset)), res);
    },
  };
}
