import { isIP } from 'node:net';

const MIB = 1024 * 1024;
export const KML_IMPORT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function integerSetting(source, name, fallback, maximum) {
  const raw = source[`KML_IMPORT_${name}`];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > maximum) {
    throw new Error('Invalid KML import limit.');
  }
  return value;
}

function isPrivateHttpHost(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  if (hostname.startsWith('[')) return /^\[f[cd][0-9a-f]{2}:/i.test(hostname);
  if (isIP(hostname) !== 4) return false;
  const [first, second] = hostname.split('.').map(Number);
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168);
}

export function readKmlImportConfig(source = process.env) {
  if (source.KML_IMPORT_ENABLED !== 'true') return { enabled: false };

  try {
    const appOrigin = new URL(source.KML_IMPORT_APP_ORIGIN);
    const apiKey = source.KML_IMPORT_API_KEY;
    const allowHttp = appOrigin.protocol === 'http:' && source.KML_IMPORT_ALLOW_INSECURE_HTTP === 'true'
      && isPrivateHttpHost(appOrigin.hostname);
    if ((!allowHttp && appOrigin.protocol !== 'https:') || appOrigin.href !== `${appOrigin.origin}/`
      || !KML_IMPORT_TOKEN_PATTERN.test(apiKey)) {
      throw new Error('Invalid KML import origin or key.');
    }

    const limit = (name, fallback, maximum) => integerSetting(source, name, fallback, maximum);
    const maxBytes = limit('MAX_BYTES', 20 * MIB, 32 * MIB);
    const maxStoredBytes = limit('MAX_STORED_BYTES', 128 * MIB, 256 * MIB);
    if (maxBytes > maxStoredBytes) throw new Error('Invalid KML import storage limit.');

    return {
      enabled: true,
      appUrl: new URL('/GPMapCompV2/', appOrigin).href,
      apiKey,
      ttlSeconds: limit('TTL_SECONDS', 900, 3600),
      formTtlSeconds: limit('FORM_TOKEN_TTL_SECONDS', 120, 300),
      maxBytes,
      maxStoredBytes,
      maxOutstanding: limit('MAX_OUTSTANDING', 16, 256),
      maxFormTokens: limit('MAX_FORM_TOKENS', 64, 1024),
      maxInFlight: limit('MAX_IN_FLIGHT', 2, 4),
      submissionsPerMinute: limit('SUBMISSIONS_PER_MINUTE', 60, 600),
      redemptionsPerMinute: limit('REDEMPTIONS_PER_MINUTE', 120, 1200),
      formTokensPerMinute: limit('FORM_TOKENS_PER_MINUTE', 30, 600),
    };
  } catch {
    return { enabled: false, misconfigured: true };
  }
}
