# Changelog

All notable changes to Beeport are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.1] - 2026-12-28

**If you host Beeport on your own server, install the Relay proxy before you
install this version.** The Relay proxy is a part of your web server that gets the
prices for the app. Without it, the app cannot show a price, and users cannot buy
storage. See the [Relay proxy guide](./docs/relay-proxy.md).

### Changed

- The app asks for prices through a proxy on the Beeport server. A proxy is a
  server that passes a request on. Relay, the service that swaps tokens, now
  needs an API key for each price. An API key is a secret text that identifies
  the app. The proxy adds the key, so visitors cannot read it. If you host
  Beeport on your own server, read the
  [Relay proxy guide](./docs/relay-proxy.md).
- The app uses version 3 of the Relay API. Relay stops the old version on
  February 23, 2027.
- The app sends fewer price requests. It waits until you finish your selection,
  and it uses a recent price again.

### Fixed

- The app shows the error when a purchase or a top-up fails. Before, it closed
  the message immediately. The message now stays on the screen until you close
  it.
- The app shows a short message when you cancel a request in your wallet.
- When Relay refuses a price request, the app shows the reason and tries again.
  Before, it showed "Can't Find Route".
- The app does not tell you to pay again while Relay can still finish or refund
  a failed swap.
- The app does not let you pay for a top-up of storage that the
  `StampsRegistryV2` contract does not know. V1 storage is one example. The app
  shows a link to Beeport V1 instead.

## [2.0.0] - 2026-12-16

This is the first release of Beeport V2. In V2, you own your storage. "Storage"
is a postage batch: a prepaid right to keep data on Swarm. In V1, the Beeport
server owned the batch. A **Bee node** is a server that runs the Swarm software.

**V2 cannot use storage that you bought in V1.** Use
[old.beeport.ethswarm.org](https://old.beeport.ethswarm.org/) for uploads to V1
storage and for its top-ups. Links to V1 files work until their storage expires.

### Added

- **Self-custody storage.** One wallet signature makes a second key in your
  browser, the "hot key". The hot key owns your storage and signs each upload.
  It does not go to a server.
- **Uploads that start in the browser.** The browser divides a file into small
  parts ("chunks"), signs them, and sends them to a Bee node.
- **Faster large uploads.** The app sends files of 50 MB or more through
  WebSocket, a connection that stays open. It supports the Bee 2.8.4 protocol.
- **Erasure coding in the browser.** This adds spare chunks, so a file stays
  available when some chunks are lost.
- **Encrypted backup of the storage state.** The app saves on Swarm which parts
  of your storage are full. You can then continue on a different device.
- **Files tab.** It replaces the History tab and reads the expiry dates from the
  blockchain.
- **Custom node check.** Settings tests the address of your own Bee node.

### Changed

- New purchases and top-ups use the `StampsRegistryV2` contract at
  [`0xA1a108E50FdB1aE7848a78577a37f7Bb8F27232f`](https://gnosisscan.io/address/0xA1a108E50FdB1aE7848a78577a37f7Bb8F27232f).
- The app shows the word "storage" instead of "stamp".
- V2 needs Bee 2.8.1 or later. We recommend Bee 2.8.4.

### Removed

- The upload server in `backend/`. The app is a static site and sends data
  directly to a Bee node.

### Fixed

- The nginx example in the gateway guide sent no permission headers in its
  answer to a preflight. A preflight is the request that a browser sends first,
  to ask if it can upload to a different site.

## [1.1.12] - 2026-12-16

This is a release of Beeport V1. V1 continues on the `release/v1` branch, and
Beeport V2 replaces V1 on the `main` branch.

### Changed

- V1 does not sell new storage. The **Buy** tab shows a message with a link to
  Beeport V2. Uploads and top-ups continue to work for storage that users bought
  in V1 (#158).

### Removed

- The "Swarm Upload" workflow. It published each new tag to the Swarm feed that
  V2 uses. A feed is a fixed address on Swarm that points to the newest version
  of a site. Thus a V1 tag replaced V2 at that address.

## [1.1.11] - 2026-07-08

### Added

- **Erasure coding** option for single-file and multi-file uploads, with
  dropdown control and tooltip (#53, #144).
- **Bee gateway health check** before upload; stamp API is gated on Bee health
  (#134).
- **Multi-file upload success UI** with direct links to uploaded content (#146).
- **NFT uploads**: nested ZIP layout and clearer upload UX (#135).
- Storage labels and improved refresh control with tooltip styling (#141).

### Changed

- **Stamp purchases** now route exclusively through Relay; manual BZZ approval
  and unused Gnosis token constants removed (#142).
- Upload history opens content from the filename; rename uses a pencil icon
  (#138).
- Forward `swarm-redundancy-level` header to the upstream Bee node.

### Fixed

- Stale `isWebpageUpload` flag on non-archive uploads (#145).
- Proxy serving dead sockets after upstream Bee restart (#140).

## [1.1.10] - 2026-05-03

### Changed

- **SushiSwapStampsRouter** redeployed at
  [`0xf244cC25EAD03a99de8B407A3237aaf54D1b779C`](https://gnosisscan.io/address/0xf244cC25EAD03a99de8B407A3237aaf54D1b779C)
  with security and gas-cost improvements (#132).

### Fixed

- **Ledger uploads**: removed the artificial `signMessage` timeout that caused
  hardware-wallet signing to abort prematurely on slower devices (#133).

## [1.1.9] - 2026-04-08

### Added

- **Cross-chain stamp purchase** via Relay → USDC → SushiRouter → BZZ pipeline
  for buying stamps from any supported chain (#131).
- **SushiSwap V3** integration for Gnosis-native token swaps, replacing the
  prior Relay-only path on Gnosis (#130).
- Sushi router address added to shared constants.

### Fixed

- Use Relay's native Circle USDC address on Gnosis for cross-chain bridging.
- Gate "spend token" options on real Sushi routes and pool liquidity to avoid
  offering routes that cannot execute.
- Read the actual pool fee from the contract instead of hard-coding it for USDC.
- Resolve `KNOWN_BZZ_POOLS` crash and broken multi-hop routing.
- Resolve `ERR_UNKNOWN_FILE_EXTENSION` for Hardhat scripts on Node 22.
- Tighten swap timer buffers.

[2.0.1]: https://github.com/ethersphere/beeport/compare/2.0.0...2.0.1
[2.0.0]: https://github.com/ethersphere/beeport/compare/1.1.12...2.0.0
[1.1.12]: https://github.com/ethersphere/beeport/compare/1.1.11...1.1.12
[1.1.11]: https://github.com/ethersphere/beeport/compare/1.1.10...1.1.11
[1.1.10]: https://github.com/ethersphere/beeport/compare/1.1.9...1.1.10
[1.1.9]: https://github.com/ethersphere/beeport/compare/1.1.8...1.1.9
