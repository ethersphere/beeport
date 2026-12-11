/**
 * Wire format of the Bee 2.8.4+ `/chunks/stream` WebSocket protocol
 * (`bee-chunk-stream-v1`, `pkg/api/pb/chunkstream.proto` in Bee).
 *
 * Each WebSocket binary message is one protobuf message. The client sends a
 * `Request` and Bee answers each one with a `Response` that echoes the chunk
 * address. Bee answers with several workers, so the answers can come in any
 * order: match them by address, not by position.
 *
 * Only the fields Beeport uses are encoded here. The decoder skips fields it
 * does not know, as protobuf requires, so a later Bee can add fields.
 *
 *   message Request     { oneof body { GetRequest Get = 1; PutRequest Put = 2; } }
 *   message PutRequest  { bytes Address = 1; bytes Data = 2; bytes Stamp = 3; bytes BatchId = 4; }
 *   message Response    { oneof body { GetResponse Get = 1; PutResponse Put = 2; } }
 *   message PutResponse { bytes Address = 1; Status Status = 2; string Error = 3; }
 */

/** Subprotocol name that selects this wire format in the WebSocket handshake. */
export const CHUNK_STREAM_SUBPROTOCOL = 'bee-chunk-stream-v1';

/** `Status` enum of the protocol. */
export const ChunkStreamStatus = {
  UNSPECIFIED: 0,
  OK: 1,
  NOT_FOUND: 2,
  ERROR: 3,
  BAD_REQUEST: 4,
  BUSY: 5,
  UNAVAILABLE: 6,
} as const;

/**
 * The HTTP status that `POST /chunks` gives for the same failure. The upload
 * code decides on retries and error texts from HTTP status codes, so stream
 * answers use the same codes.
 */
export function chunkStreamStatusToHttp(status: number): number {
  switch (status) {
    case ChunkStreamStatus.OK:
      return 201;
    case ChunkStreamStatus.NOT_FOUND:
      return 404;
    case ChunkStreamStatus.BAD_REQUEST:
      return 400;
    case ChunkStreamStatus.BUSY:
      return 429;
    case ChunkStreamStatus.UNAVAILABLE:
      return 503;
    default:
      return 500;
  }
}

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_BYTES = 2;
const WIRE_FIXED32 = 5;

function varintSize(n: number): number {
  let size = 1;
  while (n >= 0x80) {
    n = Math.floor(n / 128);
    size++;
  }
  return size;
}

function writeVarint(out: Uint8Array, pos: number, n: number): number {
  while (n >= 0x80) {
    out[pos++] = (n % 128) | 0x80;
    n = Math.floor(n / 128);
  }
  out[pos++] = n;
  return pos;
}

function bytesFieldSize(fieldNo: number, len: number): number {
  return varintSize((fieldNo << 3) | WIRE_BYTES) + varintSize(len) + len;
}

function writeBytesField(out: Uint8Array, pos: number, fieldNo: number, value: Uint8Array): number {
  pos = writeVarint(out, pos, (fieldNo << 3) | WIRE_BYTES);
  pos = writeVarint(out, pos, value.length);
  out.set(value, pos);
  return pos + value.length;
}

/**
 * Encode `Request { Put: PutRequest { Address, Data, Stamp } }`.
 *
 * @param address 32-byte chunk address. Bee checks it against `data`.
 * @param data    The chunk as `POST /chunks` takes it: span (8 bytes) + payload.
 * @param stamp   The 113-byte pre-signed postage stamp.
 */
export function encodePutRequest(address: Uint8Array, data: Uint8Array, stamp: Uint8Array): Uint8Array {
  if (address.length !== 32) throw new Error(`invalid chunk address length: ${address.length}`);
  const putSize =
    bytesFieldSize(1, address.length) + bytesFieldSize(2, data.length) + bytesFieldSize(3, stamp.length);
  const out = new Uint8Array(bytesFieldSize(2, putSize));
  let pos = writeVarint(out, 0, (2 << 3) | WIRE_BYTES);
  pos = writeVarint(out, pos, putSize);
  pos = writeBytesField(out, pos, 1, address);
  pos = writeBytesField(out, pos, 2, data);
  pos = writeBytesField(out, pos, 3, stamp);
  if (pos !== out.length) throw new Error('put request size mismatch');
  return out;
}

class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}

  get done(): boolean {
    return this.pos >= this.buf.length;
  }

  varint(): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.buf.length) throw new Error('truncated varint');
      const b = this.buf[this.pos++];
      result += (b & 0x7f) * scale;
      if (b < 0x80) return result;
      scale *= 128;
    }
    throw new Error('varint too long');
  }

  bytes(): Uint8Array {
    const len = this.varint();
    const end = this.pos + len;
    if (end > this.buf.length) throw new Error('truncated field');
    const out = this.buf.subarray(this.pos, end);
    this.pos = end;
    return out;
  }

  skip(wireType: number): void {
    switch (wireType) {
      case WIRE_VARINT:
        this.varint();
        return;
      case WIRE_FIXED64:
        this.advance(8);
        return;
      case WIRE_BYTES:
        this.bytes();
        return;
      case WIRE_FIXED32:
        this.advance(4);
        return;
      default:
        throw new Error(`unsupported wire type ${wireType}`);
    }
  }

  private advance(n: number): void {
    if (this.pos + n > this.buf.length) throw new Error('truncated field');
    this.pos += n;
  }
}

/** An answer from Bee to one request on the stream. */
export interface ChunkStreamResponse {
  kind: 'put' | 'get';
  address: Uint8Array;
  status: number;
  /** Error text when `status` is not OK. */
  error: string;
}

/** Fields shared by `GetResponse` and `PutResponse`. `Data` of a get is skipped. */
function decodeAnswer(buf: Uint8Array, errorField: number): Omit<ChunkStreamResponse, 'kind'> {
  const r = new Reader(buf);
  let address = new Uint8Array(0);
  let status: number = ChunkStreamStatus.UNSPECIFIED;
  let error = '';
  while (!r.done) {
    const tag = r.varint();
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (fieldNo === 1 && wireType === WIRE_BYTES) address = r.bytes();
    else if (fieldNo === 2 && wireType === WIRE_VARINT) status = r.varint();
    else if (fieldNo === errorField && wireType === WIRE_BYTES) error = new TextDecoder().decode(r.bytes());
    else r.skip(wireType);
  }
  return { address, status, error };
}

/**
 * Decode one `Response`. Returns null for a response with no known body.
 * Throws when the bytes are not a valid protobuf message.
 */
export function decodeResponse(buf: Uint8Array): ChunkStreamResponse | null {
  const r = new Reader(buf);
  let result: ChunkStreamResponse | null = null;
  while (!r.done) {
    const tag = r.varint();
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (fieldNo === 2 && wireType === WIRE_BYTES) {
      result = { kind: 'put', ...decodeAnswer(r.bytes(), 3) };
    } else if (fieldNo === 1 && wireType === WIRE_BYTES) {
      result = { kind: 'get', ...decodeAnswer(r.bytes(), 4) };
    } else {
      r.skip(wireType);
    }
  }
  return result;
}
