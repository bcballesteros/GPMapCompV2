import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createApp } from '../app.js';
import { readKmlImportConfig } from '../config/kmlImport.js';
import { createKmlImportStore } from '../services/kmlImportStore.js';

const appOrigin = 'https://maps.example.test';
const apiKey = Buffer.alloc(32, 1).toString('base64url');
const authorization = `Bearer ${apiKey}`;
const MIB = 1024 * 1024;
const rawType = 'application/vnd.google-earth.kml+xml';
const kml = '<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><name>Map &amp; &#x1F30F;</name></Placemark></kml>';

function enabledConfig(settings = {}) {
  return readKmlImportConfig({
    KML_IMPORT_ENABLED: 'true', KML_IMPORT_APP_ORIGIN: appOrigin, KML_IMPORT_API_KEY: apiKey,
    ...Object.fromEntries(Object.entries(settings).map(([key, value]) => [`KML_IMPORT_${key}`, value])),
  });
}

async function withServer(run, settings = {}, config = enabledConfig(settings)) {
  const server = createServer(createApp({ kmlImportConfig: config }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`, server);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

function post(base, path = '', { type, auth, body, headers } = {}) {
  return fetch(`${base}/api/import/kml${path}`, {
    method: 'POST', redirect: 'manual', body,
    headers: { ...(type && { 'content-type': type }), ...(auth && { authorization: auth }), ...headers },
    ...(body instanceof ReadableStream && { duplex: 'half' }),
  });
}

function submit(base, body = kml, options = {}) {
  return post(base, '', { type: rawType, auth: authorization, body, ...options });
}

function redeem(base, token) {
  return post(base, '/redeem', { type: 'application/json', body: JSON.stringify({ token }) });
}

function assertPrivate(response) {
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}

async function assertError(response, status, code) {
  assert.equal(response.status, status);
  assertPrivate(response);
  const body = await response.json();
  assert.equal(body.success, false);
  assert.equal(body.error.code, code);
  return body;
}

function extractToken(importUrl) {
  const url = new URL(importUrl);
  assert.equal(url.origin, appOrigin);
  assert.equal(url.pathname, '/GPMapCompV2/');
  assert.equal(url.search, '');
  assert.match(url.hash, /^#import=[A-Za-z0-9_-]{43}$/);
  return url.hash.slice('#import='.length);
}

async function issuedToken(response, expiresIn = 900) {
  assert.equal(response.status, 201);
  assertPrivate(response);
  const created = await response.json();
  assert.equal(created.success, true);
  assert.equal(created.expiresIn, expiresIn);
  return extractToken(created.importUrl);
}

async function formToken(base, expiresIn = 120) {
  const response = await post(base, '/form-token', { auth: authorization });
  assert.equal(response.status, 201);
  assertPrivate(response);
  const issued = await response.json();
  assert.equal(issued.expiresIn, expiresIn);
  assert.match(issued.formToken, /^[A-Za-z0-9_-]{43}$/);
  return issued.formToken;
}

test('raw KML returns a temporary URL derived only from the configured origin', async () => {
  await withServer(async base => {
    const token = await issuedToken(await submit(base, kml, {
      headers: { host: 'untrusted.example.test', 'x-forwarded-host': 'untrusted.example.test', 'x-forwarded-proto': 'http' },
    }));
    const response = await redeem(base, token);
    assertPrivate(response);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, filename: 'import.kml', kml });
    assert.deepEqual(await (await redeem(base, token)).json(), { success: true, filename: 'import.kml', kml });
  });
});

test('multipart file and URL-encoded fields are accepted with safe filename metadata', async () => {
  await withServer(async base => {
    const form = new FormData();
    form.set('file', new Blob([kml], { type: rawType }), '../places/<regional>.KML');
    const multiToken = await issuedToken(await post(base, '', { auth: authorization, body: form }));
    assert.deepEqual(await (await redeem(base, multiToken)).json(), { success: true, filename: '_regional_.kml', kml });

    const encoded = new URLSearchParams({ kml, filename: 'C:\\fakepath\\province + city.kml' });
    const encodedToken = await issuedToken(await post(base, '', { auth: authorization, body: encoded }));
    assert.deepEqual(await (await redeem(base, encodedToken)).json(), { success: true, filename: 'province _ city.kml', kml });

    const boundaryKml = '<kml><description>\r\n--fixture-boundary-like text\r\n</description></kml>';
    const boundary = 'fixture-boundary';
    const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="roads.kml"\r\n\r\n${boundaryKml}\r\n--${boundary}--\r\n`;
    const boundaryToken = await issuedToken(await submit(base, multipart, { type: `multipart/form-data; boundary="${boundary}"` }));
    assert.deepEqual(await (await redeem(base, boundaryToken)).json(), { success: true, filename: 'roads.kml', kml: boundaryKml });
  });
});

test('browser form grants produce empty 303 responses and work only once', async () => {
  await withServer(async base => {
    const grant = await formToken(base);
    await assertError(await redeem(base, grant), 410, 'IMPORT_GONE');
    const body = new URLSearchParams({ kml, formToken: grant });
    const responses = await Promise.all([post(base, '', { body }), post(base, '', { body })]);
    assert.deepEqual(responses.map(response => response.status).sort(), [303, 401]);
    const redirect = responses.find(response => response.status === 303);
    assertPrivate(redirect);
    assert.equal(await redirect.text(), '');
    const token = extractToken(redirect.headers.get('location'));
    assert.equal((await redeem(base, token)).status, 200);
    await assertError(responses.find(response => response.status === 401), 401, 'UNAUTHORIZED');

    const multipart = new FormData();
    multipart.set('formToken', await formToken(base));
    multipart.set('file', new Blob([kml], { type: rawType }), 'map.kml');
    const browser = await post(base, '', { body: multipart, headers: { origin: 'https://integrator.example.test' } });
    assert.equal(browser.status, 303);
    assertPrivate(browser);
    assert.equal((await redeem(base, extractToken(browser.headers.get('location')))).status, 200);
  });
});

test('concurrent requests for the same link return the dataset', async () => {
  await withServer(async base => {
    const token = await issuedToken(await submit(base));
    const responses = await Promise.all([redeem(base, token), redeem(base, token)]);
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).kml, kml);
    }
  });
});

test('backpressured redemptions occupy slots until completion or disconnect', async () => {
  await withServer(async (base, server) => {
    const token = await issuedToken(await submit(base, `<kml>${'x'.repeat(5 * MIB)}</kml>`));
    const sockets = [];
    const closed = [];
    server.on('request', (req, res) => {
      if (req.headers['x-slow-fixture']) closed.push(new Promise(resolve => res.once('close', resolve)));
    });
    function slowRedeem() {
      return new Promise((resolve, reject) => {
        const client = request(`${base}/api/import/kml/redeem`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-slow-fixture': 'yes' },
        }, response => {
          response.pause();
          resolve(response.statusCode);
        });
        sockets.push(client);
        client.on('error', reject);
        client.end(JSON.stringify({ token }));
      });
    }
    try {
      assert.deepEqual(await Promise.all([slowRedeem(), slowRedeem()]), [200, 200]);
      const limited = await redeem(base, token);
      assert.equal(limited.headers.get('retry-after'), '1');
      await assertError(limited, 429, 'TOO_MANY_ACTIVE_REQUESTS');
    } finally {
      for (const client of sockets) client.destroy();
      await Promise.all(closed);
    }
    const response = await redeem(base, token);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).kml.length, 5 * MIB + 11);
  });
});

test('expired import and form tokens fail and no longer occupy storage capacity', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await withServer(async base => {
    const token = await issuedToken(await submit(base), 1);
    const grant = await formToken(base, 1);
    await assertError(await submit(base), 503, 'IMPORT_CAPACITY');
    await assertError(await post(base, '/form-token', { auth: authorization }), 503, 'IMPORT_CAPACITY');

    now += 999;
    assert.equal((await (await redeem(base, token)).json()).kml, kml);
    now += 1;
    await assertError(await redeem(base, token), 410, 'IMPORT_GONE');
    await assertError(await post(base, '', { body: new URLSearchParams({ kml, formToken: grant }) }), 401, 'UNAUTHORIZED');
    assert.notEqual(await issuedToken(await submit(base), 1), token);
    assert.notEqual(await formToken(base, 1), grant);
  }, { TTL_SECONDS: '1', FORM_TOKEN_TTL_SECONDS: '1', MAX_OUTSTANDING: '1', MAX_FORM_TOKENS: '1' });
});

test('expired entries are swept on a timer and the timer stops when the store empties', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 });
  const date = t.mock.method(Date, 'now', Date.now);
  const store = createKmlImportStore(enabledConfig({ TTL_SECONDS: '1', FORM_TOKEN_TTL_SECONDS: '1' }));
  const token = store.save(Buffer.from(kml), 'map.kml');
  const grant = store.issueFormToken();
  const beforeSweep = date.mock.callCount();
  t.mock.timers.tick(30_000);
  assert.equal(date.mock.callCount(), beforeSweep + 1);
  t.mock.timers.tick(30_000);
  assert.equal(date.mock.callCount(), beforeSweep + 1);
  assert.equal(store.redeem(token), undefined);
  assert.throws(() => store.requireFormToken(grant), { code: 'UNAUTHORIZED' });
});

test('missing credentials, wrong credentials, malformed tokens, and unknown valid tokens are rejected', async () => {
  await withServer(async base => {
    await assertError(await submit(base, kml, { auth: null }), 401, 'UNAUTHORIZED');
    await assertError(await submit(base, kml, { auth: 'Bearer wrong' }), 401, 'UNAUTHORIZED');
    await assertError(await post(base, '', { body: new URLSearchParams({ kml }) }), 401, 'UNAUTHORIZED');
    await assertError(await post(base, '/form-token'), 401, 'UNAUTHORIZED');
    await assertError(await post(base, '/form-token', { auth: authorization, body: 'data' }), 400, 'INVALID_REQUEST');
    await assertError(await redeem(base, 'malformed'), 400, 'INVALID_REQUEST');
    await assertError(await redeem(base, Buffer.alloc(32, 2).toString('base64url')), 410, 'IMPORT_GONE');
    await assertError(await post(base, '/redeem', { type: 'application/json', body: '{"token":' }), 400, 'INVALID_REQUEST');
    await assertError(await post(base, '/redeem', { type: 'application/json', body: JSON.stringify({ token: apiKey, other: true }) }), 400, 'INVALID_REQUEST');
    await assertError(await post(base, `/redeem?token=${apiKey}`, { type: 'application/json', body: '{}' }), 400, 'INVALID_REQUEST');
    const grant = await formToken(base);
    const body = new URLSearchParams({ kml, formToken: grant });
    await assertError(await post(base, '', { auth: 'Bearer wrong', body }), 401, 'UNAUTHORIZED');
    await assertError(await post(base, '', { auth: authorization, body }), 400, 'INVALID_REQUEST');
    assert.equal((await post(base, '', { body })).status, 303);
  });
});

test('unsupported request types and malformed XML and form bodies have bounded generic errors', async t => {
  const log = t.mock.method(console, 'error', () => {});
  await withServer(async base => {
    for (const type of ['application/json', 'application/zip', 'text/xml; charset=UTF-16', 'application/xml; charset=']) {
      await assertError(await submit(base, kml, { type }), 415, 'UNSUPPORTED_MEDIA_TYPE');
    }
    await assertError(await submit(base, kml, { headers: { 'content-encoding': 'gzip' } }), 415, 'UNSUPPORTED_MEDIA_TYPE');
    await assertError(await submit(base, ''), 400, 'INVALID_REQUEST');
    for (const body of [
      '<kml><Placemark></kml>', '<kml/>extra', '<kml/><kml/>', '<xml/>', '<kml xmlns="https://example.test"/>',
      '<other:kml/>', '<kml><p:name/></kml>', '<kml a="a" a="b"/>', '<kml a="1"b="2"/>',
      '<kml xmlns:a="urn:ns" xmlns:b="urn:ns" a:n="1" b:n="2"/>', '<kml>&custom;</kml>',
      '<kml name="&custom;"/>',
      '<kml>&#0;</kml>', '<kml><!-- bad--comment --></kml>', '<kml>]]></kml>',
      Uint8Array.from([60, 107, 109, 108, 62, 0xff, 60, 47, 107, 109, 108, 62]),
    ]) {
      const error = await assertError(await submit(base, body), 400, 'INVALID_KML');
      assert.equal(error.error.message, 'Submit a well-formed UTF-8 KML document.');
    }
    await assertError(await submit(base, kml, { type: 'multipart/form-data' }), 400, 'INVALID_REQUEST');
    const incomplete = '--test\r\nContent-Disposition: form-data; name="file"; filename="x.kml"\r\n\r\n<kml/>\r\n--test';
    await assertError(await submit(base, incomplete, { type: 'multipart/form-data; boundary=test' }), 400, 'INVALID_REQUEST');
    const twoEndMarkers = '--test\r\nContent-Disposition: form-data; name="file"; filename="x.kml"\r\n\r\n<kml>\r\n--test--\r\n</kml>\r\n--test--\r\n';
    await assertError(await submit(base, twoEndMarkers, { type: 'multipart/form-data; boundary=test' }), 400, 'INVALID_REQUEST');
    const file = new Blob([kml]);
    const multiple = new FormData();
    multiple.append('file', file, 'a.kml');
    multiple.append('file', file, 'b.kml');
    await assertError(await post(base, '', { auth: authorization, body: multiple }), 400, 'INVALID_REQUEST');
    for (const body of ['kml=%oops', 'kml=%C0%80', 'kml=%3Ckml%2F%3E&kml=%3Ckml%2F%3E', 'wrong=value']) {
      await assertError(await submit(base, body, { type: 'application/x-www-form-urlencoded' }), 400, 'INVALID_REQUEST');
    }
  });
  assert.equal(log.mock.callCount(), 0);
});

test('XML limits include the boundary and identify the exceeded resource', async () => {
  const nested = depth => '<kml>' + '<Folder>'.repeat(depth - 1) + '</Folder>'.repeat(depth - 1) + '</kml>';
  const attributed = count => '<kml' + Array.from({ length: count }, (_, i) => ` a${i}="value"`).join('') + '/>';
  const namespaced = length => `<kml xmlns:a="${'u'.repeat(length)}" xmlns:b="urn:survey" a:name="x" b:name="y"/>`;
  await withServer(async base => {
    for (const [fixture, limit, message] of [
      [nested, 128, 'nesting limit of 128 levels'],
      [attributed, 128, '128 XML attributes per element'],
      [namespaced, 4096, '4096 characters per XML namespace declaration'],
    ]) {
      await issuedToken(await submit(base, fixture(limit)));
      const error = await assertError(await submit(base, fixture(limit + 1)), 400, 'KML_TOO_COMPLEX');
      assert.ok(error.error.message.includes(message));
    }
  });
});

test('DTD, external entities, processing instructions, and XInclude are rejected as unsafe', async () => {
  await withServer(async base => {
    for (const body of [
      '<!DOCTYPE kml SYSTEM "https://example.test/external.dtd"><kml/>',
      '<!DOCTYPE kml [<!ENTITY xxe SYSTEM "file:///private">]><kml>&xxe;</kml>',
      '<?xml-stylesheet href="https://example.test/remote.xsl"?><kml/>',
      '<kml xmlns:xi="http://www.w3.org/2001/XInclude"><xi:include href="https://example.test/map.kml"/></kml>',
    ]) await assertError(await submit(base, body), 400, 'UNSAFE_XML');

    const inertXml = '<?xml version="1.0"?><!-- <!DOCTYPE kml> --><k:kml xmlns:k="http://www.opengis.net/kml/2.2"><k:description><![CDATA[<!DOCTYPE text> &example;]]></k:description></k:kml>';
    const token = await issuedToken(await submit(base, inertXml, { type: 'text/xml; charset=utf-8' }));
    assert.equal((await (await redeem(base, token)).json()).kml, inertXml);
  });
});

test('transport and decoded KML limits apply to each supported request format', async () => {
  await withServer(async base => {
    const big = `<kml>${'🌏'.repeat(70)}</kml>`;
    await assertError(await submit(base, big), 413, 'PAYLOAD_TOO_LARGE');
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from(big));
      controller.close();
    } });
    await assertError(await submit(base, stream), 413, 'PAYLOAD_TOO_LARGE');
    const multipart = new FormData();
    multipart.set('file', new Blob([big]), 'map.kml');
    await assertError(await post(base, '', { auth: authorization, body: multipart }), 413, 'PAYLOAD_TOO_LARGE');
    await assertError(await post(base, '', { auth: authorization, body: new URLSearchParams({ kml: big }) }), 413, 'PAYLOAD_TOO_LARGE');
    const exact = `<kml>${'\u{1F30F}'.repeat(61)} </kml>`;
    assert.equal(Buffer.byteLength(exact), 256);
    const escapeBytes = value => Array.from(Buffer.from(value), byte => `%${byte.toString(16).padStart(2, '0')}`).join('');
    const type = 'application/x-www-form-urlencoded';
    const escaped = await issuedToken(await submit(base, `kml=${escapeBytes(exact)}`, { type }));
    assert.equal((await (await redeem(base, escaped)).json()).kml, exact);
    await assertError(await submit(base, `kml=${escapeBytes(`${exact} `)}`, { type }), 413, 'PAYLOAD_TOO_LARGE');
    await assertError(await submit(base, `kml=${exact}&filename=${'x'.repeat(4096)}`, { type }), 413, 'PAYLOAD_TOO_LARGE');
    await assertError(await submit(base, 'kml=' + 'x'.repeat(3 * 256 + 4096), { type }), 413, 'PAYLOAD_TOO_LARGE');
    const exactMultipart = new FormData();
    exactMultipart.set('file', new Blob([exact]), 'map.kml');
    await issuedToken(await post(base, '', { auth: authorization, body: exactMultipart }));
    const multipartOverhead = `--test\r\nContent-Disposition: form-data; name="file"; filename="${'x'.repeat(8192)}"\r\n\r\n${exact}\r\n--test--\r\n`;
    await assertError(await submit(base, multipartOverhead, { type: 'multipart/form-data; boundary=test' }), 413, 'PAYLOAD_TOO_LARGE');
    await assertError(await post(base, '/redeem', { type: 'application/json', body: 'x'.repeat(1025) }), 413, 'PAYLOAD_TOO_LARGE');
    await issuedToken(await submit(base));
  }, { MAX_BYTES: '256' });
});

test('default decoded boundary is 20 MiB and streamed JSON preserves split UTF-8 and escaping', async () => {
  const config = enabledConfig();
  assert.equal(config.maxBytes, 20 * MIB);
  assert.equal(config.maxStoredBytes, 128 * MIB);
  assert.equal(config.maxOutstanding, 16);
  const exact = Buffer.alloc(config.maxBytes, 'x');
  exact.write('<kml>');
  exact.write('\u{1F30F}"\\\r\n\t', 64 * 1024 - 1);
  exact.write('</kml>', exact.length - 6);
  await withServer(async base => {
    const token = await issuedToken(await submit(base, exact));
    const result = await redeem(base, token);
    assert.equal(result.status, 200);
    assert.match(result.headers.get('content-type'), /^application\/json/);
    assert.equal((await result.json()).kml, exact.toString('utf8'));
    const oversized = new ReadableStream({ start(controller) {
      controller.enqueue(exact);
      controller.enqueue(Buffer.from(' '));
      controller.close();
    } });
    await assertError(await submit(base, oversized), 413, 'PAYLOAD_TOO_LARGE');
  }, {}, config);
});

test('aggregate byte capacity remains occupied after retrieval and is reclaimed at expiry', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const maxBytes = String(Buffer.byteLength(kml));
  await withServer(async base => {
    const token = await issuedToken(await submit(base));
    await assertError(await submit(base, '<kml/>'), 503, 'IMPORT_CAPACITY');
    assert.equal((await redeem(base, token)).status, 200);
    await assertError(await submit(base, '<kml/>'), 503, 'IMPORT_CAPACITY');
    now += 900_000;
    await issuedToken(await submit(base));
  }, { MAX_BYTES: maxBytes, MAX_STORED_BYTES: maxBytes });
});

test('dataset and form grant counts have independent capacities', async () => {
  await withServer(async base => {
    const grant = await formToken(base);
    await assertError(await post(base, '/form-token', { auth: authorization }), 503, 'IMPORT_CAPACITY');
    const body = new URLSearchParams({ kml, formToken: grant });
    const accepted = await post(base, '', { body });
    assert.equal(accepted.status, 303);
    const secondGrant = await formToken(base);
    const second = new URLSearchParams({ kml, formToken: secondGrant });
    await assertError(await post(base, '', { body: second }), 503, 'IMPORT_CAPACITY');
    await assertError(await post(base, '/form-token', { auth: authorization }), 503, 'IMPORT_CAPACITY');
    assert.equal((await redeem(base, extractToken(accepted.headers.get('location')))).status, 200);
  }, { MAX_OUTSTANDING: '1', MAX_FORM_TOKENS: '1' });
});

test('submission and redemption rate limits are independent and include failed attempts', async () => {
  await withServer(async base => {
    const token = await issuedToken(await submit(base));
    await assertError(await submit(base, kml, { auth: null }), 401, 'UNAUTHORIZED');
    const limited = await submit(base);
    assert.match(limited.headers.get('retry-after'), /^\d+$/);
    await assertError(limited, 429, 'RATE_LIMITED');
    assert.equal((await redeem(base, token)).status, 200);
    await assertError(await redeem(base, token), 429, 'RATE_LIMITED');
    await formToken(base);
  }, { SUBMISSIONS_PER_MINUTE: '2', REDEMPTIONS_PER_MINUTE: '1' });
});

test('a pending upload occupies an in-flight slot without blocking redemption', async () => {
  await withServer(async (base, server) => {
    const token = await issuedToken(await submit(base));
    const entered = new Promise(resolve => server.on('request', req => {
      if (req.headers['x-upload-fixture']) resolve();
    }));
    let pending;
    const completed = new Promise((resolve, reject) => {
      pending = request(`${base}/api/import/kml`, {
        method: 'POST', headers: { 'content-type': rawType, authorization, 'content-length': 6, 'x-upload-fixture': 'yes' },
      }, response => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      });
      pending.on('error', reject);
      pending.write('<kml');
    });
    try {
      await entered;
      await assertError(await submit(base), 429, 'TOO_MANY_ACTIVE_REQUESTS');
      assert.equal((await redeem(base, token)).status, 200);
    } finally {
      pending.end('/>');
      assert.equal(await completed, 201);
    }
    await issuedToken(await submit(base));
  }, { MAX_IN_FLIGHT: '1' });
});

test('HTTP import origins must be explicitly enabled and private or loopback', async () => {
  const intranet = 'http://192.168.8.87:5173';
  for (const APP_ORIGIN of [intranet, 'http://localhost:5173', 'http://127.0.0.1',
    'http://[::1]', 'http://[fd00::1]', 'http://10.0.0.1', 'http://172.31.0.1']) {
    assert.equal(enabledConfig({ APP_ORIGIN }).misconfigured, true);
    assert.equal(enabledConfig({ APP_ORIGIN, ALLOW_INSECURE_HTTP: 'true' }).enabled, true);
  }
  for (const APP_ORIGIN of ['http://maps.example.test', 'http://8.8.8.8', 'http://172.32.0.1',
    'http://[2001:db8::1]', 'http://localhost.evil.test', 'http://192.168.8.87/path',
    'http://user@192.168.8.87']) {
    assert.equal(enabledConfig({ APP_ORIGIN, ALLOW_INSECURE_HTTP: 'true' }).misconfigured, true);
  }
  assert.equal(enabledConfig({ APP_ORIGIN: intranet, ALLOW_INSECURE_HTTP: 'false' }).misconfigured, true);

  await withServer(async base => {
    const headers = { host: 'untrusted.example.test', 'x-forwarded-host': 'untrusted.example.test', 'x-forwarded-proto': 'https' };
    await assertError(await submit(base, kml, { auth: null, headers }), 401, 'UNAUTHORIZED');
    const response = await submit(base, kml, { headers });
    assert.equal(response.status, 201);
    assertPrivate(response);
    const { importUrl } = await response.json();
    assert.equal(new URL(importUrl).origin, intranet);
    assert.equal(new URL(importUrl).pathname, '/GPMapCompV2/');
    assert.deepEqual(await (await redeem(base, new URL(importUrl).hash.slice(8))).json(),
      { success: true, filename: 'import.kml', kml });

    const body = new URLSearchParams({ kml, formToken: await formToken(base) });
    const redirect = await post(base, '', { body });
    assert.equal(redirect.status, 303);
    assert.match(redirect.headers.get('location'), /^http:\/\/192\.168\.8\.87:5173\/GPMapCompV2\/#import=/);
    await assertError(await post(base, '', { body }), 401, 'UNAUTHORIZED');
  }, { APP_ORIGIN: intranet, ALLOW_INSECURE_HTTP: 'true' });
});

test('disabled and misconfigured import leave health and Share available', async () => {
  assert.equal(readKmlImportConfig({}).enabled, false);
  for (const [config, status, code] of [
    [readKmlImportConfig({}), 404, 'NOT_FOUND'],
    [enabledConfig({ APP_ORIGIN: 'http://192.168.8.87:5173' }), 503, 'IMPORT_UNAVAILABLE'],
    [enabledConfig({ APP_ORIGIN: 'http://maps.example.test' }), 503, 'IMPORT_UNAVAILABLE'],
    [enabledConfig({ API_KEY: 'short-secret' }), 503, 'IMPORT_UNAVAILABLE'],
  ]) {
    await withServer(async base => {
      await assertError(await submit(base), status, code);
      await assertError(await post(base, '/form-token', { auth: authorization }), status, code);
      await assertError(await redeem(base, apiKey), status, code);
      const health = await fetch(`${base}/api/health`);
      assert.deepEqual(await health.json(), { status: 'ok', service: 'GPMapCompV2 API' });
      const share = await fetch(`${base}/api/share`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      assert.equal(share.status, 400);
      assert.equal((await share.json()).error.code, 'INVALID_REQUEST');
      const publicShare = await fetch(`${base}/share/invalid-token`);
      assert.equal(publicShare.status, 404);
      assert.equal((await publicShare.json()).error.code, 'SHARED_MAP_NOT_FOUND');
    }, {}, config);
  }
});
