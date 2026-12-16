/**
 * Fast presigned postage stamps for self-custody uploads.
 *
 * Replaces bee-js {@link Stamper}'s `stamp()` signing path (`PrivateKey.sign` →
 * cafe-utility BigInt ECDSA) with @noble/secp256k1 and optional Web Worker
 * fan-out. Slot allocation (`buckets`, `maxSlot`) stays compatible with Bee's
 * Stamper semantics — we only swap the cryptography and HTTP transport.
 */

import { BatchId, type EnvelopeWithBatchId, type Stamper } from '@ethersphere/bee-js';
import type { Chunk } from 'cafe-utility';
import { Binary, Elliptic } from 'cafe-utility';
import * as secp from '@noble/secp256k1';
import { hexToBytes, keccak256 } from 'viem';
import {
  CHUNK_STREAM_SUBPROTOCOL,
  ChunkStreamStatus,
  chunkStreamStatusToHttp,
  decodeResponse,
  encodePutRequest,
} from './ChunkStreamProto';

const ETH_SIGNED_CHUNK_PREFIX = new TextEncoder().encode('\x19Ethereum Signed Message:\n32');

/** Thrown by {@link uploadChunkPresignedFetch}; mirrors axios/Bee fields for {@link classifyAsStampNotReady}. */
export class ChunkUploadHttpError extends Error {
  readonly status?: number;
  readonly responseBody?: unknown;

  constructor(message: string, status?: number, responseBody?: unknown) {
    super(message);
    this.name = 'ChunkUploadHttpError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

function concat2(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function concat4(a: Uint8Array, b: Uint8Array, c: Uint8Array, d: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length + c.length + d.length);
  let o = 0;
  out.set(a, o);
  o += a.length;
  out.set(b, o);
  o += b.length;
  out.set(c, o);
  o += c.length;
  out.set(d, o);
  return out;
}

/**
 * 32-byte digest that `PrivateKey.sign` in bee-js ultimately ECDSA-signs for a
 * chunk stamp payload (same as Ethereum `personal_sign` over a 32-byte hash).
 */
export function ethSignedHashForStampPayload(
  address: Uint8Array,
  batchId: Uint8Array,
  index: Uint8Array,
  timestamp: Uint8Array
): Uint8Array {
  const payload = concat4(address, batchId, index, timestamp);
  const innerHash = hexToBytes(keccak256(payload));
  const personal = concat2(ETH_SIGNED_CHUNK_PREFIX, innerHash);
  return hexToBytes(keccak256(personal));
}

/** Personal-sign message bytes for SOC owner attestation (`PrivateKey.sign` input). */
export function ownerSignPersonalMessage(data: Uint8Array): Uint8Array {
  const innerHash = hexToBytes(keccak256(data));
  return concat2(ETH_SIGNED_CHUNK_PREFIX, innerHash);
}

/**
 * SOC owner signature — must match bee-js {@link PrivateKey.sign} /
 * `Elliptic.signMessage`, not {@link signStampMsgHash} (postage stamps).
 */
export function signOwnerPayloadElliptic(privKeyBytes: Uint8Array, data: Uint8Array): Uint8Array {
  const personal = ownerSignPersonalMessage(data);
  const privN = Binary.uint256ToNumber(privKeyBytes, 'BE');
  const [r, s, v] = Elliptic.signMessage(personal, privN);
  const sig65 = new Uint8Array(65);
  sig65.set(Binary.numberToUint256(r, 'BE'), 0);
  sig65.set(Binary.numberToUint256(s, 'BE'), 32);
  sig65[64] = Number(v);
  return sig65;
}

/**
 * Produce the 65-byte (r‖s‖v) signature for {@link ethSignedHashForStampPayload}.
 */
export async function signStampMsgHash(privKey: Uint8Array, msgHash: Uint8Array): Promise<Uint8Array> {
  const signed = await secp.sign(msgHash, privKey, {
    der: false,
    recovered: true,
    canonical: true, // low-S (noble 1.7 option name; `lowS` is ignored)
  });
  const compact = signed[0] as Uint8Array;
  const recovery = signed[1] as number;
  const sig65 = new Uint8Array(65);
  sig65.set(compact, 0);
  sig65[64] = 27 + recovery;
  return sig65;
}

type StamperInternals = Stamper & { buckets: Uint32Array; maxSlot: number };

/**
 * Issuer-state tracker compatible with {@link allocateStampSlot} without
 * holding a {@link PrivateKey} on the main thread. bee-js {@link Stamper}
 * always wraps `new PrivateKey(signer)` — we never call `stamper.stamp()`.
 */
export function createPresignedStamper(
  batchId: string,
  depth: number,
  buckets?: Uint32Array
): Stamper {
  const clean = batchId.startsWith('0x') ? batchId.slice(2) : batchId;
  const bucketArr = buckets ?? new Uint32Array(65536);
  const stamper = {
    batchId: new BatchId(clean),
    buckets: bucketArr,
    depth,
    maxSlot: 2 ** (depth - 16),
    getState() {
      return this.buckets;
    },
    stamp() {
      throw new Error('Presigned uploads must use buildStampEnvelope(), not stamper.stamp()');
    },
  };
  return stamper as unknown as Stamper;
}

/**
 * Advance the Stamper bucket counter and produce `index` + `timestamp` like
 * {@link Stamper.stamp}, without signing.
 */
export function allocateStampSlot(stamper: Stamper, chunk: Chunk): {
  address: Uint8Array;
  index: Uint8Array;
  timestamp: Uint8Array;
} {
  const s = stamper as StamperInternals;
  const address = chunk.hash();
  const bucket = Binary.uint16ToNumber(address, 'BE');
  const height = s.buckets[bucket];
  if (height >= s.maxSlot) {
    throw new Error('Bucket is full');
  }
  s.buckets[bucket]++;
  const index = Binary.concatBytes(Binary.numberToUint32(bucket, 'BE'), Binary.numberToUint32(height, 'BE'));
  const timestamp = Binary.numberToUint64(BigInt(Date.now()), 'BE');
  return { address, index, timestamp };
}

export async function buildStampEnvelope(
  stamper: Stamper,
  chunk: Chunk,
  issuer: Uint8Array,
  privKeyBytes: Uint8Array | null,
  pool: StampSignerPool | null
): Promise<EnvelopeWithBatchId> {
  const { address, index, timestamp } = allocateStampSlot(stamper, chunk);
  const batchIdBytes = stamper.batchId.toUint8Array();
  const msgHash = ethSignedHashForStampPayload(address, batchIdBytes, index, timestamp);
  let signature: Uint8Array;
  if (pool) {
    signature = await pool.signMsgHash(msgHash);
  } else if (privKeyBytes) {
    signature = await signStampMsgHash(privKeyBytes, msgHash);
  } else {
    throw new Error('buildStampEnvelope requires stampPool or privKeyBytes');
  }
  return {
    batchId: stamper.batchId,
    index,
    issuer,
    signature,
    timestamp,
  };
}

/** Marshals the presigned envelope the way Bee expects in `swarm-postage-stamp`. */
export function marshaledStampHex(envelope: EnvelopeWithBatchId): string {
  const sig = envelope.signature;
  if (sig.length !== 65) throw new Error('invalid signature length');
  const batchId = envelope.batchId.toUint8Array();
  if (batchId.length !== 32) throw new Error('invalid batch ID length');
  if (envelope.timestamp.length !== 8) throw new Error('invalid timestamp length');
  if (envelope.index.length !== 8) throw new Error('invalid index length');
  return Binary.uint8ArrayToHex(Binary.concatBytes(batchId, envelope.index, envelope.timestamp, sig));
}

/** 113-byte binary postage stamp, as the WebSocket `/chunks/stream` takes it. */
export function marshaledStampBytes(envelope: EnvelopeWithBatchId): Uint8Array {
  const sig = envelope.signature;
  if (sig.length !== 65) throw new Error('invalid signature length');
  const batchId = envelope.batchId.toUint8Array();
  if (batchId.length !== 32) throw new Error('invalid batch ID length');
  if (envelope.timestamp.length !== 8) throw new Error('invalid timestamp length');
  if (envelope.index.length !== 8) throw new Error('invalid index length');
  return Binary.concatBytes(batchId, envelope.index, envelope.timestamp, sig);
}

const STAMP_WIRE_LEN = 113;

/**
 * The two wire formats of `/chunks/stream`:
 *  - `v1`: Bee 2.8.4+ (`bee-chunk-stream-v1`). Protobuf requests and answers,
 *    answers matched by chunk address. See {@link ./ChunkStreamProto}.
 *  - `legacy`: Bee 2.8.1–2.8.3. Each message is `stamp[113] || chunk`, and
 *    Bee answers with empty frames in the order of the chunks.
 * Bee 2.8.4 still accepts a `legacy` handshake, but closes the socket at the
 * first `legacy` message. Thus the client asks for `v1` first.
 */
export type ChunkStreamProtocol = 'v1' | 'legacy';

/** Close reasons with which Bee 2.8.4+ refuses a `legacy` message. */
const V1_REFUSES_LEGACY = /invalid protobuf request|missing request body|invalid message type/i;

/** Options for one chunk upload. `address` is the chunk address (32 bytes). */
export interface ChunkUploadOptions {
  abortSignal?: AbortSignal;
  timeoutMs: number;
  address: Uint8Array;
}

/** Legacy/single-byte ack some builds may send; Bee v2.8.1 uses an empty binary frame. */
const CHUNK_STREAM_ACK = 0;

function isChunkStreamSuccessAck(data: ArrayBuffer): boolean {
  const view = new Uint8Array(data);
  return view.length === 0 || (view.length === 1 && view[0] === CHUNK_STREAM_ACK);
}

function httpBaseToWsUrl(beeApiBase: string, path: string): string {
  const base = beeApiBase.replace(/\/$/, '');
  const url = new URL(path.startsWith('/') ? `${base}${path}` : `${base}/${path}`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

type StreamAckWaiter = {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * Default number of parallel `/chunks/stream` WebSockets.
 * One Bee connection processes chunks roughly sequentially; striping across
 * N sockets unlocks N concurrent server-side consumers on the same node.
 * Override with `NEXT_PUBLIC_CHUNK_STREAM_SOCKETS` or session `streamSocketCount`.
 */
export const DEFAULT_CHUNK_STREAM_SOCKETS = 32;

/**
 * Ack window per stream socket. Total stream capacity ≈ sockets × this.
 * Kept separate from the outer AsyncQueue so logs stay unambiguous.
 * 32×16 = 512 in-flight — best measured avg cps on beeport.xyz in A/B
 * (beat 768 and 1024, which inflated ack latency).
 */
export const STREAM_IN_FLIGHT_PER_SOCKET = 16;

export function resolveChunkStreamSocketCount(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override)) {
    return Math.max(1, Math.min(32, Math.floor(override)));
  }
  if (typeof process !== 'undefined') {
    const raw = process.env.NEXT_PUBLIC_CHUNK_STREAM_SOCKETS;
    if (raw) {
      const n = Number.parseInt(raw, 10);
      if (Number.isFinite(n)) return Math.max(1, Math.min(32, n));
    }
  }
  return DEFAULT_CHUNK_STREAM_SOCKETS;
}

export function streamPoolTargetInFlight(socketCount: number): number {
  return Math.max(1, socketCount) * STREAM_IN_FLIGHT_PER_SOCKET;
}

/**
 * One WebSocket `/chunks/stream` connection in per-chunk stamp mode (no
 * batch-id header on the connection). Speaks the wire format that
 * {@link connect} found: see {@link ChunkStreamProtocol}.
 */
export class PresignedChunkStreamClient {
  private ws: WebSocket | null = null;
  /** `legacy`: waiters in the order of the chunks sent. */
  private readonly ackWaiters: StreamAckWaiter[] = [];
  /** `v1`: waiters by chunk address (hex). One address can be in flight twice. */
  private readonly v1Waiters = new Map<string, StreamAckWaiter[]>();
  private closed = false;
  /** Wire format of this connection, set by {@link connect}. */
  protocol: ChunkStreamProtocol = 'legacy';
  /** Called when a Bee 2.8.4+ node refused a `legacy` message. */
  onWrongProtocol: (() => void) | null = null;
  private connectInFlight: Promise<boolean> | null = null;
  private pendingAcks = 0;
  private readonly slotWaiters: Array<() => void> = [];

  constructor(readonly maxInFlight = 64) {}

  /** Chunks waiting for an ack on this socket (for least-busy pool dispatch). */
  get inFlight(): number {
    return this.pendingAcks;
  }

  get isOpen(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN && !this.closed;
  }

  private releaseSlot(): void {
    this.pendingAcks = Math.max(0, this.pendingAcks - 1);
    const next = this.slotWaiters.shift();
    next?.();
  }

  private async acquireSlot(): Promise<void> {
    if (this.pendingAcks < this.maxInFlight) {
      this.pendingAcks++;
      return;
    }
    await new Promise<void>(resolve => this.slotWaiters.push(resolve));
    this.pendingAcks++;
  }

  private failAllWaiters(err: Error): void {
    // A v1 waiter releases its own slot when it settles.
    const v1 = [...this.v1Waiters.values()].flat();
    this.v1Waiters.clear();
    for (const w of v1) w.reject(err);
    while (this.ackWaiters.length > 0) {
      const w = this.ackWaiters.shift()!;
      clearTimeout(w.timer);
      w.reject(err);
      this.releaseSlot();
    }
    while (this.slotWaiters.length > 0) {
      this.slotWaiters.shift()?.();
    }
  }

  /**
   * Take this socket out of service: fail every waiter and close it. Used
   * when the ack FIFO can no longer be trusted — a chunk that was already
   * SENT stopped waiting (timeout or abort), so Bee's late ack for it would
   * otherwise resolve the NEXT chunk's waiter and every later ack on this
   * socket would be credited to the wrong chunk.
   */
  private poison(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
    }
    this.failAllWaiters(err);
    try {
      ws?.close();
    } catch {
      // ignore
    }
  }

  private attachHandlers(ws: WebSocket): void {
    if (this.protocol === 'v1') {
      this.attachV1Handlers(ws);
      return;
    }
    ws.onmessage = (ev: MessageEvent) => {
      if (ev.data instanceof ArrayBuffer) {
        if (isChunkStreamSuccessAck(ev.data)) {
          const waiter = this.ackWaiters.shift();
          if (waiter) {
            clearTimeout(waiter.timer);
            waiter.resolve();
          }
          this.releaseSlot();
          return;
        }
      }
      if (typeof ev.data === 'string') {
        let detail = ev.data;
        try {
          const parsed = JSON.parse(ev.data) as { message?: string; error?: string };
          detail = parsed.message ?? parsed.error ?? ev.data;
        } catch {
          // keep raw string
        }
        this.poison(new ChunkUploadHttpError(detail, undefined, ev.data));
      }
    };

    ws.onclose = (ev: CloseEvent) => {
      if (!this.closed) {
        if (ev?.reason && V1_REFUSES_LEGACY.test(ev.reason)) this.onWrongProtocol?.();
        const why = ev?.reason ? `: ${ev.reason}` : ev?.code ? ` (code ${ev.code})` : '';
        this.poison(new ChunkUploadHttpError(`WebSocket closed unexpectedly${why}`));
      }
    };

    ws.onerror = () => {
      this.poison(new ChunkUploadHttpError('WebSocket error'));
    };
  }

  private attachV1Handlers(ws: WebSocket): void {
    ws.onmessage = (ev: MessageEvent) => {
      if (!(ev.data instanceof ArrayBuffer)) {
        this.poison(
          new ChunkUploadHttpError(`unexpected text message on chunk stream: ${String(ev.data).slice(0, 200)}`)
        );
        return;
      }
      let resp;
      try {
        resp = decodeResponse(new Uint8Array(ev.data));
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        this.poison(new ChunkUploadHttpError(`invalid chunk stream answer: ${why}`));
        return;
      }
      // Beeport sends only puts. An answer with no waiter is late: its chunk
      // already timed out or was aborted.
      if (!resp || resp.kind !== 'put') return;
      const waiter = this.v1Waiters.get(Binary.uint8ArrayToHex(resp.address))?.[0];
      if (!waiter) return;
      if (resp.status === ChunkStreamStatus.OK) {
        waiter.resolve();
        return;
      }
      // Same status codes and message shape as `POST /chunks`, so retries and
      // error texts work the same for both transports.
      const status = chunkStreamStatusToHttp(resp.status);
      waiter.reject(
        new ChunkUploadHttpError(
          resp.error
            ? `Request failed with status code ${status}: ${resp.error}`
            : `Request failed with status code ${status}`,
          status,
          resp.error ? { message: resp.error } : undefined
        )
      );
    };

    ws.onclose = (ev: CloseEvent) => {
      if (!this.closed) {
        const why = ev?.reason ? `: ${ev.reason}` : ev?.code ? ` (code ${ev.code})` : '';
        this.poison(new ChunkUploadHttpError(`WebSocket closed unexpectedly${why}`));
      }
    };

    ws.onerror = () => {
      this.poison(new ChunkUploadHttpError('WebSocket error'));
    };
  }

  /**
   * Open the socket. With `protocol: 'v1'` the handshake asks for
   * `bee-chunk-stream-v1`. Bee up to 2.8.3 does not select it: Chromium then
   * fails the handshake (the caller tries again with `legacy`), and other
   * browsers open the socket with no subprotocol, which means `legacy`.
   */
  async connect(
    beeApiBase: string,
    opts?: { abortSignal?: AbortSignal; timeoutMs?: number; protocol?: ChunkStreamProtocol }
  ): Promise<boolean> {
    if (typeof WebSocket === 'undefined') return false;
    if (this.ws?.readyState === WebSocket.OPEN) return true;
    if (this.connectInFlight) return this.connectInFlight;

    const pending = new Promise<boolean>(resolve => {
      const timeoutMs = opts?.timeoutMs ?? 8_000;
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts?.abortSignal?.removeEventListener('abort', onAbort);
        resolve(ok);
      };

      let ws: WebSocket;
      try {
        const url = httpBaseToWsUrl(beeApiBase, '/chunks/stream');
        ws =
          opts?.protocol === 'v1' ? new WebSocket(url, [CHUNK_STREAM_SUBPROTOCOL]) : new WebSocket(url);
      } catch {
        finish(false);
        return;
      }

      ws.binaryType = 'arraybuffer';
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        finish(false);
      }, timeoutMs);

      const onAbort = () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        finish(false);
      };
      opts?.abortSignal?.addEventListener('abort', onAbort, { once: true });

      ws.onopen = () => {
        this.ws = ws;
        this.protocol = ws.protocol === CHUNK_STREAM_SUBPROTOCOL ? 'v1' : 'legacy';
        this.attachHandlers(ws);
        finish(true);
      };

      ws.onerror = () => finish(false);
    });

    this.connectInFlight = pending;
    try {
      return await pending;
    } finally {
      this.connectInFlight = null;
    }
  }

  async upload(
    chunkBytes: Uint8Array,
    envelope: EnvelopeWithBatchId,
    opts: ChunkUploadOptions
  ): Promise<void> {
    if (opts.abortSignal?.aborted) throw new Error('Upload aborted');
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new ChunkUploadHttpError('WebSocket not connected');
    }

    await this.acquireSlot();
    // The socket may have been poisoned while we waited for a slot.
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.releaseSlot();
      throw new ChunkUploadHttpError('WebSocket closed');
    }

    if (this.protocol === 'v1') return this.uploadV1(chunkBytes, envelope, opts);

    const stamp = marshaledStampBytes(envelope);
    if (stamp.length !== STAMP_WIRE_LEN) {
      this.releaseSlot();
      throw new Error(`invalid stamp wire length: ${stamp.length}`);
    }

    const wire = new Uint8Array(STAMP_WIRE_LEN + chunkBytes.length);
    wire.set(stamp, 0);
    wire.set(chunkBytes, STAMP_WIRE_LEN);

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        // The chunk is already on the wire; its ack will still arrive, so this
        // socket's FIFO is no longer aligned. Retire the socket.
        this.poison(new Error('Upload aborted'));
      };

      const waiter: StreamAckWaiter = {
        resolve: () => {
          clearTimeout(timer);
          opts.abortSignal?.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          opts.abortSignal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer: 0 as unknown as ReturnType<typeof setTimeout>,
      };

      const timer = setTimeout(() => {
        // Retire the socket instead of dropping one waiter: see poison().
        // This rejects this waiter too (it is in ackWaiters).
        this.poison(new ChunkUploadHttpError('chunk stream ack timeout'));
      }, opts.timeoutMs);
      waiter.timer = timer;

      opts.abortSignal?.addEventListener('abort', onAbort, { once: true });
      this.ackWaiters.push(waiter);

      try {
        this.ws!.send(wire);
      } catch (err) {
        clearTimeout(timer);
        opts.abortSignal?.removeEventListener('abort', onAbort);
        const idx = this.ackWaiters.indexOf(waiter);
        if (idx >= 0) this.ackWaiters.splice(idx, 1);
        this.releaseSlot();
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      // An abort that fired while we awaited a slot never reaches the
      // listener registered above; handle it now.
      if (opts.abortSignal?.aborted) onAbort();
    });
  }

  /**
   * `v1` upload: answers carry the chunk address, so a timeout or an abort
   * ends only this chunk and the socket stays in service. The caller holds a
   * slot; it is released when this chunk settles.
   */
  private async uploadV1(
    chunkBytes: Uint8Array,
    envelope: EnvelopeWithBatchId,
    opts: ChunkUploadOptions
  ): Promise<void> {
    let wire: Uint8Array;
    try {
      wire = encodePutRequest(opts.address, chunkBytes, marshaledStampBytes(envelope));
    } catch (err) {
      this.releaseSlot();
      throw err;
    }
    const key = Binary.uint8ArrayToHex(opts.address);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.abortSignal?.removeEventListener('abort', onAbort);
        const list = this.v1Waiters.get(key);
        const idx = list ? list.indexOf(waiter) : -1;
        if (list && idx >= 0) {
          list.splice(idx, 1);
          if (list.length === 0) this.v1Waiters.delete(key);
        }
        this.releaseSlot();
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () => finish(new Error('Upload aborted'));
      const timer = setTimeout(
        () => finish(new ChunkUploadHttpError('chunk stream ack timeout')),
        opts.timeoutMs
      );
      const waiter: StreamAckWaiter = { resolve: () => finish(), reject: finish, timer };

      opts.abortSignal?.addEventListener('abort', onAbort, { once: true });
      const list = this.v1Waiters.get(key);
      if (list) list.push(waiter);
      else this.v1Waiters.set(key, [waiter]);

      try {
        this.ws!.send(wire);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (opts.abortSignal?.aborted) onAbort();
    });
  }

  close(): void {
    this.closed = true;
    this.failAllWaiters(new ChunkUploadHttpError('WebSocket closed'));
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }
}

/**
 * Stripe chunk uploads across N independent `/chunks/stream` WebSockets to
 * the same Bee node. With the `legacy` protocol each socket has its own ack
 * FIFO, so Bee's ordered empty-frame acks stay correct. With `v1` the answers
 * carry the chunk address.
 *
 * The first socket finds the protocol: it asks for `v1`, and tries `legacy`
 * when that handshake fails. All other sockets use what the first one found.
 *
 * Opens the first socket immediately so chunk uploads can start, then fills
 * the remaining sockets in the background (browsers serialize many concurrent
 * WebSocket handshakes to one host, which otherwise stalls TTFB for ~seconds
 * at high socket counts).
 */
export class PresignedChunkStreamPool {
  private sockets: PresignedChunkStreamClient[] = [];
  private closed = false;
  /** Wire format of this gateway, found by the first socket. */
  protocol: ChunkStreamProtocol = 'v1';
  /** Re-opens one socket when every socket was retired (see upload()). */
  private reconnect: (() => Promise<PresignedChunkStreamClient | null>) | null = null;
  private reconnectInFlight: Promise<PresignedChunkStreamClient | null> | null = null;
  readonly targetSocketCount: number;
  readonly perSocketInFlight: number;
  readonly targetInFlight: number;

  private constructor(targetSocketCount: number, perSocketInFlight: number) {
    this.targetSocketCount = targetSocketCount;
    this.perSocketInFlight = perSocketInFlight;
    this.targetInFlight = streamPoolTargetInFlight(targetSocketCount);
  }

  static async open(
    beeApiBase: string,
    opts?: {
      abortSignal?: AbortSignal;
      timeoutMs?: number;
      socketCount?: number;
      /** Called with the live socket count once the background fill finishes. */
      onSocketCountChange?: (liveSockets: number) => void;
    }
  ): Promise<PresignedChunkStreamPool | null> {
    if (typeof WebSocket === 'undefined') return null;

    const wanted = resolveChunkStreamSocketCount(opts?.socketCount);
    const perSocketInFlight = STREAM_IN_FLIGHT_PER_SOCKET;
    const pool = new PresignedChunkStreamPool(wanted, perSocketInFlight);
    const connectOpts = {
      abortSignal: opts?.abortSignal,
      timeoutMs: opts?.timeoutMs ?? 8_000,
    };

    const connectOne = async (
      protocol: ChunkStreamProtocol = pool.protocol
    ): Promise<PresignedChunkStreamClient | null> => {
      const client = new PresignedChunkStreamClient(perSocketInFlight);
      const ok = await client.connect(beeApiBase, { ...connectOpts, protocol });
      if (!ok) {
        client.close();
        return null;
      }
      // A node that refuses `legacy` messages speaks `v1`: new sockets use it.
      client.onWrongProtocol = () => {
        if (pool.protocol !== 'v1') {
          console.warn('[ChunkStream] gateway refused the legacy format; switching to bee-chunk-stream-v1');
          pool.protocol = 'v1';
        }
      };
      return client;
    };

    // First socket is required — without it we cannot stream at all. It also
    // finds the protocol: `v1` (Bee 2.8.4+) first, then `legacy`.
    let first = await connectOne('v1');
    if (!first && !opts?.abortSignal?.aborted) first = await connectOne('legacy');
    if (!first) {
      pool.close();
      return null;
    }
    pool.protocol = first.protocol;
    pool.sockets = [first];
    pool.reconnect = () => connectOne();
    console.info(
      `[ChunkStream] ready: 1/${wanted} WebSocket stream(s) live, protocol ${first.protocol} ` +
        `(${perSocketInFlight} in-flight per socket; target total ≈ ${pool.targetInFlight}). ` +
        `Opening remaining sockets in background…`
    );

    if (wanted > 1) {
      void (async () => {
        const rest = await Promise.all(
          Array.from({ length: wanted - 1 }, () => connectOne())
        );
        if (pool.closed) {
          for (const s of rest) s?.close();
          return;
        }
        for (const s of rest) {
          if (s) pool.sockets.push(s);
        }
        console.info(
          `[ChunkStream] pool filled: ${pool.liveSocketCount}/${wanted} WebSocket streams ` +
            `(${perSocketInFlight} in-flight/socket, capacity ≈ ${pool.liveSocketCount * perSocketInFlight})`
        );
        opts?.onSocketCountChange?.(pool.liveSocketCount);
      })();
    }

    return pool;
  }

  get liveSocketCount(): number {
    return this.sockets.filter(s => s.isOpen).length;
  }

  private pickSocket(): PresignedChunkStreamClient | null {
    let best: PresignedChunkStreamClient | null = null;
    for (const s of this.sockets) {
      if (!s.isOpen) continue;
      if (!best || s.inFlight < best.inFlight) best = s;
    }
    return best;
  }

  /** Open one replacement socket (deduplicated across concurrent callers). */
  private async replaceDeadSockets(): Promise<PresignedChunkStreamClient | null> {
    if (!this.reconnect) return null;
    if (!this.reconnectInFlight) {
      this.reconnectInFlight = this.reconnect().finally(() => {
        this.reconnectInFlight = null;
      });
    }
    const s = await this.reconnectInFlight;
    if (s && !this.closed && !this.sockets.includes(s)) {
      this.sockets = this.sockets.filter(x => x.isOpen);
      this.sockets.push(s);
    } else if (s && this.closed) {
      s.close();
    }
    return s && !this.closed ? s : null;
  }

  async upload(
    chunkBytes: Uint8Array,
    envelope: EnvelopeWithBatchId,
    opts: ChunkUploadOptions
  ): Promise<void> {
    if (this.closed) throw new ChunkUploadHttpError('WebSocket stream pool closed');
    const socket = this.pickSocket() ?? (await this.replaceDeadSockets());
    if (!socket) throw new ChunkUploadHttpError('No live WebSocket stream sockets');
    return socket.upload(chunkBytes, envelope, opts);
  }

  close(): void {
    this.closed = true;
    for (const s of this.sockets) s.close();
    this.sockets = [];
  }
}

export type ChunkUploadTransport = 'http' | 'websocket';

/** Upload session — tries WebSocket stream first, falls back to HTTP POST. */
export class PresignedChunkUploadSession {
  readonly transport: ChunkUploadTransport;
  /**
   * How many `/chunks/stream` sockets are live right now (0 for HTTP). Only the
   * first socket is open when the session starts; the rest connect in the
   * background, so this grows during the first moments of an upload.
   */
  get streamSocketCount(): number {
    return this.stream?.liveSocketCount ?? 0;
  }
  /** Wire format of the WebSocket stream; null for HTTP. */
  get streamProtocol(): ChunkStreamProtocol | null {
    return this.stream?.protocol ?? null;
  }
  /** Target sockets requested for the pool (0 for HTTP). */
  readonly targetStreamSocketCount: number;
  /** Outer-queue concurrency that can fully feed the stream pool. */
  readonly targetInFlight: number;
  private stream: PresignedChunkStreamPool | null = null;

  private constructor(
    readonly beeApiBase: string,
    transport: ChunkUploadTransport,
    stream: PresignedChunkStreamPool | null
  ) {
    this.transport = transport;
    this.stream = stream;
    this.targetStreamSocketCount = stream?.targetSocketCount ?? 0;
    this.targetInFlight = stream?.targetInFlight ?? 0;
  }

  static async open(
    beeApiBase: string,
    opts?: {
      abortSignal?: AbortSignal;
      /** @deprecated Prefer `transportMode`. */
      preferStream?: boolean;
      /** `auto` tries WebSocket first; `http` / `websocket` force one transport. */
      transportMode?: 'auto' | 'http' | 'websocket';
      /** Parallel `/chunks/stream` sockets (default {@link DEFAULT_CHUNK_STREAM_SOCKETS}). */
      streamSocketCount?: number;
      /** Called when the background socket fill finishes, with the live count. */
      onSocketCountChange?: (liveSockets: number) => void;
      connectTimeoutMs?: number;
    }
  ): Promise<PresignedChunkUploadSession> {
    const transportMode =
      opts?.transportMode ??
      (opts?.preferStream === false
        ? 'http'
        : opts?.preferStream === true
          ? 'auto'
          : 'auto');

    if (transportMode === 'http') {
      return new PresignedChunkUploadSession(beeApiBase, 'http', null);
    }

    const tryStream =
      transportMode === 'websocket' ||
      (transportMode === 'auto' &&
        typeof process !== 'undefined' &&
        process.env.NEXT_PUBLIC_PREFER_CHUNK_STREAM !== 'false');

    if (tryStream && typeof WebSocket !== 'undefined') {
      const pool = await PresignedChunkStreamPool.open(beeApiBase, {
        abortSignal: opts?.abortSignal,
        timeoutMs: opts?.connectTimeoutMs ?? 8_000,
        socketCount: opts?.streamSocketCount,
        onSocketCountChange: opts?.onSocketCountChange,
      });
      if (pool) {
        return new PresignedChunkUploadSession(beeApiBase, 'websocket', pool);
      }
      if (transportMode === 'websocket') {
        throw new Error(
          'WebSocket chunk stream unavailable — gateway may not support /chunks/stream (Bee 2.8.1+).'
        );
      }
    } else if (transportMode === 'websocket') {
      throw new Error('WebSocket is not available in this environment.');
    }

    return new PresignedChunkUploadSession(beeApiBase, 'http', null);
  }

  async upload(
    chunkBytes: Uint8Array,
    envelope: EnvelopeWithBatchId,
    opts: ChunkUploadOptions
  ): Promise<void> {
    if (this.stream) {
      return this.stream.upload(chunkBytes, envelope, opts);
    }
    return uploadChunkPresignedFetch(this.beeApiBase, chunkBytes, envelope, opts);
  }

  close(): void {
    this.stream?.close();
    this.stream = null;
  }
}

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${p}`;
}

function mergeAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a.aborted || b.aborted) {
    const c = new AbortController();
    c.abort();
    return c.signal;
  }
  const c = new AbortController();
  const onAbort = () => c.abort();
  a.addEventListener('abort', onAbort);
  b.addEventListener('abort', onAbort);
  return c.signal;
}

/**
 * Lean `POST /chunks` — no axios, no JSON parse on success.
 */
export async function uploadChunkPresignedFetch(
  beeApiBase: string,
  chunkBytes: Uint8Array,
  envelope: EnvelopeWithBatchId,
  opts: { abortSignal?: AbortSignal; timeoutMs: number }
): Promise<void> {
  const ctrl = new AbortController();
  let timedOut = false;
  const t = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, opts.timeoutMs);
  const signal = mergeAbortSignals(opts.abortSignal, ctrl.signal);
  try {
    // Own the bytes for the request body: avoids any edge case where a shared
    // or pooled buffer is mutated before the browser serializes the POST under
    // high concurrency. `keepalive` is off — some browsers mishandle many
    // parallel keepalive uploads to the same origin.
    const body = new Uint8Array(chunkBytes);
    const res = await fetch(joinUrl(beeApiBase, 'chunks'), {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/octet-stream',
        'swarm-postage-stamp': marshaledStampHex(envelope),
      },
      signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      let body: unknown = undefined;
      try {
        body = await res.json();
      } catch {
        try {
          body = await res.text();
        } catch {
          body = undefined;
        }
      }
      const detail =
        body && typeof body === 'object' && 'message' in (body as object)
          ? String((body as { message?: unknown }).message)
          : typeof body === 'string'
            ? body
            : '';
      throw new ChunkUploadHttpError(
        detail
          ? `Request failed with status code ${res.status}: ${detail}`
          : `Request failed with status code ${res.status}`,
        res.status,
        body
      );
    }
    res.body?.cancel().catch(() => {});
  } catch (err) {
    // Our own timer aborted the request: report a retryable timeout instead
    // of the browser's generic "signal is aborted without reason".
    if (timedOut && !opts.abortSignal?.aborted) {
      throw new ChunkUploadHttpError(`request timeout after ${opts.timeoutMs} ms`);
    }
    throw err;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Lean `POST /soc/{owner}/{identifier}?sig={sig}` for presigned SOC uploads.
 *
 * The `/chunks` endpoint is for Content-Addressed Chunks: it BMT-hashes the
 * body to get the chunk address and verifies the postage stamp against that
 * address. SOCs need this endpoint instead — Bee assembles the SOC from
 * `(identifier, owner, sig, body)` and validates the stamp against the SOC
 * address (`keccak256(identifier || owner)`), which is what we signed.
 *
 * @param chunkBytes  Inner CAC bytes (`span(8) || payload`). Do NOT include the
 *                    identifier or signature here — those go in the URL.
 * @param ownerHex    Hot-key Ethereum address as 40-char hex (no `0x`).
 * @param identifierHex  32-byte SOC identifier as 64-char hex (no `0x`).
 * @param sigHex      65-byte SOC signature (`r||s||v`) as 130-char hex (no `0x`).
 * @param envelope    Postage envelope built over the SOC address.
 */
export async function uploadSocPresignedFetch(
  beeApiBase: string,
  chunkBytes: Uint8Array,
  ownerHex: string,
  identifierHex: string,
  sigHex: string,
  envelope: EnvelopeWithBatchId,
  opts: { abortSignal?: AbortSignal; timeoutMs: number }
): Promise<void> {
  const ctrl = new AbortController();
  let timedOut = false;
  const t = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, opts.timeoutMs);
  const signal = mergeAbortSignals(opts.abortSignal, ctrl.signal);
  try {
    const body = new Uint8Array(chunkBytes);
    const url = `${joinUrl(beeApiBase, `soc/${ownerHex}/${identifierHex}`)}?sig=${sigHex}`;
    const res = await fetch(url, {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/octet-stream',
        'swarm-postage-stamp': marshaledStampHex(envelope),
      },
      signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      let body: unknown = undefined;
      try {
        body = await res.json();
      } catch {
        try {
          body = await res.text();
        } catch {
          body = undefined;
        }
      }
      const detail =
        body && typeof body === 'object' && 'message' in (body as object)
          ? String((body as { message?: unknown }).message)
          : typeof body === 'string'
            ? body
            : '';
      throw new ChunkUploadHttpError(
        detail
          ? `Request failed with status code ${res.status}: ${detail}`
          : `Request failed with status code ${res.status}`,
        res.status,
        body
      );
    }
    res.body?.cancel().catch(() => {});
  } catch (err) {
    // Our own timer aborted the request: report a retryable timeout instead
    // of the browser's generic "signal is aborted without reason".
    if (timedOut && !opts.abortSignal?.aborted) {
      throw new ChunkUploadHttpError(`request timeout after ${opts.timeoutMs} ms`);
    }
    throw err;
  } finally {
    clearTimeout(t);
  }
}

function defaultWorkerCount(): number {
  if (typeof navigator === 'undefined') return 2;
  const c = navigator.hardwareConcurrency ?? 4;
  return Math.min(8, Math.max(2, Math.floor(c / 2)));
}

/**
 * Pool of workers that sign {@link ethSignedHashForStampPayload} digests.
 * If workers fail to load (e.g. blocked module workers, worker pool exhausted),
 * degrades to {@link signStampMsgHash} on the main thread automatically.
 *
 * **Webpack / Next dev:** the worker URL must be written as
 * `new Worker(new URL('…/file.ts', import.meta.url), …)` **inline** in the
 * `Worker` call. Assigning `new URL(…)` to a variable breaks webpack’s worker
 * detection; the dev server then serves raw `*.ts` as MIME `video/mp2t` and
 * every worker fails until we fall back (noisy console, uploads still work).
 */
export class StampSignerPool {
  /**
   * Main-thread copy of the key, kept only until the workers report ready.
   * It stays set only when no worker could start (main-thread fallback).
   */
  private privKeyBytes: Uint8Array | null;
  private lastSignAt = Date.now();
  private readonly workers: Worker[] = [];
  private readonly pending = new Map<
    number,
    { resolve: (s: Uint8Array) => void; reject: (e: unknown) => void }
  >();
  private nextId = 1;
  private rr = 0;
  private readonly ready: Promise<void>;
  /** Set when no worker stayed healthy (load error, MIME, etc.). */
  private useMainThread = false;

  constructor(privateKey: Uint8Array, workerCount = defaultWorkerCount()) {
    this.privKeyBytes = new Uint8Array(privateKey);
    const n = Math.max(1, workerCount);
    this.ready = this.startWorkers(n, privateKey);
  }

  whenReady(): Promise<void> {
    return this.ready;
  }

  /** Time (ms since epoch) of the last signing request; used to keep busy sessions alive. */
  get lastUsedAt(): number {
    return this.lastSignAt;
  }

  private async startWorkers(n: number, privateKey: Uint8Array): Promise<void> {
    const readyWaits: Promise<void>[] = [];
    try {
      for (let i = 0; i < n; i++) {
        // Webpack 5 only treats this as a worker entry if the `new URL(...)`
        // call is nested directly under `new Worker(...)` (same issue in Next
        // dev: otherwise `*.ts` is served as video/mp2t).
        const w = new Worker(
          // Worker runtime public path, relative to the worker script itself
          // (<prefix>/_next/static/chunks/), so any hosting prefix works.
          /* webpackEntryOptions: { publicPath: "../../" } */
          new URL('../../workers/stampSignerWorker.ts', import.meta.url),
          { type: 'module' }
        );
        const wait = new Promise<void>((resolve, reject) => {
          const to = setTimeout(() => reject(new Error('stamp worker ready timeout')), 15_000);
          const onMsg = (ev: MessageEvent) => {
            if (ev.data?.type === 'ready') {
              clearTimeout(to);
              w.removeEventListener('message', onMsg);
              resolve();
            }
          };
          w.addEventListener('message', onMsg);
          w.addEventListener('error', () => {
            clearTimeout(to);
            reject(new Error('stamp worker load failed'));
          });
        });
        readyWaits.push(wait);
        const pk = privateKey.slice();
        w.postMessage({ type: 'init', privKey: pk.buffer }, [pk.buffer]);
        w.onmessage = (ev: MessageEvent) => this.onWorkerMessage(ev);
        this.workers.push(w);
      }
      await Promise.all(readyWaits);
      // Workers hold the key now. Drop the main-thread copy.
      this.wipeMainThreadKey();
    } catch {
      this.useMainThread = true;
      for (const w of this.workers) {
        try {
          w.terminate();
        } catch {
          // ignore
        }
      }
      this.workers.length = 0;
    }
  }

  private onWorkerMessage(ev: MessageEvent) {
    const msg = ev.data as {
      type?: string;
      id?: number;
      signature?: ArrayBuffer;
      message?: string;
    };
    if (msg?.type === 'signErr' && msg.id !== undefined) {
      const rec = this.pending.get(msg.id);
      if (!rec) return;
      this.pending.delete(msg.id);
      rec.reject(new Error(msg.message ?? 'stamp worker error'));
      return;
    }
    if (msg?.type !== 'sign' && msg?.type !== 'signOwner') return;
    if (msg.id === undefined || !msg.signature) return;
    const rec = this.pending.get(msg.id);
    if (!rec) return;
    this.pending.delete(msg.id);
    const sig = new Uint8Array(msg.signature);
    if (sig.length !== 65) {
      rec.reject(new Error('invalid worker signature'));
      return;
    }
    rec.resolve(sig);
  }

  private wipeMainThreadKey(): void {
    if (this.privKeyBytes) {
      this.privKeyBytes.fill(0);
      this.privKeyBytes = null;
    }
  }

  async signMsgHash(msgHash: Uint8Array): Promise<Uint8Array> {
    await this.ready;
    this.lastSignAt = Date.now();
    if (this.useMainThread || this.workers.length === 0) {
      if (!this.privKeyBytes) throw new Error('stamp signer pool terminated');
      return signStampMsgHash(this.privKeyBytes, msgHash);
    }
    return this.postSign('sign', msgHash);
  }

  /**
   * SOC owner attestation. The digest is the same one bee-js `PrivateKey.sign`
   * signs; a worker signs it, so the key stays out of the main thread.
   */
  async signOwnerPayload(data: Uint8Array): Promise<Uint8Array> {
    await this.ready;
    this.lastSignAt = Date.now();
    if (this.useMainThread || this.workers.length === 0) {
      if (!this.privKeyBytes) throw new Error('stamp signer pool terminated');
      return signOwnerPayloadElliptic(this.privKeyBytes, data);
    }
    const digest = hexToBytes(keccak256(ownerSignPersonalMessage(data)));
    return this.postSign('signOwner', digest);
  }

  private async postSign(type: 'sign' | 'signOwner', payload: Uint8Array): Promise<Uint8Array> {
    const id = this.nextId++;
    const w = this.workers[this.rr++ % this.workers.length];
    const copy = payload.slice();
    const p = new Promise<Uint8Array>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    w.postMessage({ type, id, msgHash: copy.buffer }, [copy.buffer]);
    return p;
  }

  terminate(): void {
    for (const w of this.workers) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
    this.workers.length = 0;
    this.wipeMainThreadKey();
    for (const [, rec] of this.pending) {
      rec.reject(new Error('stamp signer pool terminated'));
    }
    this.pending.clear();
  }
}
