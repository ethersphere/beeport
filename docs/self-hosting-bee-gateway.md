# Self-hosting a Bee gateway for Beeport

Beeport is a fully **self-custody** dapp: every chunk is BMT-hashed and
postage-stamped in the user's browser before it's POSTed to a Bee node. There
is no application server. The browser talks directly to a Bee node over HTTPS.

The repo used to ship a `backend/` Node/Express proxy that gated `POST /bzz` on a
wallet signature and an on-chain `getBatchPayer(batchId)` lookup. With
[`StampsRegistryV2`](../contracts/StampsRegistryV2.sol) and Bee's
`presignedStamper`, that authn/authz layer is now handled cryptographically by
Bee itself — only the holder of a batch's on-chain `_owner` key can produce a
valid stamp envelope, and Bee rejects everything else with HTTP 400. The
proxy was redundant and has been removed.

## What you actually need to run

For Beeport to talk to your node from a browser you need three things:

1. **A Bee node** with a recent enough version to support `presignedStamper`
   (any 2.x). Standard install: <https://docs.ethswarm.org/docs/bee/installation/>.
2. **TLS termination** — browsers won't let an `https://` page POST chunks
   to plain `http://`.
3. **CORS** for every origin that opens the app. An origin is the scheme and
   host of a page, for example `https://beeport.eth.limo`. When the app and
   the gateway have different origins, the gateway must answer the
   `OPTIONS` preflight and `POST /chunks` with `Access-Control-Allow-*`
   headers. Without them, the browser shows `net::ERR_FAILED` or
   "No 'Access-Control-Allow-Origin' header". The browser calls `/chunks`
   (also `/chunks/stream` and `/chunks/{address}`), `/soc/*`, `/bzz/*`,
   `/health`, `/chainstate`, and `/batches/*`. The
   uploads send two request headers: `content-type` and
   `swarm-postage-stamp`.
4. **Bee 2.8.4 and newer:** set `cors-allowed-origins` in Bee, or Bee refuses
   uploads from other origins. See
   [Bee 2.8.4 and newer: writes from other origins](#bee-284-and-newer-writes-from-other-origins).

Nginx + the local Bee node on `127.0.0.1:1633` is the recommended stack. If
your platform already gives you HTTPS + CORS (e.g. Cloudflare in front of a
Bee node), you can skip nginx.

## Minimal nginx config

This is a pure pass-through to Bee. **No extra `location` for “creating”
`/chunks`** — Bee already implements `/chunks`; nginx only **proxies** it and
adds CORS. Adjust **`server_name`**, **`root`**, and **TLS paths** to your
domain (the block below still says `swarming.site` as an illustration).

```nginx
map $http_origin $cors_origin {
    default "";
    "~^https://buzz-mint\.eth\.limo$"      "https://buzz-mint.eth.limo";
    "~^https://beeport\.eth\.limo$"        "https://beeport.eth.limo";
    "~^https://beeport\.ethswarm\.org$"    "https://beeport.ethswarm.org";
    "~^https://beeport\.xyz$"              "https://beeport.xyz";
    "~^https://swarming\.site$"            "https://swarming.site";
    "~^https://www\.swarming\.site$"       "https://www.swarming.site";
    "~^https://[a-z0-9]+\.bzz\.link$"      $http_origin;
}

# Needed for WebSocket upgrade (`Connection: upgrade` only when the client asks).
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

map $request_method $cors_allow_methods {
    default "GET, POST, OPTIONS, PUT, DELETE";
}

# Headers the browser sends. Everything app-specific is gone — only the
# stock Swarm headers + Content-Type / Range remain.
map $request_method $cors_allow_headers {
    default "DNT,User-Agent,X-Requested-With,If-Modified-Since,Cache-Control,Content-Type,Range,Authorization,swarm-postage-stamp,swarm-postage-batch-id,swarm-pin,swarm-deferred-upload,swarm-collection,swarm-tag,swarm-index-document,swarm-error-document,swarm-act,swarm-encrypt,swarm-redundancy-level,swarm-redundancy-strategy,swarm-redundancy-fallback-mode,swarm-chunk-retrieval-timeout";
}

# Headers the browser is allowed to read from the response.
map $request_method $cors_expose_headers {
    default "Content-Length,Content-Range,Swarm-Tag,Swarm-Act-History-Address";
}

# Redirect HTTP → HTTPS
server {
    listen 80;
    server_name swarming.site www.swarming.site;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name swarming.site www.swarming.site;

    ssl_certificate     /etc/letsencrypt/live/swarming.site/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/swarming.site/privkey.pem;
    include             /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam         /etc/letsencrypt/ssl-dhparams.pem;

    # Optional: serve the static Beeport export from /var/www/beeport/out
    root /var/www/beeport/out/;
    index index.html;
    # A missing script must be a 404. If nginx sends the page in its place, a
    # CDN can store the page under the address of the script.
    location /_next/static/ {
        try_files $uri =404;
    }
    location / {
        try_files $uri /index.html;
        # Browsers ask for the new page after each release.
        add_header Cache-Control "no-cache" always;
    }

    # Single CORS-aware proxy block reused for every Bee endpoint.
    # Use a `location ~ ^/(chunks|soc|bzz|batches|health|chainstate)`
    # if you'd rather list them explicitly.
    location ~ ^/(chunks|soc|bzz|batches|health|chainstate)(/|$) {
        add_header 'Access-Control-Allow-Origin'      $cors_origin       always;
        add_header 'Access-Control-Allow-Methods'     $cors_allow_methods always;
        add_header 'Access-Control-Allow-Headers'     $cors_allow_headers always;
        add_header 'Access-Control-Expose-Headers'    $cors_expose_headers always;
        add_header 'Access-Control-Allow-Credentials' 'true'              always;

        if ($request_method = 'OPTIONS') {
            # nginx drops the add_header lines above when a block has its own
            # add_header. Repeat them here, or the browser blocks each upload
            # from another origin.
            add_header 'Access-Control-Allow-Origin'      $cors_origin        always;
            add_header 'Access-Control-Allow-Methods'     $cors_allow_methods always;
            add_header 'Access-Control-Allow-Headers'     $cors_allow_headers always;
            add_header 'Access-Control-Allow-Credentials' 'true'              always;
            add_header 'Access-Control-Max-Age' 1728000;
            add_header 'Content-Type'   'text/plain; charset=utf-8';
            add_header 'Content-Length' 0;
            return 204;
        }

        # Bee 2.8.4+ with `cors-allowed-origins` also sends CORS headers.
        # Keep only the nginx headers: a header that comes two times makes
        # the browser refuse the answer.
        proxy_hide_header  Access-Control-Allow-Origin;
        proxy_hide_header  Access-Control-Allow-Credentials;
        proxy_hide_header  Access-Control-Allow-Headers;
        proxy_hide_header  Access-Control-Allow-Methods;
        proxy_hide_header  Access-Control-Max-Age;

        proxy_pass         http://127.0.0.1:1633;
        proxy_http_version 1.1;
        # WebSocket upgrade for /chunks/stream (see "WebSocket chunk stream" below).
        proxy_set_header   Upgrade           $http_upgrade;
        proxy_set_header   Connection        $connection_upgrade;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;

        # Large uploads + slow chunk POSTs.
        client_max_body_size 0;
        proxy_read_timeout   3600s;
        proxy_send_timeout   3600s;
    }
}
```

Apply with:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

The same server can also give the app its prices. This needs an API key from
Relay, the service that swaps tokens. See the
[Relay proxy guide](relay-proxy.md).

## Bee 2.8.4 and newer: writes from other origins

A write is a `POST`, `PUT`, `PATCH`, or `DELETE` request. Bee 2.8.4 and newer refuse a write that a browser sends from a page on another origin. Bee then answers `403` with the message `cross origin request not allowed`. Bee does not apply this check to reads (`GET`, `HEAD`) or to a preflight. A preflight is the `OPTIONS` request that a browser sends first, to ask if the real request is allowed.

All uploads of the app are writes: `POST /chunks` and `POST /soc`. The check applies when the app and the gateway have different origins. For example, the app on `beeport.eth.limo` or on a `*.bzz.link` address sends its uploads to another host. The check does not apply to an app on the same origin as the gateway.

Bee uses the same origin list for the WebSocket handshake of `/chunks/stream`. When the origin is not in the list, Bee refuses the handshake with `403`. The app then uses HTTP, and Bee refuses those uploads too.

Bee reads only its own setting `cors-allowed-origins` for this check. The CORS headers that nginx adds do not change it. Do these steps together with the Bee upgrade:

1. Set `cors-allowed-origins` to `*` in the Bee configuration. Use one of these forms:
   - configuration file: `cors-allowed-origins: ["*"]`
   - command line: `--cors-allowed-origins="*"`
   - environment: `BEE_CORS_ALLOWED_ORIGINS=*`

   You can also list exact origins, for example `cors-allowed-origins: ["https://v2.beeport.xyz"]`. Then the app works only on the listed sites. Bee compares exact origins only, so a list cannot allow all `*.bzz.link` addresses. The `map $http_origin` block in nginx stays the list of allowed origins for browsers. Each upload request sends custom headers, so the browser sends a preflight first, and nginx answers it.
2. Hide the CORS headers of Bee in nginx. With `cors-allowed-origins` set, Bee also sends `Access-Control-Allow-*` headers. The nginx example above has the `proxy_hide_header` lines for this.
3. Test a write from another origin. Replace the host and the origin with your values:

   ```bash
   curl -i -X POST 'https://beeport.xyz/chunks' \
     -H 'Origin: https://beeport.eth.limo' \
     -H 'Sec-Fetch-Site: cross-site' \
     -H 'content-type: application/octet-stream' \
     --data-binary 'test'
   ```

   The answer must not be `403 cross origin request not allowed`. Bee answers `400`, because the request has no postage stamp. The answer must have one `Access-Control-Allow-Origin` header, not two.

If the gateway refuses uploads, the app shows "The Bee gateway refuses uploads from this site".

## WebSocket chunk stream (faster large uploads)

The app sends files of 50 MB or more over WebSocket. A WebSocket is a connection that stays open. Each connection carries a stream of chunks to `/chunks/stream` on the Bee node. The app opens up to 32 connections at the same time. Each connection can have 16 chunks without an answer.

The server must allow this. Check each item:

1. **Bee version.** Use Bee 2.8.1 or later. Bee 2.8.4 changed the stream protocol. The app supports both protocols. It asks for the new protocol (`bee-chunk-stream-v1`) in the `Sec-WebSocket-Protocol` header. This header names the message format that the client wants to use on the connection. If the node does not select it, the app uses the old protocol.
2. **Upgrade headers.** The nginx example above passes `Upgrade` and `Connection`. Without them, the connection fails and the app uses HTTP. nginx also passes `Sec-WebSocket-Protocol` by default. Do not remove this header in a proxy or a CDN.
3. **Timeouts.** Set `proxy_read_timeout` and `proxy_send_timeout` to `3600s`. A large upload keeps a connection open for a long time.
4. **Connection limits.** Do not set `limit_conn` below 40 for one client address. One browser tab opens up to 32 connections.
5. **File descriptors.** nginx uses two connections for each WebSocket: one to the browser and one to Bee. Set `worker_connections` and `worker_rlimit_nofile` for the number of tabs that upload at the same time, multiplied by 64.
6. **CDN or firewall.** Enable WebSocket support. Disable response buffering on `/chunks/stream`.

Test the endpoint:

```bash
npx wscat -c wss://your-host/chunks/stream
```

The command must print `Connected`. In the app, the upload window shows `WebSocket ×N`. N is the number of open connections. It grows from 1 to 32 in the first seconds of an upload. If N stays at 1 for a long time, the server refuses the other connections. Check the limits in items 4 and 5.

The app settings (`NEXT_PUBLIC_CHUNK_STREAM_SOCKETS` and others) are in the [README](../README.md#upload-speed-server-settings-for-devops).

## HTTP/2 (recommended for client-side chunk uploads)

The Beeport tab issues **tens of thousands** of small `POST /chunks` requests per large file. **HTTP/1.1** is limited to a handful of parallel connections per host; **HTTP/2** multiplexes many streams on one TLS connection and usually improves throughput a lot.

1. Enable HTTP/2 on the public TLS listener, e.g. `listen 443 ssl http2;` (see the [nginx `http2` module](http://nginx.org/en/docs/http/ngx_http_v2_module.html)).
2. Optional: raise the concurrent stream limit so the edge allows wide parallelism. Beeport ramps to **256** parallel in-flight chunk tasks on HTTP/2 gateways — nginx’s default `http2_max_concurrent_streams` is often **128**, so you may raise it in `http` or `server`:
   ```nginx
   http2_max_concurrent_streams 256;
   ```
3. Optional: expose **Resource Timing** so the browser reports `nextHopProtocol` on cross-origin `/chunks` (otherwise it is hidden unless the gateway sends `Timing-Allow-Origin`):
   ```nginx
   add_header Timing-Allow-Origin "*" always;
   ```
   Narrow `*` to specific origins if you prefer.

## Verify CORS

Send a preflight for `POST /chunks` with the origin of the app. Replace the
gateway host and the origin with your values:

```bash
curl -i -X OPTIONS 'https://beeport.xyz/chunks' \
  -H 'Origin: https://beeport.eth.limo' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,swarm-postage-stamp'
```

The answer must contain `Access-Control-Allow-Origin` with the same origin,
usually with status 204. Without this header, the browser blocks uploads.

## Pointing Beeport at your node

In the frontend, the Bee gateway URL is read from
`NEXT_PUBLIC_DEFAULT_BEE_API_URL` (see `src/app/components/constants.ts`):

```bash
# The default in the repository is https://beeport.xyz. Set your gateway:
NEXT_PUBLIC_DEFAULT_BEE_API_URL=https://your-gateway.example
```

The user can also override it from the in-app **Bee node URL** input at
runtime, so the env var is just a default.

## Why the old proxy is gone

For reference, the previous flow shipped each upload with these custom
headers: `x-upload-signed-message`, `x-uploader-address`, `x-file-name`,
`x-message-content`, `x-upload-session-token`, `x-multi-file-upload`. The
proxy verified the wallet signature with viem's `verifyMessage` and called
`StampsRegistry.getBatchPayer(batchId)` on Gnosis to confirm the wallet had
paid for the batch. That was the only thing standing between random wallets
and your local Bee node's bandwidth.

Under self-custody both checks become redundant:

- The user signs **once**, derives a deterministic hot key, registers it
  on-chain via `StampsRegistryV2` as the batch's `_owner`, and stamps every
  chunk locally with that key (`src/app/components/ClientStamping.ts` +
  `src/app/components/ClientSideUpload.ts`).
- Bee's `presignedStamper` validates each stamp envelope against the
  on-chain `_owner` directly — wrong owner ⇒ HTTP 400. There is nothing
  for an application proxy to add on top.

If you still want to gate your Bee node to specific frontends (the proxy's
side-effect of "only my customers' bandwidth"), use:

- **An nginx Origin allowlist** (the `map $http_origin $cors_origin` block
  above already does this for browsers — non-browser clients can fake
  Origin, but they'd need a valid stamp anyway).
- **A simple per-IP rate limit** (`limit_req_zone` in nginx).
- **An API-key layer** (e.g. Cloudflare Workers in front), if you really
  need a hard gate. None of this is needed for correctness — only for
  policing your own bandwidth.

## Smart-contract registry

The on-chain side of self-custody lives in:

- [`contracts/StampsRegistryV2.sol`](../contracts/StampsRegistryV2.sol) —
  sole registry the Beeport app uses (`createSelfCustodyBatch`, wallet index).
  Bee's `presignedStamper` validates stamp envelopes against the on-chain
  batch owner (the hot key).

A legacy V1 `StampsRegistry` and `SushiSwapStampsRouter` may still exist on
Gnosis for older same-chain swap flows; their sources were removed from this
repo (see `docs/TODO.md` §3.1).

Deployments live under `deployments/gnosis/` and can be redeployed with
`npm run deploy:registry-v2`.
