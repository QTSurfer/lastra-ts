/**
 * Damaged files. Whatever happens to a file, the reader either reads it or raises a
 * LastraFormatError: never a RangeError, a TypeError, an out-of-memory allocation or a hang.
 * Row limits keep a flipped row count from asking for gigabytes.
 */
import { describe, it, expect } from 'vitest';
import { LastraReader, LastraFormatError, DataType } from '../src/index.js';
import { loadScenarios, fileBytes } from './_corpus.js';

const MAX_ROWS = 100_000;

/** Small deterministic generator, so a failing case can be replayed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function readEverything(data: Uint8Array): Promise<void> {
  const r = new LastraReader(data, { maxRows: MAX_ROWS });
  for (const c of r.seriesColumns) {
    if (c.dataType === DataType.LONG) {
      r.readSeriesLong(c.name);
      r.readSeriesLongBigInt(c.name);
    } else if (c.dataType === DataType.DOUBLE) r.readSeriesDouble(c.name);
    else await r.readSeriesBinaryAsync(c.name);
  }
  for (const c of r.eventColumns) {
    if (c.dataType === DataType.LONG) r.readEventLong(c.name);
    else if (c.dataType === DataType.DOUBLE) r.readEventDouble(c.name);
    else await r.readEventBinaryAsync(c.name);
  }
  for (let g = 0; g < r.rowGroupCount; g++) {
    for (const c of r.seriesColumns) {
      if (c.dataType === DataType.LONG) r.readRowGroupLong(g, c.name);
      else if (c.dataType === DataType.DOUBLE) r.readRowGroupDouble(g, c.name);
    }
  }
}

/** A damaged file reads, or fails with the library's own error; anything else is a bug. */
async function check(label: string, data: Uint8Array): Promise<void> {
  try {
    await readEverything(data);
  } catch (e) {
    if (!(e instanceof LastraFormatError)) {
      throw new Error(`${label}: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
    }
  }
}

const scenarios = loadScenarios();

describe('damaged files', () => {
  describe.each(scenarios.map((s) => [s.name, s] as [string, (typeof scenarios)[number]]))(
    '%s',
    (_n, sc) => {
      const original = fileBytes(sc);
      const big = original.length > 100_000;

      it('survives truncation at any length', async () => {
        const cuts = new Set<number>([0, 1, 4, 21, 22, 23, original.length - 1, original.length - 4]);
        const step = Math.max(1, Math.floor(original.length / (big ? 40 : 400)));
        for (let n = 0; n < original.length; n += step) cuts.add(n);
        for (let n = Math.max(0, original.length - 64); n < original.length; n++) cuts.add(n);
        for (const n of cuts) {
          if (n < 0 || n >= original.length) continue;
          await check(`${sc.name} cut to ${n}`, original.slice(0, n));
        }
      });

      it('survives any value in any header byte, and every header bit flipped', async () => {
        for (let i = 0; i < 22; i++) {
          for (const v of [0, 1, 0x7f, 0x80, 0xff]) {
            const b = original.slice();
            b[i] = v;
            await check(`${sc.name} header[${i}]=${v}`, b);
          }
          for (let bit = 0; bit < 8; bit++) {
            const b = original.slice();
            b[i] ^= 1 << bit;
            await check(`${sc.name} header[${i}] bit ${bit}`, b);
          }
        }
      });

      it('survives seeded bit flips anywhere', async () => {
        const next = rng(0x1a57ba + sc.name.length);
        const rounds = big ? 12 : 120;
        for (let k = 0; k < rounds; k++) {
          const b = original.slice();
          const flips = 1 + Math.floor(next() * 3);
          const at: string[] = [];
          for (let f = 0; f < flips; f++) {
            const pos = Math.floor(next() * b.length);
            const bit = Math.floor(next() * 8);
            b[pos] ^= 1 << bit;
            at.push(`${pos}:${bit}`);
          }
          await check(`${sc.name} flips ${at.join(',')}`, b);
        }
      });
    },
  );

  it('refuses a header that declares more rows than the limit without allocating them', () => {
    const b = fileBytes(scenarios[0]).slice();
    new DataView(b.buffer).setUint32(8, 0xffffffff, true);
    expect(() => new LastraReader(b, { maxRows: MAX_ROWS })).toThrow(LastraFormatError);
  });
});
