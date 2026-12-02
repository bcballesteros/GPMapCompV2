import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

async function loopbackTls() {
    const directory = await mkdtemp(join(tmpdir(), 'gp-cog-tls-'));
    const key = join(directory, 'local.key');
    const cert = join(directory, 'local.crt');
    const run = promisify(execFile);
    const args = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert];
    try {
        try {
            await run(process.env.OPENSSL_PATH || 'openssl', args);
        } catch (error) {
            if (error.code !== 'ENOENT' || process.platform !== 'win32' || process.env.OPENSSL_PATH) throw error;
            const { stdout } = await run('git', ['--exec-path']);
            await run(join(stdout.trim(), '../../../usr/bin/openssl.exe'), args);
        }
        return { key: await readFile(key), cert: await readFile(cert) };
    } finally {
        await Promise.all([rm(key, { force: true }), rm(cert, { force: true })]);
        await rmdir(directory);
    }
}

export async function serveGeoTiffRanges(cog, stripped) {
    const requests = [];
    const server = createServer(await loopbackTls(), (request, response) => {
        const { pathname, searchParams } = new URL(request.url, 'https://localhost');
        const testCase = searchParams.get('case') ?? 'good';
        response.setHeader('Access-Control-Allow-Origin', '*');
        if (pathname === '/stats') {
            response.setHeader('Content-Type', 'application/json');
            response.end(JSON.stringify(requests.filter(entry => entry.testCase === testCase)));
            return;
        }
        const entry = { testCase, range: request.headers.range, sent: 0, closed: false };
        requests.push(entry);
        response.once('close', () => { entry.closed = true; });
        if (testCase !== 'cors') response.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Encoding, ETag, Retry-After');
        if (testCase === 'full') {
            response.writeHead(200, { 'Content-Length': cog.length });
            response.flushHeaders();
            return;
        }
        if (testCase === 'rate' || testCase === 'expired') {
            response.writeHead(testCase === 'rate' ? 429 : 403, { 'Retry-After': '60' }).end();
            return;
        }
        const match = /^bytes=(\d+)-(\d+)$/.exec(entry.range);
        const start = Number(match?.[1]);
        const end = Number(match?.[2]);
        const bytes = testCase === 'strips' ? stripped : cog;
        if (!match || end >= bytes.length || end < start) {
            response.writeHead(416).end();
            return;
        }
        const changed = testCase === 'changed' && start !== 0;
        const total = testCase === 'oversize' ? 600_000_000 : bytes.length;
        response.writeHead(206, {
            'Content-Range': `bytes ${start + (testCase === 'range' ? 1 : 0)}-${end}/${total}`,
            'Content-Length': end - start + 1,
            'Content-Type': 'image/tiff',
            ETag: changed ? '"fixture-v2"' : '"fixture-v1"'
        });
        if (testCase === 'stall' || testCase === 'oversize' ||
            testCase === 'tile-stall' && start >= 1676 && [277, 733, 1251].includes(end - start + 1)) {
            response.flushHeaders();
            return;
        }
        entry.sent = end - start + 1;
        response.end(bytes.subarray(start, end + 1));
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return { url: `https://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    }) };
}
