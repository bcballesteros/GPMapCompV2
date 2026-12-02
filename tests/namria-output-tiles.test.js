import assert from 'node:assert/strict';
import test from 'node:test';
import { createNamriaTileRequests, NamriaOutputError } from '../src/services/namria-output-tiles.js';

const signal = new AbortController().signal;
const tile = name => `https://basemapserver.geoportal.gov.ph/tiles/v2/PGP/8/214/${name}.png`;

test('NAMRIA positive and confirmed 404 entries expire independently', async t => {
    let now = 0;
    const fetch = t.mock.method(globalThis, 'fetch', async url =>
        url === tile(116) ? new Response('png') : new Response('missing', { status: 404 }));
    const requests = createNamriaTileRequests({ now: () => now, successTtl: 50, missingTtl: 20 });
    const first = await requests.get(tile(116), signal);
    assert.equal(await requests.get(tile(117), signal), null);
    now = 19;
    assert.equal(await requests.get(tile(116), signal), first);
    assert.equal(await requests.get(tile(117), signal), null);
    assert.equal(fetch.mock.callCount(), 2);
    now = 20;
    assert.equal(await requests.get(tile(117), signal), null);
    assert.equal(fetch.mock.callCount(), 3);
    now = 50;
    assert.notEqual(await requests.get(tile(116), signal), first);
    assert.equal(fetch.mock.callCount(), 4);
});

test('NAMRIA cache evicts least recently used entries at count and byte limits', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async url =>
        url === tile(117) || url === tile(118) ? new Response(null, { status: 404 }) : new Response('png'));
    const boundedByEntries = createNamriaTileRequests({ maxEntries: 2 });
    const first = await boundedByEntries.get(tile(116), signal);
    await boundedByEntries.get(tile(117), signal);
    assert.equal(await boundedByEntries.get(tile(116), signal), first);
    await boundedByEntries.get(tile(118), signal);
    await boundedByEntries.get(tile(117), signal);
    assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [tile(116), tile(117), tile(118), tile(117)]);

    const boundedByBytes = createNamriaTileRequests({ maxBytes: 3 });
    const oldest = await boundedByBytes.get(tile(116), signal);
    await boundedByBytes.get(tile(119), signal);
    const newest = await boundedByBytes.get(tile(116), signal);
    assert.notEqual(newest, oldest);
    boundedByBytes.discard(tile(116), oldest);
    assert.equal(await boundedByBytes.get(tile(116), signal), newest);
    boundedByBytes.discard(tile(116), newest);
    assert.notEqual(await boundedByBytes.get(tile(116), signal), newest);
    const tooLarge = createNamriaTileRequests({ maxBytes: 2 });
    const oversized = await tooLarge.get(tile(116), signal);
    assert.notEqual(await tooLarge.get(tile(116), signal), oversized);
});

test('NAMRIA shares in-flight tiles and aborts unused queued and active requests', async t => {
    const active = new Map();
    const fetch = t.mock.method(globalThis, 'fetch', (url, { signal }) => new Promise((resolve, reject) => {
        active.set(url, { resolve, signal });
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const requests = createNamriaTileRequests({ concurrency: 1 });
    const a = new AbortController();
    const b = new AbortController();
    const c = new AbortController();
    const one = requests.get(tile(116), a.signal);
    const two = requests.get(tile(116), b.signal);
    const queued = requests.get(tile(117), c.signal);

    assert.equal(fetch.mock.callCount(), 1);
    const firstTransport = active.get(tile(116));
    a.abort();
    c.abort();
    await assert.rejects(one, { name: 'AbortError' });
    await assert.rejects(queued, { name: 'AbortError' });
    assert.equal(firstTransport.signal.aborted, false);
    firstTransport.resolve(new Response('png'));
    const cached = await two;
    assert.equal(await requests.get(tile(116), signal), cached);
    assert.equal(fetch.mock.callCount(), 1);

    const d = new AbortController();
    const interrupted = requests.get(tile(117), d.signal);
    const previous = active.get(tile(117));
    d.abort();
    const replacement = requests.get(tile(117), signal);
    await assert.rejects(interrupted, { name: 'AbortError' });
    assert.equal(previous.signal.aborted, true);
    const nextTransport = active.get(tile(117));
    assert.notEqual(nextTransport, previous);
    nextTransport.resolve(new Response('new'));
    assert.equal(await (await replacement).text(), 'new');
    assert.equal(fetch.mock.callCount(), 3);
});

test('NAMRIA stops queued and new requests on 429 and respects Retry-After', async t => {
    const start = Date.UTC(2026, 0, 1);
    for (const [header, delay] of [['7', 7000], [new Date(start + 20000).toUTCString(), 20000], [null, 30000]]) {
        let now = start;
        let nextStatus = 200;
        const fetch = t.mock.method(globalThis, 'fetch', async () => nextStatus === 200 ? new Response('png') :
            new Response('rate limited', { status: 429, headers: header ? { 'Retry-After': header } : {} }));
        try {
            const requests = createNamriaTileRequests({ now: () => now, concurrency: 1 });
            const cached = await requests.get(tile(116), signal);
            nextStatus = 429;
            const limitError = { message: /HTTP 429/, retryable: false };
            await Promise.all([
                assert.rejects(requests.get(tile(117), signal), limitError),
                assert.rejects(requests.get(tile(118), signal), limitError)
            ]);
            assert.equal(await requests.get(tile(116), signal), cached);
            now += delay - 1;
            await assert.rejects(requests.get(tile(117), signal), limitError);
            assert.equal(fetch.mock.callCount(), 2);
            now++;
            nextStatus = 200;
            assert.ok(await requests.get(tile(117), signal));
            assert.equal(fetch.mock.callCount(), 3);
        } finally {
            fetch.mock.restore();
        }
    }
});

test('NAMRIA rejected transport and unreadable status stay distinct from a 404', async t => {
    let outcome = () => { throw new TypeError('Failed to fetch'); };
    const fetch = t.mock.method(globalThis, 'fetch', async () => outcome());
    const requests = createNamriaTileRequests();
    await assert.rejects(requests.get(tile(116), signal), { message: /could not be read/, retryable: false });
    outcome = () => Response.error();
    await assert.rejects(requests.get(tile(116), signal), NamriaOutputError);
    outcome = () => new Response('error', { status: 503 });
    await assert.rejects(requests.get(tile(116), signal), { message: /HTTP 503/, retryable: true });
    outcome = () => new Response('png');
    assert.ok(await requests.get(tile(116), signal));
    assert.equal(fetch.mock.callCount(), 4);
});
