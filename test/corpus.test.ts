import { describe, it, expect } from 'vitest';
import { LastraReader, LastraFormatError, DataType, Codec } from '../src/index.js';
import {
  loadScenarios,
  fileBytes,
  sha256,
  hashLongs,
  hashDoubles,
  hashBinary,
  type Scenario,
  type ManifestColumn,
} from './_corpus.js';

const scenarios = loadScenarios();

/** Reads every value of a column through `readers` and returns its canonical hash. */
async function hashSeries(r: LastraReader, col: ManifestColumn): Promise<string> {
  switch (col.type) {
    case 'LONG':
      return hashLongs(r.readSeriesLongBigInt(col.name));
    case 'DOUBLE':
      return hashDoubles(r.readSeriesDouble(col.name));
    default:
      return hashBinary(await r.readSeriesBinaryAsync(col.name));
  }
}

async function hashEvent(r: LastraReader, col: ManifestColumn): Promise<string> {
  switch (col.type) {
    case 'LONG':
      return hashLongs(r.readEventLongBigInt(col.name));
    case 'DOUBLE':
      return hashDoubles(r.readEventDouble(col.name));
    default:
      return hashBinary(await r.readEventBinaryAsync(col.name));
  }
}

describe('shared corpus', () => {
  it('lists the scenarios the other libraries test', () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(26);
    expect(new Set(scenarios.map((s) => s.name)).size).toBe(scenarios.length);
  });

  describe.each(scenarios.map((s) => [s.name, s] as [string, Scenario]))('%s', (_name, sc) => {
    const bytes = fileBytes(sc);

    it('is the file the manifest describes', () => {
      if (sc.sha256 !== null) expect(sha256(bytes)).toBe(sc.sha256);
      if (sc.bytes !== null) expect(bytes.length).toBe(sc.bytes);
    });

    it('opens with the header, columns and statistics the manifest lists', () => {
      const r = new LastraReader(bytes);
      expect(r.flags).toBe(sc.flags);
      expect(r.seriesRowCount).toBe(Number(sc.seriesRows));
      expect(r.eventsRowCount).toBe(Number(sc.eventsRows));
      expect(r.hasChecksums).toBe((sc.flags & 4) !== 0);

      expect(r.seriesColumns.map((c) => c.name)).toEqual(sc.series.map((c) => c.name));
      sc.series.forEach((c, i) => {
        expect(DataType[r.seriesColumns[i].dataType]).toBe(c.type);
        expect(Codec[r.seriesColumns[i].codec]).toBe(c.codec);
        expect(r.seriesColumns[i].metadata).toEqual(c.metadata);
      });
      expect(r.eventColumns.map((c) => c.name)).toEqual(sc.events.map((c) => c.name));
      sc.events.forEach((c, i) => {
        expect(DataType[r.eventColumns[i].dataType]).toBe(c.type);
        expect(Codec[r.eventColumns[i].codec]).toBe(c.codec);
        expect(r.eventColumns[i].metadata).toEqual(c.metadata);
      });

      const groups = r.allRowGroupStats();
      expect(groups.length).toBe(sc.rowGroups.length);
      sc.rowGroups.forEach((g, i) => {
        expect(groups[i].rowCount).toBe(Number(g.rows));
        expect(groups[i].tsMinBigInt).toBe(BigInt(g.tsMin));
        expect(groups[i].tsMaxBigInt).toBe(BigInt(g.tsMax));
        expect(groups[i].tsMin).toBe(Number(BigInt(g.tsMin)));
        expect(groups[i].tsMax).toBe(Number(BigInt(g.tsMax)));
      });
      expect(r.rowGroupCount).toBe(Math.max(1, sc.rowGroups.length));
    });

    it('decodes every series and event column to the values the manifest hashes', async () => {
      const r = new LastraReader(bytes);
      for (const col of sc.series) {
        expect(await hashSeries(r, col), `series column ${col.name}`).toBe(col.sha256);
      }
      for (const col of sc.events) {
        expect(await hashEvent(r, col), `event column ${col.name}`).toBe(col.sha256);
      }
    });

    it('reads the series group by group to the same values', async () => {
      const r = new LastraReader(bytes);
      const groups = Math.max(1, sc.rowGroups.length);
      for (const col of sc.series) {
        const longs: bigint[] = [];
        const doubles: number[] = [];
        const binary: (Uint8Array | null)[] = [];
        for (let g = 0; g < groups; g++) {
          if (col.type === 'LONG') longs.push(...r.readRowGroupLongBigInt(g, col.name));
          else if (col.type === 'DOUBLE') doubles.push(...r.readRowGroupDouble(g, col.name));
          else binary.push(...(await r.readRowGroupBinaryAsync(g, col.name)));
        }
        const hash =
          col.type === 'LONG'
            ? hashLongs(BigInt64Array.from(longs))
            : col.type === 'DOUBLE'
              ? hashDoubles(Float64Array.from(doubles))
              : hashBinary(binary);
        expect(hash, `column ${col.name} by groups`).toBe(col.sha256);
      }
    });

    it('returns LONG columns as numbers that match the exact values', () => {
      const r = new LastraReader(bytes);
      for (const col of sc.series.filter((c) => c.type === 'LONG')) {
        const exact = r.readSeriesLongBigInt(col.name);
        const approx = r.readSeriesLong(col.name);
        expect(approx.length).toBe(exact.length);
        for (let i = 0; i < exact.length; i++) {
          if (approx[i] !== Number(exact[i])) {
            throw new Error(`${col.name}[${i}]: ${approx[i]} is not ${Number(exact[i])}`);
          }
        }
      }
    });

    it('refuses to open past a row limit below what the header declares', () => {
      const rows = Math.max(Number(sc.seriesRows), Number(sc.eventsRows));
      if (rows === 0) return;
      expect(() => new LastraReader(bytes, { maxRows: rows - 1 })).toThrow(LastraFormatError);
      expect(() => new LastraReader(bytes, { maxRows: rows })).not.toThrow();
    });
  });
});
