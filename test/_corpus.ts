/**
 * Helpers for the shared test corpus (fixtures/corpus).
 *
 * The corpus is written by lastra-java and copied here unchanged. manifest.json says what each
 * file holds and carries a SHA-256 over the decoded values of every column, hashed the same way
 * on every side, so a reader is checked without trusting the reader that is being tested.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CORPUS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'corpus');

export interface ManifestColumn {
  name: string;
  type: 'LONG' | 'DOUBLE' | 'BINARY';
  codec: string;
  metadata: Record<string, string>;
  sha256?: string;
}

export interface ManifestGroup {
  rows: string;
  tsMin: string;
  tsMax: string;
}

export interface Scenario {
  name: string;
  description: string;
  file: string;
  derivedFrom: string | null;
  variant: string;
  byteExact: boolean;
  bytes: number | null;
  sha256: string | null;
  flags: number;
  seriesRows: string;
  eventsRows: string;
  rowGroupSize: number;
  legacyTrailer: boolean;
  eventChecksumsVerifiable: boolean;
  series: ManifestColumn[];
  events: ManifestColumn[];
  rowGroups: ManifestGroup[];
}

export function loadScenarios(): Scenario[] {
  const manifest = JSON.parse(readFileSync(join(CORPUS_DIR, 'manifest.json'), 'utf8'));
  if (manifest.format !== 'lastra-corpus' || manifest.manifestVersion !== 1) {
    throw new Error('unexpected corpus manifest');
  }
  return manifest.scenarios;
}

export function fileBytes(sc: Scenario): Uint8Array {
  return new Uint8Array(readFileSync(join(CORPUS_DIR, sc.file)));
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Canonical hash of decoded LONG values: 8 bytes little-endian each. */
export function hashLongs(values: BigInt64Array): string {
  const h = createHash('sha256');
  const le = new Uint8Array(values.length * 8);
  const view = new DataView(le.buffer);
  for (let i = 0; i < values.length; i++) view.setBigInt64(i * 8, values[i], true);
  return h.update(le).digest('hex');
}

/** Canonical hash of decoded DOUBLE values: the IEEE bits, 8 bytes little-endian each. */
export function hashDoubles(values: Float64Array): string {
  const le = new Uint8Array(values.length * 8);
  const view = new DataView(le.buffer);
  for (let i = 0; i < values.length; i++) view.setFloat64(i * 8, values[i], true);
  return createHash('sha256').update(le).digest('hex');
}

/** Canonical hash of decoded BINARY values: 4-byte little-endian length (-1 for null) + bytes. */
export function hashBinary(values: (Uint8Array | null)[]): string {
  const h = createHash('sha256');
  const len = new Uint8Array(4);
  const view = new DataView(len.buffer);
  for (const v of values) {
    view.setInt32(0, v === null ? -1 : v.length, true);
    h.update(len);
    if (v !== null) h.update(v);
  }
  return h.digest('hex');
}
