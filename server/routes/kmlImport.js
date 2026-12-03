import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { createKmlImportController } from '../controllers/kmlImportController.js';
import { KmlImportError, unauthorizedImport } from '../services/kmlImportError.js';
import { importTooLarge, invalidImportRequest, readImportMediaType } from '../services/kmlImportPayload.js';
import { createKmlImportStore } from '../services/kmlImportStore.js';

const REQUEST_TIMEOUT_MS = 15_000;

function sendError(res, error) {
  return res.status(error.status).json({ success: false, error: { code: error.code, message: error.message } });
}

function limitRate(maxPerMinute) {
  let windowEnd = 0;
  let attempts = 0;
  return (req, res, next) => {
    const now = performance.now();
    if (now >= windowEnd) {
      windowEnd = now + 60_000;
      attempts = 0;
    }
    if (attempts >= maxPerMinute) {
      res.set('Retry-After', String(Math.ceil((windowEnd - now) / 1000)));
      throw new KmlImportError(429, 'RATE_LIMITED', 'Too many import requests. Try again later.');
    }
    attempts++;
    next();
  };
}

function limitInFlight(maxInFlight) {
  let active = 0;
  return (req, res, next) => {
    if (active >= maxInFlight) {
      res.set('Retry-After', '1');
      throw new KmlImportError(429, 'TOO_MANY_ACTIVE_REQUESTS', 'Too many active import requests. Try again later.');
    }

    active++;
    const timer = setTimeout(() => {
      if (res.headersSent) return res.destroy();
      req.pause();
      res.set('Connection', 'close');
      sendError(res, new KmlImportError(408, 'REQUEST_TIMEOUT', 'The import request timed out.'));
    }, REQUEST_TIMEOUT_MS).unref();
    const release = () => {
      res.off('finish', release);
      res.off('close', release);
      clearTimeout(timer);
      active--;
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  };
}

function boundedBody(limit) {
  return (req, res, next) => {
    const declared = Number(req.get('content-length') ?? 0);
    if (declared > limit) throw importTooLarge();

    let body = Buffer.alloc(0);
    let size = 0;
    function cleanup() {
      req.off('data', read);
      req.off('end', done);
      req.off('error', failed);
      res.off('finish', cleanup);
      res.off('close', cleanup);
      body = undefined;
    }
    function read(chunk) {
      const needed = size + chunk.length;
      if (needed > limit) {
        cleanup();
        return next(importTooLarge());
      }
      if (needed > body.length) {
        const capacity = declared || Math.min(limit, Math.max(needed, body.length * 2, 64 * 1024));
        const expanded = Buffer.allocUnsafe(capacity);
        body.copy(expanded, 0, 0, size);
        body = expanded;
      }
      chunk.copy(body, size);
      size = needed;
    }
    function done() {
      req.body = body.subarray(0, size);
      cleanup();
      next();
    }
    function failed() {
      cleanup();
      if (!res.destroyed) res.destroy();
    }
    res.once('finish', cleanup);
    res.once('close', cleanup);
    req.once('end', done);
    req.once('error', failed);
    req.on('data', read);
  };
}

export function createKmlImportRouter(config) {
  const router = Router();
  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    next();
  });

  if (!config.enabled) {
    router.use((req, res) => config.misconfigured
      ? sendError(res, new KmlImportError(503, 'IMPORT_UNAVAILABLE', 'External KML import is unavailable.'))
      : sendError(res, new KmlImportError(404, 'NOT_FOUND', 'API route not found.')));
    return router;
  }

  const controller = createKmlImportController(config, createKmlImportStore(config));
  const apiKey = Buffer.from(config.apiKey);
  const limitUploads = limitInFlight(config.maxInFlight);
  const limitRedemptions = limitInFlight(config.maxInFlight);
  const bodyParsers = {
    raw: boundedBody(config.maxBytes),
    'multipart/form-data': boundedBody(config.maxBytes + 8 * 1024),
    'application/x-www-form-urlencoded': boundedBody(3 * config.maxBytes + 4 * 1024),
  };

  function requireApiKey(header) {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header ?? '');
    if (!match || !timingSafeEqual(apiKey, Buffer.from(match[1]))) throw unauthorizedImport();
  }

  router.post('/', limitRate(config.submissionsPerMinute), (req, res, next) => {
    const authorization = req.get('authorization');
    if (authorization !== undefined) requireApiKey(authorization);
    const media = readImportMediaType(req);
    if (!media.form && authorization === undefined) throw unauthorizedImport();
    res.locals.kmlImportMedia = media;
    next();
  }, limitUploads, (req, res, next) => {
    const { type, form } = res.locals.kmlImportMedia;
    return bodyParsers[form ? type : 'raw'](req, res, next);
  }, controller.submit);

  router.post('/form-token', limitRate(config.formTokensPerMinute), (req, res, next) => {
    requireApiKey(req.get('authorization'));
    next();
  }, controller.issueFormToken);

  router.post('/redeem', limitRate(config.redemptionsPerMinute), (req, res, next) => {
    readImportMediaType(req, { json: true });
    next();
  }, limitRedemptions, boundedBody(1024), controller.redeem);

  router.use((req, res) => sendError(res, new KmlImportError(404, 'NOT_FOUND', 'API route not found.')));
  router.use((error, req, res, next) => {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    if (!req.readableEnded) {
      req.pause();
      res.set('Connection', 'close');
    }
    if (error instanceof KmlImportError) {
      if (error.status === 401) res.set('WWW-Authenticate', 'Bearer');
      return sendError(res, error);
    }
    if (error.status === 400) return sendError(res, invalidImportRequest());
    return sendError(res, new KmlImportError(500, 'IMPORT_FAILED', 'The import request could not be completed.'));
  });
  return router;
}
