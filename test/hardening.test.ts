import { describe, it, expect } from 'vitest';
import { LastraReader, LastraFormatError, parseMetadata, Codec, DataType } from '../src/index.js';
import { decodeDeltaVarintBigInt } from '../src/codec/delta-varint.js';
import { loadScenarios, fileBytes } from './_corpus.js';

const byName = new Map(loadScenarios().map((s) => [s.name, s]));
function bytesOf(name: string): Uint8Array {
  const sc = byName.get(name);
  if (!sc) throw new Error(`no scenario ${name}`);
  return fileBytes(sc).slice(); // a copy the test may damage
}

describe('header and footer rules', () => {
  it('refuses a file without the footer flag', () => {
    const b = bytesOf('flat-series');
    new DataView(b.buffer).setUint16(6, 6 & ~2, true);
    expect(() => new LastraReader(b)).toThrow(LastraFormatError);
    expect(() => new LastraReader(b)).toThrow(/footer flag/);
  });

  it('refuses a buffer shorter than the header', () => {
    expect(() => new LastraReader(new Uint8Array(10))).toThrow(LastraFormatError);
    expect(() => new LastraReader(new Uint8Array(0))).toThrow(LastraFormatError);
  });

  it('refuses a wrong magic and a newer version with their own messages', () => {
    const b = bytesOf('flat-series');
    const magic = b.slice();
    magic[0] ^= 0xff;
    expect(() => new LastraReader(magic)).toThrow(/Not a Lastra file/);
    const version = b.slice();
    new DataView(version.buffer).setUint16(4, 2, true);
    expect(() => new LastraReader(version)).toThrow(/Unsupported Lastra version: 2/);
  });

  it('refuses a file whose trailer is gone', () => {
    const b = bytesOf('flat-series');
    expect(() => new LastraReader(b.subarray(0, b.length - 8))).toThrow(LastraFormatError);
  });

  it('ignores the event counts when the events flag is off', () => {
    const r = new LastraReader(bytesOf('old-writer-event-counts'));
    expect(r.eventsRowCount).toBe(0);
    expect(r.eventColumns).toEqual([]);
    expect(r.readSeriesLong('ts').length).toBe(r.seriesRowCount);
  });

  it('ignores reserved flag bits', () => {
    const r = new LastraReader(bytesOf('reserved-bits-set'));
    expect(r.flags & 0xfff0).not.toBe(0);
    expect(r.readSeriesLong('ts').length).toBe(r.seriesRowCount);
  });

  it('refuses a codec that does not fit the column type', () => {
    const b = bytesOf('flat-series');
    // first descriptor: [codec][type][colFlags][nameLen]...; ts is LONG, ALP cannot encode it
    expect(b[22]).toBe(Codec.DELTA_VARINT);
    expect(b[23]).toBe(DataType.LONG);
    b[22] = Codec.ALP;
    expect(() => new LastraReader(b)).toThrow(/LONG but its codec is ALP/);
  });

  it('refuses a row-group file whose groups do not add up to the header', () => {
    const b = bytesOf('row-groups');
    new DataView(b.buffer).setUint32(8, 9999, true);
    expect(() => new LastraReader(b)).toThrow(/row groups hold 10000 rows/);
  });

  it('reads the footer size from a trailer', () => {
    const b = bytesOf('row-groups');
    const size = LastraReader.readFooterSize(b.subarray(b.length - 8));
    expect(size).toBeGreaterThan(0);
    expect(LastraReader.readFooterSize(new Uint8Array(8))).toBe(-1);
    expect(LastraReader.readFooterSize(new Uint8Array(3))).toBe(-1);
  });
});

describe('files from older writers', () => {
  it('reads a multi-row-group file with events whose footer lacks the event entries', () => {
    const r = new LastraReader(bytesOf('old-writer-events-row-groups'));
    expect(r.rowGroupCount).toBeGreaterThan(1);
    expect(r.eventsRowCount).toBeGreaterThan(0);
    // no event checksums to verify: damage there goes unnoticed, so only the read is checked
    expect(r.readEventLong('ts').length).toBe(r.eventsRowCount);
  });

  it('reads a series with columns and no rows that has no data at all', () => {
    const r = new LastraReader(bytesOf('old-writer-zero-rows'));
    expect(r.seriesRowCount).toBe(0);
    expect(r.seriesColumns.length).toBeGreaterThan(0);
    for (const c of r.seriesColumns) {
      if (c.dataType === DataType.LONG) expect(r.readSeriesLong(c.name).length).toBe(0);
      else if (c.dataType === DataType.DOUBLE) expect(r.readSeriesDouble(c.name).length).toBe(0);
      else expect(r.readSeriesBinary(c.name)).toEqual([]);
    }
  });

  it.each(['legacy-flat-trailer4', 'legacy-row-groups-trailer4', 'legacy-events-row-groups-trailer4'])(
    'finds the footer of %s, which ends in the 4-byte trailer',
    (name) => {
      const r = new LastraReader(bytesOf(name));
      expect(r.readSeriesLong('ts').length).toBe(r.seriesRowCount);
    },
  );
});

describe('row group access', () => {
  it('reads a flat file as one group, number 0', () => {
    const r = new LastraReader(bytesOf('flat-series'));
    expect(r.rowGroupCount).toBe(1);
    expect(r.rowGroupStats(0)).toBeUndefined();
    expect(r.readRowGroupLong(0, 'ts')).toEqual(r.readSeriesLong('ts'));
    expect(() => r.readRowGroupLong(1, 'ts')).toThrow(RangeError);
    expect(() => r.readRowGroupDouble(-1, 'price')).toThrow(RangeError);
  });

  it('refuses a group that does not exist', () => {
    const r = new LastraReader(bytesOf('row-groups'));
    expect(r.rowGroupCount).toBe(3);
    expect(() => r.readRowGroupLong(3, 'ts')).toThrow(RangeError);
    expect(() => r.readRowGroupLong(-1, 'ts')).toThrow(RangeError);
    expect(() => r.readRowGroupDouble(1.5, 'price')).toThrow(RangeError);
    expect(r.readRowGroupLong(2, 'ts').length).toBe(2800);
  });

  it('keeps unsorted statistics real: true minimum and maximum, not first and last', () => {
    const r = new LastraReader(bytesOf('unsorted-timestamps'));
    for (const g of r.allRowGroupStats()) {
      const ts = r.readRowGroupLongBigInt(r.allRowGroupStats().indexOf(g), 'ts');
      let min = ts[0];
      let max = ts[0];
      for (const v of ts) {
        if (v < min) min = v;
        if (v > max) max = v;
      }
      expect(g.tsMinBigInt).toBe(min);
      expect(g.tsMaxBigInt).toBe(max);
    }
  });

  it('reports a file without a LONG column as unknown: the signed 64-bit extremes', () => {
    const r = new LastraReader(bytesOf('no-long-column'));
    for (const g of r.allRowGroupStats()) {
      expect(g.tsMinBigInt).toBe(-(2n ** 63n));
      expect(g.tsMaxBigInt).toBe(2n ** 63n - 1n);
    }
  });
});

describe('checksums', () => {
  it('detects a damaged column', () => {
    const b = bytesOf('flat-series');
    const r = new LastraReader(b);
    expect(r.hasChecksums).toBe(true);
    // damage a byte in the middle of the data section, then read every column
    b[Math.floor(b.length / 2)] ^= 0x55;
    let seen = 0;
    const damaged = new LastraReader(b);
    for (const c of damaged.seriesColumns) {
      try {
        if (c.dataType === DataType.LONG) damaged.readSeriesLong(c.name);
        else if (c.dataType === DataType.DOUBLE) damaged.readSeriesDouble(c.name);
        else damaged.readSeriesBinary(c.name);
      } catch (e) {
        expect(e).toBeInstanceOf(LastraFormatError);
        seen++;
      }
    }
    expect(seen).toBe(1);
  });
});

describe('BigInt LONG readers', () => {
  it('keeps nanosecond timestamps exact where numbers round', () => {
    const r = new LastraReader(bytesOf('nanosecond-timestamps'));
    for (const name of ['ns', 'raw']) {
      const exact = r.readSeriesLongBigInt(name);
      const approx = r.readSeriesLong(name);
      expect(exact.length).toBe(r.seriesRowCount);
      expect(exact.some((v) => v > 2n ** 53n || v < -(2n ** 53n))).toBe(true);
      // consecutive nanosecond values collapse to the same number: only the BigInt reader tells them apart
      expect(new Set(Array.from(exact)).size).toBe(exact.length);
      for (let i = 0; i < exact.length; i++) expect(approx[i]).toBe(Number(exact[i]));
    }
  });

  it('wraps at 64 bits like the Java codec', () => {
    // first value Long.MIN_VALUE, then a delta of 2^64 - 1 that wraps to -1 (zigzag 1)
    const payload = new Uint8Array(8 + 1);
    new DataView(payload.buffer).setBigInt64(0, -(2n ** 63n), true);
    payload[8] = 0x01;
    expect(Array.from(decodeDeltaVarintBigInt(payload, 2))).toEqual([-(2n ** 63n), 2n ** 63n - 1n]);
  });

  it('refuses a truncated or endless varint', () => {
    const cut = new Uint8Array(8 + 1);
    cut[8] = 0x80; // continuation bit with nothing after it
    expect(() => decodeDeltaVarintBigInt(cut, 2)).toThrow(/runs past the end/);
    const endless = new Uint8Array(8 + 12).fill(0x80);
    expect(() => decodeDeltaVarintBigInt(endless, 2)).toThrow(/longer than 10 bytes/);
    expect(() => decodeDeltaVarintBigInt(new Uint8Array(3), 1)).toThrow(/truncated/);
  });
});

describe('metadata', () => {
  it('reads what the spec lets a writer produce', () => {
    expect(parseMetadata('{"unit":"ms","clock":"2026-12-12T10:00:00"}')).toEqual({
      unit: 'ms',
      clock: '2026-12-12T10:00:00', // a colon inside a value is fine
    });
    expect(parseMetadata('{"note":"ñandú-ç ✓","k":"v"}')).toEqual({ note: 'ñandú-ç ✓', k: 'v' });
    expect(parseMetadata('{}')).toEqual({});
  });

  it('never throws: skips a pair it cannot parse and reads a non-object as empty', () => {
    expect(parseMetadata('{"a":"1","broken","c":"3"}')).toEqual({ a: '1', c: '3' });
    expect(parseMetadata('not json')).toEqual({});
    expect(parseMetadata('')).toEqual({});
    expect(parseMetadata('["a","b"]')).toEqual({});
    expect(parseMetadata('  { "a" : "b" }  ')).toEqual({ a: 'b' });
  });

  it('turns a key such as __proto__ into an entry', () => {
    const m = parseMetadata('{"__proto__":"x"}');
    expect(Object.keys(m)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(m)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});
