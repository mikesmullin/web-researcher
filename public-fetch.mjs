// Bounded fetch of public web pages: only public unicast IPs (checked on every DNS answer, IP literal
// and the actually connected socket, per redirect hop), ports 80/443, deadline + abort, byte caps.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';

const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(a, p, 'ipv4');
// IPv6: only global unicast 2000::/3 is reachable; these special-purpose blocks inside it are not
// (2001::/23 covers Teredo/benchmarking/ORCHID, 2002::/16 is 6to4 which embeds arbitrary IPv4).
const global6 = new net.BlockList(); global6.addSubnet('2000::', 3, 'ipv6');
for (const [a, p] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) blocked.addSubnet(a, p, 'ipv6');

/** True only for a globally routable unicast address (IPv4-mapped IPv6 is judged as its IPv4). */
export function isPublicAddress(ip) {
  const v = net.isIP(ip = String(ip).replace(/^\[|\]$/g, '').replace(/%.*$/, ''));
  if (v === 4) return !blocked.check(ip, 'ipv4');
  if (v !== 6) return false;
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i) || ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mapped) return isPublicAddress(mapped.length === 2 ? mapped[1]
    : [parseInt(mapped[1], 16) >> 8, parseInt(mapped[1], 16) & 255, parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255].join('.'));
  return global6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
}

const decoders = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress };

/**
 * GET a public http(s) URL. Resolves once final (non-redirect) headers arrive with
 * { url, status, headers, read(), close() }; read() streams the decoded body up to maxBytes
 * (then stops the download) and resolves { body: Buffer, truncated }. Call close() if you skip read().
 * lookup/isAllowed/ports exist so offline tests can use synthetic hosts; production uses the defaults.
 */
export async function publicFetch(url, {
  signal, timeoutMs = 20_000, maxBytes = 1_500_000, maxRedirects = 5, headers = {},
  lookup = dns.lookup, isAllowed = isPublicAddress, ports = [80, 443],
} = {}) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const guardedLookup = (host, opts, cb) => lookup(host, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const bad = addrs.find(a => !isAllowed(a.address));
    if (bad || !addrs.length) return cb(Object.assign(new Error(`Refusing non-public address for ${host}`), { code: 'ENOTPUBLIC' }));
    opts.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family);
  });
  for (let hop = 0; ; hop++) {
    abort.throwIfAborted();
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Unsupported URL scheme: ${u.protocol}`);
    if (u.username || u.password) throw new Error('URLs with credentials are not allowed');
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!ports.includes(port)) throw new Error(`Port ${port} is not allowed`);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !isAllowed(host)) throw new Error(`Refusing non-public address ${host}`);
    const res = await new Promise((resolve, reject) => {
      const req = (u.protocol === 'https:' ? https : http).request({
        host, port, path: u.pathname + u.search, method: 'GET', lookup: guardedLookup, agent: false,
        headers: { ...headers, 'accept-encoding': 'gzip, deflate, br' },
      }, resolve);
      const onAbort = () => req.destroy(abort.reason);
      abort.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => abort.removeEventListener('abort', onAbort));
      req.on('error', reject);
      // Defence in depth: whatever lookup said, the socket must be connected to an allowed address.
      req.on('socket', s => s.once(u.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
        if (!isAllowed(s.remoteAddress)) req.destroy(Object.assign(new Error('Connected to a non-public address'), { code: 'ENOTPUBLIC' }));
      }));
      req.end();
    });
    if (!isAllowed(res.socket?.remoteAddress)) { res.destroy(); throw new Error('Connected to a non-public address'); }
    const location = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && location) {
      res.destroy();
      if (hop >= maxRedirects) throw new Error(`Too many redirects (>${maxRedirects})`);
      url = new URL(location, u).href;
      continue;
    }
    res.on('error', () => {}); // surfaced by read(); avoids an unhandled 'error' if read() is never called
    const close = () => res.destroy();
    const read = async () => {
      if (abort.aborted) { close(); abort.throwIfAborted(); }
      const enc = String(res.headers['content-encoding'] || 'identity').trim().toLowerCase();
      if (enc !== 'identity' && !decoders[enc]) { close(); throw new Error(`Unsupported content encoding: ${enc}`); }
      let wire = 0, size = 0, truncated = false;
      const chunks = [];
      const body = enc === 'identity' ? res : pipeline(res, decoders[enc](), () => {});
      if (body !== res) res.on('data', c => { if ((wire += c.length) > maxBytes * 2) res.destroy(new Error('Compressed body too large')); });
      const onAbort = () => body.destroy(abort.reason);
      abort.addEventListener('abort', onAbort, { once: true });
      try {
        for await (const c of body) {
          if (size + c.length > maxBytes) { chunks.push(c.subarray(0, maxBytes - size)); size = maxBytes; truncated = true; break; }
          chunks.push(c); size += c.length;
        }
      } finally { abort.removeEventListener('abort', onAbort); close(); body.destroy(); }
      abort.throwIfAborted();
      return { body: Buffer.concat(chunks), truncated };
    };
    return { url, status: res.statusCode, headers: res.headers, read, close };
  }
}
