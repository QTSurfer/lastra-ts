<p align="center">
  <img src="logo.svg" alt="Lastra" width="420">
</p>

<p align="center">
  <a href="https://github.com/QTSurfer/lastra-ts/actions/workflows/ci.yml"><img src="https://github.com/QTSurfer/lastra-ts/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@qtsurfer/lastra"><img src="https://img.shields.io/npm/v/@qtsurfer/lastra" alt="npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg" alt="License"></a>
</p>

<p align="center">
  TypeScript reader for the <a href="https://github.com/QTSurfer/lastra-java">Lastra</a> columnar time series format.
</p>

---

## Features

- Read `.lastra` files written by the [Java](https://github.com/QTSurfer/lastra-java) and
  [Python](https://github.com/QTSurfer/lastra-py) writers (format: [FORMAT.md](https://github.com/QTSurfer/lastra-java/blob/master/FORMAT.md))
- Hardened for files from outside: bounds, footer, codec and decoded-size checks, a row limit, and
  one error type for every malformed file
- Selective column access — only requested columns are decompressed
- Built-in decoders: ALP, Gorilla, Pongo (doubles), delta-varint (timestamps), ZSTD/gzip (binary)
- **Apache Arrow interop** — convert to Arrow Table for use with DuckDB-WASM, Perspective, Arquero, etc.
- Browser + Node.js compatible
- Zero-copy `Float64Array` output for decoded doubles

## Install

```bash
npm install @qtsurfer/lastra
```

## Usage

```typescript
import { LastraReader } from '@qtsurfer/lastra';

// From fetch response
const buffer = await fetch('/data/btc-1h.lastra').then(r => r.arrayBuffer());
const reader = new LastraReader(buffer);

// Series data
const ts = reader.readSeriesLong('ts');           // Float64Array (timestamps, exact up to 2^53)
const close = reader.readSeriesDouble('close');    // Float64Array (prices)

// Column metadata
const meta = reader.getSeriesColumn('ema1').metadata;
// { indicator: 'ema', periods: '10' }

// Events (signals with independent timestamps)
const signalTs = reader.readEventLong('ts');
const types = reader.readEventBinary('type');      // (Uint8Array | null)[]
const data = reader.readEventBinary('data');       // ZSTD-compressed JSON

// Decode event strings
const decoder = new TextDecoder();
types.forEach((t, i) => {
  if (t) console.log(decoder.decode(t), data[i] ? JSON.parse(decoder.decode(data[i]!)) : null);
});
```

### Files from outside

The header alone decides how much memory a read allocates, so give the reader a row limit when the
file comes from a user. A malformed file always raises a `LastraFormatError` (a subclass of `Error`):
a bad header, offsets or lengths that do not fit the file, a column that does not decode to the rows
it declares, or a checksum mismatch.

```typescript
import { LastraReader, LastraFormatError } from '@qtsurfer/lastra';

try {
  const reader = new LastraReader(buffer, { maxRows: 5_000_000 });
  const close = reader.readSeriesDouble('close');
} catch (e) {
  if (e instanceof LastraFormatError) console.error('not a usable lastra file:', e.message);
  else throw e;
}
```

### Exact 64-bit integers

`readSeriesLong` returns a `Float64Array`, which is exact up to 2^53. Millisecond timestamps are
safe; nanosecond timestamps and other 64-bit integers are not. Use the `BigInt` readers for those:

```typescript
const ns = reader.readSeriesLongBigInt('ns');   // BigInt64Array, every value exact
```

## API

### `LastraReader`

`new LastraReader(buffer, { maxRows? })` — `buffer` is an `ArrayBuffer` or `Uint8Array`.

| Property / Method | Returns | Description |
|---|---|---|
| `seriesRowCount` | `number` | Number of series rows |
| `eventsRowCount` | `number` | Number of event rows (0 when the file has no events) |
| `rowGroupCount` | `number` | Number of row groups (1 for a file stored without row groups) |
| `flags` | `number` | The header flag bits as stored |
| `rowGroupStats(i)` / `allRowGroupStats()` | `RowGroupStats` | Row count, offset and the minimum and maximum of the first LONG column per group (empty for a file without row groups) |
| `seriesColumns` | `ColumnInfo[]` | Series column descriptors |
| `eventColumns` | `ColumnInfo[]` | Event column descriptors |
| `readSeriesLong(name)` | `Float64Array` | Decode a LONG series column |
| `readSeriesLongBigInt(name)` | `BigInt64Array` | Decode a LONG series column exactly |
| `readSeriesDouble(name)` | `Float64Array` | Decode a DOUBLE series column |
| `readSeriesBinary(name)` | `(Uint8Array\|null)[]` | Decode a BINARY series column |
| `readSeriesBinaryAsync(name)` | `Promise<...>` | Same, and reads `VARLEN_GZIP` columns (native `DecompressionStream`) |
| `readRowGroupLong(i, name)` / `…LongBigInt` / `…Double` / `…Binary` / `…BinaryAsync` | as above | One row group; a file without row groups is group 0 |
| `readEventLong(name)` | `Float64Array` | Decode a LONG event column |
| `readEventLongBigInt(name)` | `BigInt64Array` | Decode a LONG event column exactly |
| `readEventDouble(name)` | `Float64Array` | Decode a DOUBLE event column |
| `readEventBinary(name)` | `(Uint8Array\|null)[]` | Decode a BINARY event column |
| `readEventBinaryAsync(name)` | `Promise<...>` | Same, and reads `VARLEN_GZIP` columns |
| `getSeriesColumn(name)` | `ColumnInfo` | Get column descriptor with metadata |
| `getEventColumn(name)` | `ColumnInfo` | Get event column descriptor |

### `ColumnInfo`

```typescript
interface ColumnInfo {
  name: string;
  dataType: DataType;
  codec: Codec;
  metadata: Record<string, string>;
}
```

## Codec Support

| Codec | Type | Description | Bundle cost |
|---|---|---|---|
| `DELTA_VARINT` | LONG | Delta-of-delta + zigzag varint (timestamps) | 0 kB |
| `ALP` | DOUBLE | Adaptive lossless floating-point (~3-4 bits/value) | 0 kB |
| `GORILLA` | DOUBLE | XOR compression (Facebook VLDB 2015) | 0 kB |
| `PONGO` | DOUBLE | Decimal-aware erasure + Gorilla XOR (best for prices) | 0 kB |
| `VARLEN` | BINARY | Variable-length encoding | 0 kB |
| `VARLEN_ZSTD` | BINARY | Variable-length + ZSTD | ~3.8 kB gz |
| `VARLEN_GZIP` | BINARY | Variable-length + gzip (async, native `DecompressionStream`) | 0 kB |
| `RAW` | LONG/DOUBLE | Uncompressed / `Float64Array` zero-copy | 0 kB |

## Arrow Interop

Convert Lastra data to an Apache Arrow Table for integration with any Arrow-compatible tool.

```typescript
import { LastraReader, lastraToArrow, lastraToArrowColumns } from '@qtsurfer/lastra';

const buffer = await fetch('/data/btc-1h.lastra').then(r => r.arrayBuffer());
const reader = new LastraReader(buffer);

// All series columns
const table = lastraToArrow(reader);

// Selected columns only (others are not decompressed)
const partial = lastraToArrowColumns(reader, ['t', 'cls', 'vol']);

// One-liner: buffer → Arrow Table
import { readLastraAsArrow } from '@qtsurfer/lastra';
const table2 = readLastraAsArrow(buffer);
```

The resulting Arrow Table can be registered in DuckDB-WASM, used with Perspective, Arquero, Observable Plot, or any tool that accepts Arrow IPC.

## Cross-Language Testing

Test fixtures are generated by the [Java LastraWriter](https://github.com/QTSurfer/lastra-java) and read by the TS reader, ensuring wire format compatibility. Includes real BTC/USDT ticker data with mixed codecs (ALP + Gorilla + Pongo).

A shared corpus of 26 scenarios (every codec, row groups, events, metadata, unsorted timestamps,
nanosecond and extreme values, files from older writers) lives in `test/fixtures/corpus`, identical in
the Java, Python and TypeScript repositories. Its manifest carries a SHA-256 of every decoded column, so
each library is checked against the same values. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Copyright 2026 Wualabs LTD. Apache License 2.0 — see [LICENSE](LICENSE).
