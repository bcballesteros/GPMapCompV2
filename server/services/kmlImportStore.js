import { randomBytes } from 'node:crypto';
import { unauthorizedImport } from './kmlImportError.js';

const CLEANUP_INTERVAL_MS = 30_000;

export function createKmlImportStore(config) {
  const imports = new Map();
  const formTokens = new Map();
  let storedBytes = 0;
  let cleanupTimer;

  function stopCleanupIfEmpty() {
    if (imports.size || formTokens.size) return;
    clearTimeout(cleanupTimer);
    cleanupTimer = undefined;
  }

  function deleteImport(token, entry) {
    imports.delete(token);
    storedBytes -= entry.kml.length;
  }

  function cleanup() {
    const now = Date.now();
    for (const [token, entry] of imports) {
      if (entry.expiresAt <= now) deleteImport(token, entry);
    }
    for (const [token, expiresAt] of formTokens) {
      if (expiresAt <= now) formTokens.delete(token);
    }
    stopCleanupIfEmpty();
  }

  function startCleanup() {
    cleanupTimer ??= setTimeout(() => {
      cleanupTimer = undefined;
      cleanup();
      if (imports.size || formTokens.size) startCleanup();
    }, CLEANUP_INTERVAL_MS).unref();
  }

  function createToken() {
    let token;
    do {
      token = randomBytes(32).toString('base64url');
    } while (imports.has(token) || formTokens.has(token));
    return token;
  }

  function requireFormToken(token) {
    if (!(formTokens.get(token) > Date.now())) throw unauthorizedImport();
  }

  return {
    issueFormToken() {
      cleanup();
      if (formTokens.size >= config.maxFormTokens) return undefined;
      const token = createToken();
      formTokens.set(token, Date.now() + config.formTtlSeconds * 1000);
      startCleanup();
      return token;
    },

    requireFormToken,

    save(kml, filename, formToken) {
      cleanup();
      if (formToken !== undefined) requireFormToken(formToken);
      const bytes = kml.length;
      if (imports.size >= config.maxOutstanding || storedBytes + bytes > config.maxStoredBytes) {
        return undefined;
      }

      const token = createToken();
      // Do not retain the unused portion of an upload buffer along with a dataset.
      const retained = kml.buffer.byteLength === bytes ? kml : Buffer.from(kml);
      imports.set(token, { kml: retained, filename, expiresAt: Date.now() + config.ttlSeconds * 1000 });
      storedBytes += bytes;
      formTokens.delete(formToken);
      startCleanup();
      return token;
    },

    redeem(token) {
      const entry = imports.get(token);
      if (!entry) return undefined;

      if (entry.expiresAt <= Date.now()) {
        deleteImport(token, entry);
        stopCleanupIfEmpty();
        return undefined;
      }
      return entry;
    },
  };
}
