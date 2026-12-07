// Serves the m-js UI and streams agent progress over SSE. Stateless: session history lives in
// each user's browser (localStorage); follow-ups send the prior turns along with the question.
import { DEFAULT_MODEL, models, research } from './agent.mjs';
import { join } from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.PORT || 2340);
// /api/research spends paid API credit, so access fails closed: loopback bind, loopback peer, loopback Host
// (blocks DNS rebinding), same-origin browsers only. LAN goes through an authenticating reverse proxy that
// injects PROXY_TOKEN_HEADER; only with that token configured may HOST be non-loopback. See docs/access.md.
const lanEnabled = process.env.WEB_RESEARCHER_ALLOW_LAN === '1';
const PROXY_TOKEN = lanEnabled ? process.env.WEB_RESEARCHER_PROXY_TOKEN || '' : '';
const PROXY_TOKEN_HEADER = 'x-web-researcher-proxy-token';
const isLoopbackName = (h) => /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\]|::ffff:127(\.\d{1,3}){3})$/i.test(h);
let HOST = process.env.HOST || '127.0.0.1';
if (!isLoopbackName(HOST) && !PROXY_TOKEN) {
  console.error(`[access] HOST=${HOST} ignored: non-loopback bind needs WEB_RESEARCHER_ALLOW_LAN=1 and a proxy token; binding 127.0.0.1`);
  HOST = '127.0.0.1';
}
const digest = (s) => createHash('sha256').update(String(s)).digest();
const hasProxyToken = (req) => !!PROXY_TOKEN && timingSafeEqual(digest(req.headers.get(PROXY_TOKEN_HEADER) ?? ''), digest(PROXY_TOKEN));
const hostOf = (hostHeader) => { try { return new URL(`http://${hostHeader}`).hostname; } catch { return ''; } };
// Returns a rejection reason, or '' when the request may proceed.
function accessDenied(req, peer) {
  const h = req.headers;
  const proxied = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'].some((k) => h.has(k));
  const authed = hasProxyToken(req);
  if (h.has(PROXY_TOKEN_HEADER) && !authed) return 'bad proxy token';
  if (!authed && (proxied || !isLoopbackName(peer || ''))) return 'remote or proxied request without proxy token';
  const host = (authed && h.get('x-forwarded-host')?.split(',')[0].trim()) || h.get('host') || '';
  if (!authed && !isLoopbackName(hostOf(host))) return 'non-loopback Host';
  if (h.get('sec-fetch-site') === 'cross-site') return 'cross-site request';
  const origin = h.get('origin');
  if (origin) { try { if (new URL(origin).host !== host) return 'cross-origin request'; } catch { return 'bad Origin'; } }
  return '';
}
const PUBLIC = join(import.meta.dir, 'public');
const PHOSPHOR = join(import.meta.dir, 'node_modules/@phosphor-icons/web/src/regular');
const MJS = join(import.meta.dir, 'node_modules/m-js/dist/m.min.js');
const MAX_BODY = 512 * 1024;

function runTurn(q, history, model, requestSignal) {
  const enc = new TextEncoder();
  const ac = new AbortController();
  const signal = AbortSignal.any([requestSignal, ac.signal]);
  const stream = new ReadableStream({
    async start(ctl) {
      const send = (event, data) => {
        if (!signal.aborted) ctl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      send('ready', { model });
      try { send('report', await research(q, send, { signal, history, model })); }
      catch (e) { if (!signal.aborted) send('error', String(e?.message || e)); }
      if (!signal.aborted) ctl.close();
    },
    cancel() { ac.abort(); }, // client went away / pressed Stop
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' } });
}

async function route(req, server, p) {
  const denied = accessDenied(req, server.requestIP(req)?.address);
  if (denied) { console.error(`[access] 403 ${denied}`); return new Response('forbidden', { status: 403 }); }
  let m;
  if (p === '/api/models' && req.method === 'GET') return Response.json({ models, defaultModel: DEFAULT_MODEL });
  if (p === '/vendor/m.js') return new Response(Bun.file(MJS));
  if ((m = p.match(/^\/vendor\/phosphor\/(style\.css|Phosphor\.\w+)$/))) return new Response(Bun.file(join(PHOSPHOR, m[1])));
  if (p === '/api/research' && req.method === 'POST') {
    let body;
    try { body = await req.json(); } catch { return new Response('invalid JSON', { status: 400 }); }
    const q = String(body?.q ?? '').trim();
    if (!q) return new Response('missing q', { status: 400 });
    const history = (Array.isArray(body.history) ? body.history : []).slice(-3)
      .map((h) => ({ q: String(h?.q ?? '').slice(0, 2000), report: String(h?.report ?? '').slice(0, 20000) }));
    const model = body.model === undefined ? DEFAULT_MODEL : body.model;
    if (!models.includes(model)) return new Response('Unknown research model', { status: 400 });
    return runTurn(q, history, model, req.signal);
  }
  if (p.includes('..')) return new Response('bad path', { status: 400 });
  const file = Bun.file(join(PUBLIC, p === '/' ? 'index.html' : p));
  return (await file.exists()) ? new Response(file) : new Response('not found', { status: 404 });
}

Bun.serve({
  port: PORT,
  hostname: HOST,
  idleTimeout: 0,
  maxRequestBodySize: MAX_BODY,
  async fetch(req, server) {
    const p = new URL(req.url).pathname;
    const response = await route(req, server, p);
    console.log(`[req] ${req.method} ${p} ${response.status}`);
    return response;
  },
});
console.log(`Deep Search → http://${HOST}:${PORT}`);
