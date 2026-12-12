/**
 * Variable-length binary codec decoder.
 * Supports NONE, ZSTD, and GZIP block compression.
 */
import { decompress as zstdDecompress } from 'fzstd';

const COMPRESSION_NONE = 0;
const COMPRESSION_ZSTD = 1;
const COMPRESSION_GZIP = 2;

interface Block {
  compression: number;
  /** Payload for NONE, the compressed bytes for ZSTD and GZIP. */
  body: Uint8Array;
  /** Size of the payload once decompressed. */
  size: number;
}

function parseBlock(data: Uint8Array): Block {
  if (data.length < 5) throw new Error(`truncated varlen block of ${data.length} bytes`);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const compression = data[0];
  if (compression === COMPRESSION_NONE) {
    const len = view.getInt32(1, true);
    if (len < 0 || 5 + len > data.length) {
      throw new Error(`varlen payload of ${len} bytes does not fit its column of ${data.length}`);
    }
    return { compression, body: data.subarray(5, 5 + len), size: len };
  }
  if (compression === COMPRESSION_ZSTD || compression === COMPRESSION_GZIP) {
    if (data.length < 9) throw new Error(`truncated varlen block of ${data.length} bytes`);
    const size = view.getInt32(1, true);
    const compressedLen = view.getInt32(5, true);
    if (size < 0 || compressedLen < 0 || 9 + compressedLen > data.length) {
      throw new Error(
        `varlen block declares ${size} uncompressed and ${compressedLen} compressed bytes ` +
          `in a column of ${data.length}`,
      );
    }
    return { compression, body: data.subarray(9, 9 + compressedLen), size };
  }
  throw new Error(`Unknown varlen compression: ${compression}`);
}

function checkSize(payload: Uint8Array, block: Block): Uint8Array {
  if (payload.length !== block.size) {
    throw new Error(
      `varlen block declares ${block.size} uncompressed bytes but holds ${payload.length}`,
    );
  }
  return payload;
}

export function decodeVarlen(data: Uint8Array, count: number): (Uint8Array | null)[] {
  const block = parseBlock(data);
  let payload: Uint8Array;
  if (block.compression === COMPRESSION_NONE) {
    payload = block.body;
  } else if (block.compression === COMPRESSION_ZSTD) {
    payload = checkSize(zstdDecompress(block.body), block);
  } else {
    payload = gunzipSync(block.body);
  }
  return parseValues(payload, count);
}

/**
 * Synchronous gzip is not available in browsers.
 * Use {@link decodeVarlenAsync} for gzip-compressed columns.
 */
function gunzipSync(_data: Uint8Array): Uint8Array {
  throw new Error('Synchronous gzip not supported — use decodeVarlenAsync() instead');
}

/** Async gzip decompression using native DecompressionStream (browser, Node 18+) */
async function gunzip(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  // A damaged stream rejects the write and the close as well as the read: only the read is awaited.
  writer.write(compressed as unknown as BufferSource).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const totalLen = chunks.reduce((s, c) => s + c.length, 0);
  const payload = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    payload.set(chunk, offset);
    offset += chunk.length;
  }
  return payload;
}

export async function decodeVarlenAsync(
  data: Uint8Array,
  count: number,
): Promise<(Uint8Array | null)[]> {
  const block = parseBlock(data);
  let payload: Uint8Array;
  if (block.compression === COMPRESSION_NONE) {
    payload = block.body;
  } else if (block.compression === COMPRESSION_ZSTD) {
    payload = checkSize(zstdDecompress(block.body), block);
  } else {
    payload = checkSize(await gunzip(block.body), block);
  }
  return parseValues(payload, count);
}

function parseValues(payload: Uint8Array, count: number): (Uint8Array | null)[] {
  const result: (Uint8Array | null)[] = new Array(count);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let pos = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 4 > payload.length) {
      throw new Error(`varlen payload ends after ${i} of ${count} values`);
    }
    const len = view.getInt32(pos, true);
    pos += 4;
    if (len < 0) {
      result[i] = null;
    } else {
      if (pos + len > payload.length) {
        throw new Error(`varlen value ${i} of ${len} bytes runs past the end of the payload`);
      }
      result[i] = payload.slice(pos, pos + len);
      pos += len;
    }
  }
  return result;
}
