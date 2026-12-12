/**
 * Delta-of-delta + zigzag varint decoder for long columns (timestamps).
 *
 * Values and deltas wrap around at 64 bits, as they do in the Java codec (a column may hold
 * Long.MIN_VALUE next to Long.MAX_VALUE). {@link decodeDeltaVarintBigInt} returns the exact values;
 * {@link decodeDeltaVarint} converts them to Float64Array, which is exact up to 2^53 only.
 */
export function decodeDeltaVarintBigInt(data: Uint8Array, count: number): BigInt64Array {
  const result = new BigInt64Array(count);
  if (count === 0) return result;
  if (data.length < 8) {
    throw new Error(
      `truncated DELTA_VARINT payload: need at least 8 bytes for the first value, got ${data.length}`,
    );
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  // First value: 8 bytes LE
  let current = view.getBigInt64(0, true);
  result[0] = current;
  let pos = 8;

  if (count > 1) {
    let prevDelta: bigint;
    [prevDelta, pos] = readZigzagVarint(data, pos);
    prevDelta = BigInt.asIntN(64, prevDelta);
    current = BigInt.asIntN(64, current + prevDelta);
    result[1] = current;

    for (let i = 2; i < count; i++) {
      let dod: bigint;
      [dod, pos] = readZigzagVarint(data, pos);
      prevDelta = BigInt.asIntN(64, prevDelta + dod);
      current = BigInt.asIntN(64, current + prevDelta);
      result[i] = current;
    }
  }

  return result;
}

export function decodeDeltaVarint(data: Uint8Array, count: number): Float64Array {
  const exact = decodeDeltaVarintBigInt(data, count);
  const result = new Float64Array(count);
  for (let i = 0; i < count; i++) result[i] = Number(exact[i]);
  return result;
}

function readZigzagVarint(data: Uint8Array, pos: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  while (true) {
    if (pos >= data.length) {
      throw new Error('truncated DELTA_VARINT payload: a varint runs past the end');
    }
    const b = data[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
    if (shift > 63n) throw new Error('invalid DELTA_VARINT payload: a varint is longer than 10 bytes');
  }
  // Zigzag decode: (n >>> 1) ^ -(n & 1)
  return [(result >> 1n) ^ -(result & 1n), pos];
}
