/** Decode raw LE-encoded longs (as Float64Array for JS compatibility; exact up to 2^53). */
export function decodeRawLongs(data: Uint8Array, count: number): Float64Array {
  checkLength(data, count);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const result = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const lo = view.getUint32(i * 8, true);
    const hi = view.getInt32(i * 8 + 4, true);
    result[i] = hi * 0x100000000 + lo;
  }
  return result;
}

/** Decode raw LE-encoded longs exactly. */
export function decodeRawLongsBigInt(data: Uint8Array, count: number): BigInt64Array {
  checkLength(data, count);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const result = new BigInt64Array(count);
  for (let i = 0; i < count; i++) result[i] = view.getBigInt64(i * 8, true);
  return result;
}

/** Decode raw LE-encoded doubles (zero-copy when possible) */
export function decodeRawDoubles(data: Uint8Array, count: number): Float64Array {
  checkLength(data, count);
  // If aligned, zero-copy
  if (data.byteOffset % 8 === 0) {
    return new Float64Array(data.buffer, data.byteOffset, count);
  }
  // Otherwise copy
  const result = new Float64Array(count);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < count; i++) {
    result[i] = view.getFloat64(i * 8, true);
  }
  return result;
}

function checkLength(data: Uint8Array, count: number): void {
  if (data.length < count * 8) {
    throw new Error(`RAW column of ${data.length} bytes cannot hold ${count} values of 8 bytes`);
  }
}
