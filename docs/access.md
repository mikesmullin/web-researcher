# Server access (server.mjs)

`POST /api/research` spends Brave and (optionally) hosted-LLM credit, so the HTTP server fails closed.

A request is refused with `403 forbidden` (and logged as `[access] 403 <reason>`) when:

- the peer address is not loopback, or the request carries `Forwarded`, `X-Forwarded-For`,
  `X-Forwarded-Host` or `X-Real-IP`, and does not carry a valid proxy token;
- the `Host` header is not `localhost`, `127.x.x.x` or `[::1]` (DNS-rebinding guard) and there is no valid token;
- `Sec-Fetch-Site: cross-site`, or an `Origin` header (including `null`) that does not match the host;
- an `x-web-researcher-proxy-token` header is sent but is wrong (or no token is configured).

Requests with no `Origin` (curl, scripts on this machine) from loopback are allowed as before.

## Bind address

`HOST` defaults to `127.0.0.1`. A non-loopback `HOST` (e.g. `0.0.0.0`) is **ignored** unless
`WEB_RESEARCHER_ALLOW_LAN=1` **and** `WEB_RESEARCHER_PROXY_TOKEN` are set; the server logs `[access] HOST=... ignored` and binds loopback.

## LAN access

In the service's private `.env`, set `WEB_RESEARCHER_ALLOW_LAN=1` and a random `WEB_RESEARCHER_PROXY_TOKEN` (generate with `openssl rand -hex 32`). Set `HOST=127.0.0.1` for a same-host proxy, or the specific private interface for a remote proxy. Restart with `systemctl --user restart web-researcher`. To disable, set `WEB_RESEARCHER_ALLOW_LAN=0` and restart; the token is then ignored. The default is off even if an old token or wildcard HOST remains configured.

Put an authenticating HTTPS reverse proxy in front (it must authenticate users itself). The proxy must:

1. strip any client-supplied `x-web-researcher-proxy-token` header;
2. add `x-web-researcher-proxy-token: <WEB_RESEARCHER_PROXY_TOKEN>`;
3. send `X-Forwarded-Host` with the public host (or pass the public `Host`) so browser `Origin` checks match.

Keep the token in the private `.env`, not in the unit file. If the proxy runs on this host, keep `HOST`
at loopback; only set a LAN `HOST` when the proxy is on another machine (and then restrict that port with
the firewall too).

## Impact

- Loopback UI (`http://127.0.0.1:2340`, `http://localhost:2340`) and the MCP stdio server are unaffected.
- Direct LAN clients (`http://<lan-ip>:2340`) stop working.
- A reverse proxy that forwards to the loopback upstream without the token stops working if it adds
  forwarding headers or keeps the public `Host`; configure it as above.
