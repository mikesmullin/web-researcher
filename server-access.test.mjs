// Offline: spawns server.mjs on a free loopback port. Allowed requests only reach cheap paths
// (/api/models, or /api/research with a body that fails validation before any search/LLM call).
import { afterAll, expect, test } from 'bun:test';

const TOKEN = 'test-proxy-token';
const servers = [];

async function start(env) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = Bun.spawn([process.execPath, '--no-env-file', 'server.mjs'], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH, AGL_CONFIG_PATH: '/dev/null', PORT: String(port), ...env },
    stdout: 'pipe', stderr: 'pipe',
  });
  servers.push(proc);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${base}/api/models`); return { base, proc }; } catch { await Bun.sleep(50); }
  }
  throw new Error('server did not start');
}
afterAll(() => servers.forEach((p) => p.kill()));

const research = (base, headers = {}) =>
  fetch(`${base}/api/research`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });

test('loopback, no token: local UI works; forwarded, rebinding and cross-origin requests are refused', async () => {
  const { base } = await start({});
  const host = new URL(base).host;
  expect((await fetch(`${base}/api/models`)).status).toBe(200);
  expect((await research(base)).status).toBe(400); // allowed through to validation (missing q)
  expect((await research(base, { origin: base })).status).toBe(400);
  expect((await research(base, { origin: `http://localhost:${new URL(base).port}`, host: `localhost:${new URL(base).port}` })).status).toBe(400);
  expect((await research(base, { origin: 'http://evil.example' })).status).toBe(403);
  expect((await research(base, { origin: 'null' })).status).toBe(403);
  expect((await research(base, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  expect((await research(base, { host: `evil.example:${new URL(base).port}` })).status).toBe(403);
  expect((await research(base, { 'x-forwarded-for': '192.168.1.5' })).status).toBe(403);
  expect((await research(base, { forwarded: 'for=192.168.1.5' })).status).toBe(403);
  expect((await research(base, { 'x-web-researcher-proxy-token': TOKEN })).status).toBe(403); // no token configured
  expect((await fetch(`${base}/`, { headers: { host: 'attacker.example' } })).status).toBe(403);
  expect(host).toContain('127.0.0.1');
});

test('disconnecting a research stream leaves a second run alive; a truncated Claude turn is never a report', async () => {
  const release = Promise.withResolvers(), started = Promise.withResolvers(), otherStarted = Promise.withResolvers(), cancelled = Promise.withResolvers();
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const q = (await req.json()).messages[0].content;
    if (q === 'cancel') {
      req.signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
      started.resolve();
    }
    if (q === 'continue') otherStarted.resolve();
    await release.promise;
    const events = [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'example' } },
      { type: 'message_delta', delta: { stop_reason: q === 'partial' ? 'max_tokens' : 'end_turn' } },
      { type: 'message_stop' },
    ];
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  try {
    const { base } = await start({ LLM_MODEL: 'anthropic:fixture', ANTHROPIC_API_KEY: 'fixture', ANTHROPIC_BASE_URL: api.url.origin });
    const post = (q, signal) => fetch(base + '/api/research', { method: 'POST', body: JSON.stringify({ q }), signal }).then(r => r.text());
    const ac = new AbortController();
    const first = post('cancel', ac.signal).catch(e => e.name);
    await started.promise;
    const second = post('continue');
    await otherStarted.promise;
    ac.abort();
    await cancelled.promise;
    release.resolve();
    await first;
    expect(await second).toContain('event: report\ndata: "example"');
    const partial = await post('partial');
    expect(partial).toContain('Claude report incomplete (stop reason: max_tokens)');
    expect(partial).not.toContain('event: report');
  } finally { release.resolve(); api.stop(true); }
});

test('proxy token: authenticated proxy requests pass, wrong or missing token is refused', async () => {
  const { base } = await start({ WEB_RESEARCHER_PROXY_TOKEN: TOKEN, WEB_RESEARCHER_ALLOW_LAN: '1' });
  const proxy = { 'x-forwarded-for': '192.168.1.5', 'x-forwarded-host': 'gw.lan:1234', host: 'gw.lan:1234' };
  expect((await research(base, { ...proxy, 'x-web-researcher-proxy-token': TOKEN, origin: 'https://gw.lan:1234' })).status).toBe(400);
  expect((await research(base, { ...proxy, 'x-web-researcher-proxy-token': TOKEN, origin: 'https://evil.example' })).status).toBe(403);
  expect((await research(base, { ...proxy, 'x-web-researcher-proxy-token': 'wrong' })).status).toBe(403);
  expect((await research(base, proxy)).status).toBe(403);
  expect((await research(base)).status).toBe(400); // plain loopback still works
});

test('LAN off ignores a stale token and wildcard host; query values never enter request logs', async () => {
  const { base, proc } = await start({ HOST: '0.0.0.0', WEB_RESEARCHER_PROXY_TOKEN: TOKEN });
  expect((await fetch(`${base}/api/models?token=private-marker`, { headers: { 'x-web-researcher-proxy-token': TOKEN } })).status).toBe(403);
  expect((await fetch(`${base}/api/models`)).status).toBe(200);
  proc.kill();
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  expect(out).not.toContain('private-marker');
  expect(out).toContain('GET /api/models 403');
  expect(out).toContain('HOST=0.0.0.0 ignored');
  expect(out).toContain('http://127.0.0.1:');
});
