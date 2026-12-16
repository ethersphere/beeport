# Beeport

**Beeport was built as Web2 rails for Swarm**

Web3 will transform how the world operates, but today it still needs practical bridges for people to access it. Swarm is a leading decentralized storage solution, yet difficult for everyday users to reach. Beeport solves this by making Swarm accessible through familiar Web2 entry points—bringing the power of decentralized storage to anyone, right now.

This is a [Next.js](https://nextjs.org) static app that lets users buy BZZ from many chains and **upload files to Swarm with self-custody postage stamping** — chunking, BMT hashing, and stamp signing happen entirely in the browser; the Bee gateway only validates pre-stamped chunks.

## Self-custody uploads (how it works)

Beeport does **not** hand your files or stamp keys to a server:

1. Your wallet buys a postage batch via `StampsRegistryV2` on Gnosis. The on-chain batch **owner** is a derived **hot key** (not the gateway).
2. You sign one wallet message to derive that hot key for the session ([details](./docs/self-custody-hot-key.md)).
3. The browser chunks the file, signs every postage stamp locally (optionally in Web Workers), and uploads to a Bee gateway over HTTP or WebSocket (`/chunks/stream` on Bee 2.8.1+).
4. The gateway never sees the hot private key — it only checks each stamp against the on-chain owner.

There is **no backend app to run** for uploads: set a Bee API URL the browser can reach (default [beeport.xyz](https://beeport.xyz/)) and the static frontend does the rest.

Further reading: [Self-custody hot key](./docs/self-custody-hot-key.md) · [Client-side chunk pipeline](./docs/client-side-chunk-pipeline.md) · [Self-hosting a Bee gateway](./docs/self-hosting-bee-gateway.md)

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

to test NEXT JS EXPORT USE, serve to serve OUT directory

npm install serve
npx serve out

## ✨ Key Features

- **🔗 Cross-Chain Swaps**: Buy BZZ tokens from any supported blockchain (Ethereum, Polygon, Arbitrum, etc.) using [Relay API](https://docs.relay.link/)
- **⛽ Smart Gas Management**: Automatically checks destination chain balance and only tops up gas when needed (< 1 xDAI)
- **📁 File Upload**: Upload single files, folders, multiple files, or NFT collections — stamped and chunked in the browser
- **🔐 Self-custody stamps**: Hot key owns the batch on-chain; gateway validates, never holds your stamp key
- **🏷️ Postage batches**: Buy or top up storage via wallet + `StampsRegistryV2`
- **🌐 ENS Integration**: Link your ENS domains to Swarm content for human-readable access
- **📊 Files**: Track all your uploads with file sizes and timestamps
- **💰 Cost Optimization**: Infinite approvals and smart gas top-ups minimize transaction costs

## How to run locally

By default the app targets the public gateway **[beeport.xyz](https://beeport.xyz/)**
(`DEFAULT_BEE_API_URL`). To use Swarm Desktop or a standalone Bee node on your
machine, set the **Bee node URL** in the UI or via:

```bash
NEXT_PUBLIC_DEFAULT_BEE_API_URL=http://localhost:1633
```

That's it — the browser does the BMT, postage stamping and `POST /chunks`
itself. There is **no application server to run**.

## How to expose your Bee node to the world

Beeport is fully self-custody: every chunk is signed in the browser by a
hot key registered on-chain via `StampsRegistryV2`, and Bee's
`presignedStamper` validates each stamp directly. You only need a way for
browsers to reach a Bee node over HTTPS.

Pick whichever fits your setup:

- **Production**: TLS-terminating reverse proxy (nginx, Caddy, Cloudflare,
  etc.) in front of a Bee node, with permissive CORS for your frontend's
  origin. A drop-in nginx config is in [`docs/self-hosting-bee-gateway.md`](./docs/self-hosting-bee-gateway.md).
- **Quick demo / local dev**: a paid NGROK plan to expose `localhost:1633`:

  ```bash
  ngrok http 1633 --request-header-add="ngrok-skip-browser-warning:1"
  ```

The legacy Express signature-checking proxy is gone — see
[`docs/self-hosting-bee-gateway.md`](./docs/self-hosting-bee-gateway.md) for the rationale and nginx setup.

## Upload speed: server settings for DevOps

The app sends the chunks of a file to the Bee node. A chunk is a 4 KB piece of a file. The app uses one of two methods:

- **HTTP:** the app sends one request for each chunk. It uses this method for files smaller than 50 MB.
- **WebSocket:** a WebSocket is a connection that stays open. The app sends many chunks on each connection. It uses this method for files of 50 MB or more.

The upload window shows `WebSocket ×N`. N is the number of open WebSocket connections. The app opens the first connection, then the others in the background. N grows during the first seconds of an upload. The maximum is 32.

Check these settings on the server:

1. Use Bee 2.8.1 or later. Older versions do not have the `/chunks/stream` endpoint.
2. Make the reverse proxy (the server in front of the Bee node) pass the WebSocket upgrade. For nginx, see the WebSocket section in [`docs/self-hosting-bee-gateway.md`](./docs/self-hosting-bee-gateway.md).
3. Allow at least 40 connections from one client address. Do not set a lower nginx `limit_conn`.
4. Set `worker_connections` and `worker_rlimit_nofile` high enough. Each open WebSocket uses two connections in nginx. One browser tab can use 64.
5. Enable HTTP/2 for the HTTP method. The same document has the steps.
6. Check the endpoint with `npx wscat -c wss://your-host/chunks/stream`. The command must print `Connected`.

The app uses HTTP if the first WebSocket connection fails. The upload still works, but it is slower.

These variables are fixed when you build the app. A change needs a new build.

| Variable | Default | Effect |
| -------- | ------- | ------ |
| `NEXT_PUBLIC_CHUNK_STREAM_SOCKETS` | `32` | Number of WebSocket connections for each upload (1 to 32) |
| `NEXT_PUBLIC_AUTO_CHUNK_STREAM_MIN_MB` | `50` | Smallest file size in MB that uses WebSocket |
| `NEXT_PUBLIC_PREFER_CHUNK_STREAM` | `true` | Set to `false` to use HTTP for all files |

The maximum is 32 connections, with up to 16 chunks without an answer on each. Tests showed no gain above these values. See [`docs/chunk-transport-http-vs-websocket.md`](./docs/chunk-transport-http-vs-websocket.md).

## How to EXPORT this app

Export this with

```
npm run build
```

and make and archive from files in /out directory, then upload that to Swarm network and use with accessing
the hash through https resolver.

Sugges to do it in specific way, go to /out directory and then run

```
tar -cf beeport.tar .
```

or

```
tar -C out -cf beeport.tar .
```

so you get TAR archive of static files export and there is no subdirectory when its uploaded to Swarm

The web2 way is to just git clone the repo and then run "build" command to get the static files in the out directory and then point the server to that directory.

## Setting environment variables

```
cp .env.local.example .env.local
```

and set values for the variables in the .env.local file, those will be picked up automatically by the app

## Testing large file upload

Use below to create 1GB bin file on linux, to make it 2GB put count to 32 etc

```
dd if=/dev/urandom of=1GB.bin bs=64M count=16 iflag=fullblock
```

## API Documentation

- **Relay API**: [https://docs.relay.link/](https://docs.relay.link/) - Cross-chain swap and execution
- **LiFi SDK**: [https://apidocs.li.fi/reference](https://apidocs.li.fi/reference) - Chain and token information (metadata only)
- **Swarm API**: [https://docs.ethswarm.org/](https://docs.ethswarm.org/) - File upload and postage stamps

## Architecture

### Cross-Chain Integration

- **Relay API**: Handles all cross-chain swaps and gas forwarding
- **Relay proxy**: Adds the Relay API key to each price request on the server. See the [Relay proxy guide](docs/relay-proxy.md)
- **Smart Contracts**: Direct interaction with Swarm postage stamp registry on Gnosis chain
- **Gas Optimization**: Conditional gas top-up based on destination chain balance

### File Upload Strategy

"By default your bee instance will handle uploads in a deferred manner, meaning that the data will be completely uploaded to your node locally before being then being uploaded to the Swarm network.

In contrast, for a direct upload, the data will be completely uploaded to the Swarm network directly."

We are using **non-deferred upload** because we want to upload directly to the Swarm network for better performance and reliability.


### Configuration

All timing and gas parameters are now configurable via constants:

```typescript
export const GAS_TOPUP_THRESHOLD_XDAI = 1.0; // Minimum balance to skip gas top-up
export const GAS_TOPUP_AMOUNT_USD = '1000000'; // $1 top-up amount
export const RELAY_TIMER_BUFFER_SECONDS = 5; // Timer buffer
```

## Changelog

See [CHANGELOG.md](./CHANGELOG.md) for the full release history.
