import { test, expect, beforeAll, afterAll } from 'bun:test';
import http from 'node:http';
import zlib from 'node:zlib';
import { publicFetch, isPublicAddress } from './public-fetch.mjs';

test('isPublicAddress allows only global unicast', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700::1111', '2a00:1450::1', '::ffff:8.8.8.8'])
    expect([ip, isPublicAddress(ip)]).toEqual([ip, true]);
  for (const ip of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '127.255.0.1', '169.254.169.254', '172.16.0.1',
    '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.168.1.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1',
    '239.1.1.1', '240.0.0.1', '255.255.255.255', '::', '::1', '[::1]', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:10.0.0.1', '64:ff9b::7f00:1', '::127.0.0.1', '100::1',
    '2001::1', '2001:db8::1', '2002:7f00:1::1', '3fff::1', 'not-an-ip', '', undefined])
    expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
});

const noDns = () => { throw new Error('DNS must not be used'); };

test('rejects non-public literals, schemes, ports and credentials without connecting', async () => {
  for (const url of ['http://127.0.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://0x7f.1/', 'http://2130706433/',
    'http://169.254.169.254/latest/meta-data', 'https://10.0.0.1/', 'http://[fe80::1]/', 'http://0/',
    'ftp://example.com/', 'file:///etc/passwd', 'http://example.com:8080/', 'https://example.com:22/', 'http://u:p@example.com/'])
    await expect(publicFetch(url, { lookup: noDns })).rejects.toThrow();
});

test('rejects hostnames whose DNS answers include any non-public address', async () => {
  for (const addrs of [[{ address: '10.0.0.1', family: 4 }], [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
    [{ address: '::ffff:192.168.0.1', family: 6 }], []]) {
    const lookup = (h, o, cb) => cb(null, addrs);
    await expect(publicFetch('http://example.test/', { lookup })).rejects.toThrow(/non-public|ENOTFOUND|address/);
  }
});

// Offline fixture: synthetic *.test hosts mapped to a local server; only 127.0.0.1 counts as "public" here.
let srv, port, opts;
const routes = {
  '/page': (q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end('<title>ok</title>'),
  '/gzip': (q, r) => r.writeHead(200, { 'content-encoding': 'gzip' }).end(zlib.gzipSync('gzip body')),
  '/br': (q, r) => r.writeHead(200, { 'content-encoding': 'br' }).end(zlib.brotliCompressSync('br body')),
  '/deflate': (q, r) => r.writeHead(200, { 'content-encoding': 'deflate' }).end(zlib.deflateSync('deflate body')),
  '/weird': (q, r) => r.writeHead(200, { 'content-encoding': 'zstd-ish' }).end('x'),
  '/big': (q, r) => r.writeHead(200).end(Buffer.alloc(5000, 97)),
  '/bomb': (q, r) => r.writeHead(200, { 'content-encoding': 'gzip' }).end(zlib.gzipSync(Buffer.alloc(50_000_000))),
  '/hang': () => {},
  '/slow': (q, r) => { r.writeHead(200); r.write('a'); },
  '/to-page': (q, r) => r.writeHead(302, { location: '/page' }).end(),
  '/to-private-name': (q, r) => r.writeHead(302, { location: `http://evil.test:${port}/page` }).end(),
  '/to-private-ip': (q, r) => r.writeHead(301, { location: `http://127.0.0.2:${port}/page` }).end(),
  '/to-port': (q, r) => r.writeHead(307, { location: `http://example.test:1/page` }).end(),
  '/to-file': (q, r) => r.writeHead(308, { location: 'file:///etc/passwd' }).end(),
  '/loop': (q, r) => r.writeHead(302, { location: '/loop' }).end(),
};
beforeAll(async () => {
  srv = http.createServer((q, r) => (routes[q.url] || ((q, r) => r.writeHead(404).end()))(q, r));
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  port = srv.address().port;
  const lookup = (h, o, cb) => cb(null, [{ address: h === 'example.test' ? '127.0.0.1' : '127.0.0.2', family: 4 }]);
  opts = { lookup, isAllowed: ip => ip === '127.0.0.1', ports: [port], timeoutMs: 2000 };
});
afterAll(() => srv.closeAllConnections?.() ?? srv.close());
const get = async (path, extra) => publicFetch(`http://example.test:${port}${path}`, { ...opts, ...extra });
const text = async (path, extra) => { const r = await get(path, extra); const { body, truncated } = await r.read(); return [r.status, String(body), truncated]; };

test('fetches, follows safe redirects and decodes compression', async () => {
  expect(await text('/page')).toEqual([200, '<title>ok</title>', false]);
  const r = await get('/to-page');
  expect(r.url).toBe(`http://example.test:${port}/page`);
  r.close();
  expect(await text('/gzip')).toEqual([200, 'gzip body', false]);
  expect(await text('/br')).toEqual([200, 'br body', false]);
  expect(await text('/deflate')).toEqual([200, 'deflate body', false]);
  await expect((await get('/weird')).read()).rejects.toThrow(/encoding/);
});

test('enforces the decoded byte cap, including decompression bombs', async () => {
  expect(await text('/big', { maxBytes: 1000 })).toEqual([200, 'a'.repeat(1000), true]);
  expect(await text('/big', { maxBytes: 5000 })).toEqual([200, 'a'.repeat(5000), false]);
  const [, body, truncated] = await text('/bomb', { maxBytes: 100_000 });
  expect([body.length, truncated]).toEqual([100_000, true]);
});

test('re-validates every redirect hop', async () => {
  await expect(get('/to-private-name')).rejects.toThrow(/non-public/);
  await expect(get('/to-private-ip')).rejects.toThrow(/non-public/);
  await expect(get('/to-port')).rejects.toThrow(/Port 1/);
  await expect(get('/to-file')).rejects.toThrow(/scheme/);
  await expect(get('/loop', { maxRedirects: 3 })).rejects.toThrow(/redirects/);
});

test('times out and honours caller aborts during headers and body', async () => {
  const t = Date.now();
  await expect(get('/hang', { timeoutMs: 200 })).rejects.toThrow();
  expect(Date.now() - t).toBeLessThan(1500);
  const ac = new AbortController();
  const r = await get('/slow', { signal: ac.signal });
  setTimeout(() => ac.abort(new Error('stop')), 50);
  await expect(r.read()).rejects.toThrow(/stop/);
  const pre = new AbortController(); pre.abort(new Error('early'));
  await expect(get('/page', { signal: pre.signal })).rejects.toThrow(/early/);
});

test('checks the actually connected socket address, not just the DNS answer', async () => {
  let calls = 0; // first check (DNS answer) passes, the connected-socket check must then refuse
  await expect(get('/page', { isAllowed: ip => ip === '127.0.0.1' && calls++ < 1 })).rejects.toThrow(/Connected to a non-public/);
});
