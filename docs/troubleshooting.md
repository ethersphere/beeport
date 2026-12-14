# Troubleshooting

Common failures in Beeport self-custody uploads and what to do about them.

## Upload fails immediately

### "Missing file, postage batch ID, or wallet"

Connect the wallet, choose a file, and select a stamp. If state looks out of sync, refresh the page.

### "Storage not ready yet" / HTTP 400 `invalid batch id` on a fresh batch

The Bee gateway's batchstore hasn't indexed your `createBatch` block yet. The app probes with one chunk and retries for ~2 minutes ("Waiting for Bee gateway to recognize your new storage…"). If it still fails after that, the gateway is slow to poll its RPC or watches a different PostageStamp contract — wait a minute and press Upload again (your file selection is preserved), or switch gateways.

### "One chunk of this file belongs to a full bucket" / "Bucket is full"

A storage has 65,536 buckets. Each bucket holds a fixed number of chunks. A chunk goes into the bucket that its address points to. When that bucket is full, the app cannot stamp the chunk. The upload stops. Chunks that the app already sent stay stored.

The app checks its own saved counters before it sends a chunk. Bee applies the same limit. Bee refuses a stamp with a slot number above the limit (`invalid index`).

Other files can still work, because their chunks go to other buckets. A top-up adds time, not space, so it does not help. Use a larger storage for this file.

If the counters look wrong, enable **Advanced mode** in Settings. Then use **Reset local state** in the storage list. This repairs the counters of that one storage. Counters above the bucket limit go to the limit, and the depth goes to the on-chain depth. The reset never lowers a counter, so files already in the storage stay safe. A reset cannot add space to a bucket that is really full.

### "This storage has expired"

Storage is rented for a fixed time. When the paid time runs out, the Postage Stamp contract removes the batch. The network then deletes the files over time. The app reads each storage from the contract. It hides expired storage in the storage list. It also refuses uploads and top-ups to expired storage. Buy new storage to upload again.

### "Could not verify this storage's saved state on Swarm" / `500 read chunk failed` / `503`

When you buy storage, and after each upload, the app saves the state of the storage to Swarm. The state is a set of counters that show which parts of the storage are in use. Another browser with the same wallet reads this saved state before it uploads. The app also reads it when you unlock the hot key, and when you click the sync button (🔄) below the storage list. The hot key is the key that signs your uploads. One wallet signature unlocks it.

Bee answers 404 when it cannot find a chunk. Bee also remembers each peer (another Bee node) that did not return a chunk. Bee does not ask that peer again for one minute. After about three failed reads of the same address, no peer is left. Bee then answers with an error for that address until the address gets no reads for one minute. Bee up to 2.8.3 answers `500 read chunk failed`. Bee 2.8.4 and newer answer `503 chunk could not be retrieved because no usable peer was available`.

The app reads both answers as "not found". Older versions of the app stopped the upload. If another browser says that no saved state exists, open the storage list in the browser that bought or used the storage. Click the sync button (🔄) there. That browser then saves the state to Swarm.

### "The Bee gateway refuses uploads from this site" / `403 cross origin request not allowed`

Bee 2.8.4 and newer refuse uploads from a website on another origin than the gateway. An origin is the scheme and the host of a page, for example `https://beeport.eth.limo`. The gateway must allow the origin of the app in the Bee setting `cors-allowed-origins`. A retry does not help. Use a gateway that allows the site, or ask the gateway operator to change the setting. See [Self-hosting a Bee gateway](./self-hosting-bee-gateway.md#bee-284-and-newer-writes-from-other-origins).

### "Bee doesn't recognize this batch"

If it's not a fresh-batch race (above), the gateway probably watches a different postage contract than the one that created the batch. Compare Bee's `--postage-stamp-contract-address` with the app's Gnosis stamp address.

## Network issues

### Many `net::ERR_FAILED` on `POST …/chunks` during large uploads

Too many parallel chunk requests vs what the HTTP/2 edge can sustain (typical stream limit ~128 per connection).

1. Use current Beeport — parallelism is capped to stay within typical gateway limits.
2. Self-hosted gateway: raise `http2_max_concurrent_streams` only if you intentionally increase client parallelism.
3. If errors persist, try a different network or a gateway closer to you.

See [Client-side chunk pipeline](./client-side-chunk-pipeline.md).

### Duplicate CORS headers (`Access-Control-Allow-Origin` appears twice)

Both Bee and nginx are adding CORS headers. Uploads may still work and files still open by direct navigation, but `fetch` probes fail. Fix the gateway so only one layer emits CORS — see [Self-hosting a Bee gateway](./self-hosting-bee-gateway.md).

### A custom or local Bee node does not connect (CORS)

A browser lets a site read answers from a server on a different address only if that server allows it. The server gives this permission through CORS (Cross-Origin Resource Sharing) headers. A new Bee node does not allow other sites by default. Thus Beeport cannot use it.

Settings checks the node when you turn on **Custom Node** or change its URL. The line below the URL shows the result:

- "Connected": the browser can use the node.
- "Its CORS setting blocks this site": the node answers, but Bee does not allow the Beeport site.
- "Cannot reach the node": Bee does not run, the URL is wrong, or the browser blocks the address.

To allow the Beeport site, do these steps:

1. Open the Bee config file.
2. Add the Beeport site address, for example `cors-allowed-origins: ["https://v2.beeport.xyz"]`. You can also start Bee with `--cors-allowed-origins`.
3. Make sure that the address matches the site exactly, with no `/` at the end.
4. Restart Bee.
5. Click **Check again** in Settings.

Newer Bee versions also refuse uploads (`403 cross origin request not allowed`) from a site that is not in this list.

For a node on the same computer, use `http://localhost:1633` or `http://127.0.0.1:1633`. The browser blocks other `http://` addresses from an https site. The browser can also ask to let the site use devices on your local network. Allow it.

Beeport saves the **Custom Node**, **Custom RPC** and **Custom slippage** settings in the browser. They stay after a page load, for example after you click **Top Up** on a storage card.

### Upload stalls or times out

Keep the tab open and focused (background tabs get throttled). For multi-GB files use a stable connection; progress can look stuck while large chunk batches drain.

## Archive / website issues

| Symptom | Fix |
| ------- | --- |
| ZIP/TAR extract fails | Re-create the archive with standard compression; test extracting locally first |
| Files missing after extract | Duplicate names or paths over 100 chars (TAR limit, auto-truncated) — see [Archive processing](./archive-processing.md) |
| Website root shows a file list | No `index.html` or `index.htm` is in the site root. Move it to the root, or pack the site folder with nothing else next to it. Beeport removes one top folder |
| Website not in the Files tab | Update Beeport. Older versions did not save a website to the Files tab when the gateway did not answer `GET /batches/{id}` |
| Broken assets on a website | Use relative paths; filename case must match exactly |
| NFT ZIP rejected | Needs top-level `images/` and `json/` folders — see [NFT collection upload](./nft-collection-upload.md) |

## HTTP status codes from the gateway

| Code | Likely cause | What to do |
| ---- | ------------ | ---------- |
| 400 | Fresh batch not indexed yet, invalid stamp, or bucket collision | Wait for the readiness probe / retry; check stamp state |
| 404 | Batch or reference unknown to this gateway | Verify the batch ID / reference; try another gateway |
| 403 `cross origin request not allowed` | Bee 2.8.4+ refuses uploads from this origin | The gateway must set `cors-allowed-origins` in Bee |
| 413 | Body too large for the edge proxy | Gateway config (`client_max_body_size`) — chunks are 4 KB, so this usually means a misrouted request |
| 429 | Rate limited | Wait and retry |
| 500 `read chunk failed` | Bee up to 2.8.3: recent reads did not find the chunk, and Bee has no peer left to ask | Normal for a chunk that does not exist. It changes back to 404 one minute after the last read |
| 503 `chunk could not be retrieved because no usable peer was available` | Bee 2.8.4+: the same case as the 500 above | Normal for a chunk that does not exist. It changes back to 404 one minute after the last read |
| 5xx | Gateway problem | Retry later or switch gateways |

## Reporting an issue

Include: browser + version, OS, file size/type, the exact error text, and the one-line diagnostic from the success/failure status (chunk count, chunks/s, protocol) if shown. The browser console (DevTools) usually has a `[ClientSideUpload]` trace worth copying.

---

_Guides: [Single file](./single-file-upload.md) · [Multiple files](./multiple-file-upload.md) · [ZIP](./zip-file-upload.md) · [Webpage](./webpage-upload.md) · [NFT collection](./nft-collection-upload.md)_
