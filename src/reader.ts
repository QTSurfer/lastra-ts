import {
  MAGIC,
  FOOTER_MAGIC,
  HEADER_SIZE,
  FLAG_HAS_EVENTS,
  FLAG_HAS_FOOTER,
  FLAG_HAS_CHECKSUMS,
  FLAG_HAS_ROW_GROUPS,
  DataType,
  Codec,
  isValidCodec,
} from './constants.js';
import { decodeDeltaVarint, decodeDeltaVarintBigInt } from './codec/delta-varint.js';
import { decodeAlp } from './codec/alp.js';
import { decodeVarlen, decodeVarlenAsync } from './codec/varlen.js';
import { decodeRawLongs, decodeRawLongsBigInt, decodeRawDoubles } from './codec/raw.js';
import { decodeGorilla } from './codec/gorilla.js';
import { decodePongo } from './codec/pongo.js';

export interface ColumnInfo {
  name: string;
  dataType: DataType;
  codec: Codec;
  metadata: Record<string, string>;
}

export interface RowGroupStats {
  rowCount: number;
  offset: number;
  /** Minimum of the first LONG column in the group as a Number (exact up to 2^53). */
  tsMin: number;
  /** Maximum of the first LONG column in the group as a Number (exact up to 2^53). */
  tsMax: number;
  /** The exact minimum; the signed 64-bit minimum when the file has no LONG column. */
  tsMinBigInt: bigint;
  /** The exact maximum; the signed 64-bit maximum when the file has no LONG column. */
  tsMaxBigInt: bigint;
}

export interface LastraReaderOptions {
  /**
   * Refuse a file whose header declares more rows than this, in its series or its events.
   * The header alone decides how much memory a read allocates, so set it for files that come
   * from outside. No limit by default.
   */
  maxRows?: number;
}

/**
 * Thrown for every malformed file: bad header, bounds, footer, frame lengths, codec/type pairs,
 * undecodable columns, and checksum mismatches.
 */
export class LastraFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LastraFormatError';
  }
}

interface ColumnLocation {
  pos: number;
  len: number;
}

interface Parsed {
  flags: number;
  seriesRowCount: number;
  eventsRowCount: number;
  seriesColumns: ColumnInfo[];
  eventColumns: ColumnInfo[];
  hasChecksums: boolean;
  rowGroupCount: number;
  seriesLocs: ColumnLocation[];
  seriesCrcs: number[];
  rgStats: RowGroupStats[];
  rgColLocs: ColumnLocation[][];
  rgColCrcs: number[][];
  eventLocs: ColumnLocation[];
  eventCrcs: number[];
}

const TRAILER_SIZE = 8; // FOOTER_MAGIC (4) + footerSize (4)
const LEGACY_TRAILER_SIZE = 4; // FOOTER_MAGIC alone (files from before the size hint)
const MAX_SCANNED_GROUPS = 1_000_000;

function corrupt(what: string): LastraFormatError {
  return new LastraFormatError(`Corrupt Lastra file: ${what}`);
}

function describe(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

function footerSizeFor(
  rgCount: number,
  seriesCols: number,
  eventCols: number,
  hasChecksums: boolean,
): number {
  let size = 4 + 24 * rgCount + 4 * eventCols;
  if (hasChecksums) size += 4 * rgCount * seriesCols + 4 * eventCols;
  return size;
}

/**
 * Lastra file reader for TypeScript/JavaScript.
 *
 * Reads `.lastra` files written by the Java or Python LastraWriter.
 * Supports selective column access, row group filtering, and CRC32 verification.
 *
 * A malformed file raises a {@link LastraFormatError}; the reader never lets a `RangeError` or a
 * `TypeError` out of a damaged file.
 *
 * LONG columns come back as `Float64Array`, exact up to 2^53. For nanosecond timestamps use the
 * `*LongBigInt` readers, which return exact `BigInt64Array`s.
 *
 * @example
 * ```ts
 * const reader = new LastraReader(buffer);
 * // Full read
 * const ts = reader.readSeriesLong('ts');
 * // Row group filtering
 * for (let i = 0; i < reader.rowGroupCount; i++) {
 *   const stats = reader.rowGroupStats(i);
 *   if (stats.tsMax >= from && stats.tsMin <= to) {
 *     const close = reader.readRowGroupDouble(i, 'close');
 *   }
 * }
 * ```
 */
export class LastraReader {
  private readonly data: Uint8Array;
  /** The header flag bits as stored in the file (reserved bits included). */
  readonly flags: number;
  readonly seriesRowCount: number;
  readonly eventsRowCount: number;
  readonly seriesColumns: ColumnInfo[];
  readonly eventColumns: ColumnInfo[];
  readonly hasChecksums: boolean;
  readonly rowGroupCount: number;

  // Flat layout (no row groups)
  private readonly seriesLocs: ColumnLocation[];
  private readonly seriesCrcs: number[];

  // Row group layout
  private readonly rgStats: RowGroupStats[];
  private readonly rgColLocs: ColumnLocation[][]; // [rgIndex][colIndex]
  private readonly rgColCrcs: number[][]; // [rgIndex][colIndex]

  // Events (always flat)
  private readonly eventLocs: ColumnLocation[];
  private readonly eventCrcs: number[];

  constructor(buffer: ArrayBuffer | Uint8Array, options: LastraReaderOptions = {}) {
    this.data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let p: Parsed;
    try {
      p = parse(this.data, options.maxRows);
    } catch (e) {
      if (e instanceof LastraFormatError) throw e;
      throw corrupt(describe(e));
    }
    this.flags = p.flags;
    this.seriesRowCount = p.seriesRowCount;
    this.eventsRowCount = p.eventsRowCount;
    this.seriesColumns = p.seriesColumns;
    this.eventColumns = p.eventColumns;
    this.hasChecksums = p.hasChecksums;
    this.rowGroupCount = p.rowGroupCount;
    this.seriesLocs = p.seriesLocs;
    this.seriesCrcs = p.seriesCrcs;
    this.rgStats = p.rgStats;
    this.rgColLocs = p.rgColLocs;
    this.rgColCrcs = p.rgColCrcs;
    this.eventLocs = p.eventLocs;
    this.eventCrcs = p.eventCrcs;
  }

  /**
   * Read the footer size from the last 8 bytes of a Lastra file.
   * For HTTP Range requests: fetch last 8 bytes, then fetch footerSize bytes to parse RG stats.
   * @returns footer size in bytes, or -1 if not a valid Lastra trailer
   */
  static readFooterSize(trailer: Uint8Array): number {
    if (trailer.length < 8) return -1;
    const view = new DataView(trailer.buffer, trailer.byteOffset, trailer.byteLength);
    const magic = view.getUint32(trailer.length - 8, true);
    if (magic !== FOOTER_MAGIC) return -1;
    return view.getUint32(trailer.length - 4, true);
  }

  // --- Row group access ---

  /** Statistics for a specific row group. Returns undefined for flat files. */
  rowGroupStats(rgIndex: number): RowGroupStats | undefined {
    return this.rgStats[rgIndex];
  }

  /** All row group statistics. Empty for flat files. */
  allRowGroupStats(): readonly RowGroupStats[] {
    return this.rgStats;
  }

  readRowGroupLong(rgIndex: number, name: string): Float64Array {
    if (this.rgStats.length === 0) {
      this.checkFlatGroup(rgIndex);
      return this.readSeriesLong(name);
    }
    this.checkGroup(rgIndex);
    const [colIdx, col] = this.findColumn(this.seriesColumns, name);
    const loc = this.rgColLocs[rgIndex][colIdx];
    this.verifyRgCrc(rgIndex, colIdx, loc, name);
    return this.decodeLong(loc, this.rgStats[rgIndex].rowCount, col.codec, name);
  }

  readRowGroupLongBigInt(rgIndex: number, name: string): BigInt64Array {
    if (this.rgStats.length === 0) {
      this.checkFlatGroup(rgIndex);
      return this.readSeriesLongBigInt(name);
    }
    this.checkGroup(rgIndex);
    const [colIdx, col] = this.findColumn(this.seriesColumns, name);
    const loc = this.rgColLocs[rgIndex][colIdx];
    this.verifyRgCrc(rgIndex, colIdx, loc, name);
    return this.decodeLongBigInt(loc, this.rgStats[rgIndex].rowCount, col.codec, name);
  }

  readRowGroupDouble(rgIndex: number, name: string): Float64Array {
    if (this.rgStats.length === 0) {
      this.checkFlatGroup(rgIndex);
      return this.readSeriesDouble(name);
    }
    this.checkGroup(rgIndex);
    const [colIdx, col] = this.findColumn(this.seriesColumns, name);
    const loc = this.rgColLocs[rgIndex][colIdx];
    this.verifyRgCrc(rgIndex, colIdx, loc, name);
    return this.decodeDouble(loc, this.rgStats[rgIndex].rowCount, col.codec, name);
  }

  readRowGroupBinary(rgIndex: number, name: string): (Uint8Array | null)[] {
    if (this.rgStats.length === 0) {
      this.checkFlatGroup(rgIndex);
      return this.readSeriesBinary(name);
    }
    this.checkGroup(rgIndex);
    const [colIdx] = this.findColumn(this.seriesColumns, name);
    const loc = this.rgColLocs[rgIndex][colIdx];
    this.verifyRgCrc(rgIndex, colIdx, loc, name);
    return this.decodeBinary(loc, this.rgStats[rgIndex].rowCount, name);
  }

  /** Like {@link readRowGroupBinary}, and also reads VARLEN_GZIP columns (needs DecompressionStream). */
  async readRowGroupBinaryAsync(rgIndex: number, name: string): Promise<(Uint8Array | null)[]> {
    if (this.rgStats.length === 0) {
      this.checkFlatGroup(rgIndex);
      return this.readSeriesBinaryAsync(name);
    }
    this.checkGroup(rgIndex);
    const [colIdx] = this.findColumn(this.seriesColumns, name);
    const loc = this.rgColLocs[rgIndex][colIdx];
    this.verifyRgCrc(rgIndex, colIdx, loc, name);
    return this.decodeBinaryAsync(loc, this.rgStats[rgIndex].rowCount, name);
  }

  // --- Series readers (concatenate all RGs if present) ---

  readSeriesLong(name: string): Float64Array {
    if (this.rgStats.length > 0) {
      const result = new Float64Array(this.seriesRowCount);
      let offset = 0;
      for (let rg = 0; rg < this.rgStats.length; rg++) {
        const chunk = this.readRowGroupLong(rg, name);
        result.set(chunk, offset);
        offset += chunk.length;
      }
      return result;
    }
    const [idx, col] = this.findColumn(this.seriesColumns, name);
    const loc = this.seriesLocs[idx];
    this.verifyCrc(loc, this.seriesCrcs, idx, name);
    return this.decodeLong(loc, this.seriesRowCount, col.codec, name);
  }

  /** Exact variant of {@link readSeriesLong}: every 64-bit value survives, nanosecond timestamps included. */
  readSeriesLongBigInt(name: string): BigInt64Array {
    if (this.rgStats.length > 0) {
      const result = new BigInt64Array(this.seriesRowCount);
      let offset = 0;
      for (let rg = 0; rg < this.rgStats.length; rg++) {
        const chunk = this.readRowGroupLongBigInt(rg, name);
        result.set(chunk, offset);
        offset += chunk.length;
      }
      return result;
    }
    const [idx, col] = this.findColumn(this.seriesColumns, name);
    const loc = this.seriesLocs[idx];
    this.verifyCrc(loc, this.seriesCrcs, idx, name);
    return this.decodeLongBigInt(loc, this.seriesRowCount, col.codec, name);
  }

  readSeriesDouble(name: string): Float64Array {
    if (this.rgStats.length > 0) {
      const result = new Float64Array(this.seriesRowCount);
      let offset = 0;
      for (let rg = 0; rg < this.rgStats.length; rg++) {
        const chunk = this.readRowGroupDouble(rg, name);
        result.set(chunk, offset);
        offset += chunk.length;
      }
      return result;
    }
    const [idx, col] = this.findColumn(this.seriesColumns, name);
    const loc = this.seriesLocs[idx];
    this.verifyCrc(loc, this.seriesCrcs, idx, name);
    return this.decodeDouble(loc, this.seriesRowCount, col.codec, name);
  }

  readSeriesBinary(name: string): (Uint8Array | null)[] {
    if (this.rgStats.length > 0) {
      const result: (Uint8Array | null)[] = [];
      for (let rg = 0; rg < this.rgStats.length; rg++) {
        for (const v of this.readRowGroupBinary(rg, name)) result.push(v);
      }
      return result;
    }
    const [idx] = this.findColumn(this.seriesColumns, name);
    const loc = this.seriesLocs[idx];
    this.verifyCrc(loc, this.seriesCrcs, idx, name);
    return this.decodeBinary(loc, this.seriesRowCount, name);
  }

  /** Like {@link readSeriesBinary}, and also reads VARLEN_GZIP columns (needs DecompressionStream). */
  async readSeriesBinaryAsync(name: string): Promise<(Uint8Array | null)[]> {
    if (this.rgStats.length > 0) {
      const result: (Uint8Array | null)[] = [];
      for (let rg = 0; rg < this.rgStats.length; rg++) {
        for (const v of await this.readRowGroupBinaryAsync(rg, name)) result.push(v);
      }
      return result;
    }
    const [idx] = this.findColumn(this.seriesColumns, name);
    const loc = this.seriesLocs[idx];
    this.verifyCrc(loc, this.seriesCrcs, idx, name);
    return this.decodeBinaryAsync(loc, this.seriesRowCount, name);
  }

  // --- Event readers ---

  readEventLong(name: string): Float64Array {
    const [idx, col] = this.findColumn(this.eventColumns, name);
    const loc = this.eventLocs[idx];
    this.verifyCrc(loc, this.eventCrcs, idx, name);
    return this.decodeLong(loc, this.eventsRowCount, col.codec, name);
  }

  readEventLongBigInt(name: string): BigInt64Array {
    const [idx, col] = this.findColumn(this.eventColumns, name);
    const loc = this.eventLocs[idx];
    this.verifyCrc(loc, this.eventCrcs, idx, name);
    return this.decodeLongBigInt(loc, this.eventsRowCount, col.codec, name);
  }

  readEventDouble(name: string): Float64Array {
    const [idx, col] = this.findColumn(this.eventColumns, name);
    const loc = this.eventLocs[idx];
    this.verifyCrc(loc, this.eventCrcs, idx, name);
    return this.decodeDouble(loc, this.eventsRowCount, col.codec, name);
  }

  readEventBinary(name: string): (Uint8Array | null)[] {
    const [idx] = this.findColumn(this.eventColumns, name);
    const loc = this.eventLocs[idx];
    this.verifyCrc(loc, this.eventCrcs, idx, name);
    return this.decodeBinary(loc, this.eventsRowCount, name);
  }

  async readEventBinaryAsync(name: string): Promise<(Uint8Array | null)[]> {
    const [idx] = this.findColumn(this.eventColumns, name);
    const loc = this.eventLocs[idx];
    this.verifyCrc(loc, this.eventCrcs, idx, name);
    return this.decodeBinaryAsync(loc, this.eventsRowCount, name);
  }

  // --- Column info ---

  getSeriesColumn(name: string): ColumnInfo {
    return this.findColumn(this.seriesColumns, name)[1];
  }

  getEventColumn(name: string): ColumnInfo {
    return this.findColumn(this.eventColumns, name)[1];
  }

  // --- Internal ---

  private checkGroup(rgIndex: number): void {
    if (!Number.isInteger(rgIndex) || rgIndex < 0 || rgIndex >= this.rgStats.length) {
      throw new RangeError(
        `Row group ${rgIndex} does not exist; the file has ${this.rgStats.length}`,
      );
    }
  }

  /** A file without row groups is read as one group, number 0. */
  private checkFlatGroup(rgIndex: number): void {
    if (rgIndex !== 0) {
      throw new RangeError(
        `Row group ${rgIndex} does not exist; the file has 1 (it is stored without row groups)`,
      );
    }
  }

  private verifyCrc(loc: ColumnLocation, crcs: number[], idx: number, name: string): void {
    if (!this.hasChecksums || idx >= crcs.length) return;
    const colData = this.data.subarray(loc.pos, loc.pos + loc.len);
    const actual = crc32(colData);
    if (actual !== crcs[idx]) {
      throw new LastraFormatError(
        `CRC32 mismatch on column '${name}': expected 0x${crcs[idx].toString(16).padStart(8, '0')}, got 0x${actual.toString(16).padStart(8, '0')}`,
      );
    }
  }

  private verifyRgCrc(rgIndex: number, colIdx: number, loc: ColumnLocation, name: string): void {
    if (!this.hasChecksums || rgIndex >= this.rgColCrcs.length) return;
    const expected = this.rgColCrcs[rgIndex][colIdx];
    const colData = this.data.subarray(loc.pos, loc.pos + loc.len);
    const actual = crc32(colData);
    if (actual !== expected) {
      throw new LastraFormatError(
        `CRC32 mismatch on RG ${rgIndex} column '${name}': expected 0x${expected.toString(16).padStart(8, '0')}, got 0x${actual.toString(16).padStart(8, '0')}`,
      );
    }
  }

  private column(loc: ColumnLocation): Uint8Array {
    return this.data.subarray(loc.pos, loc.pos + loc.len);
  }

  private decodeLong(loc: ColumnLocation, count: number, codec: Codec, name: string): Float64Array {
    if (count === 0) return new Float64Array(0);
    return decoded(name, count, () => {
      switch (codec) {
        case Codec.DELTA_VARINT:
          return decodeDeltaVarint(this.column(loc), count);
        case Codec.RAW:
          return decodeRawLongs(this.column(loc), count);
        default:
          throw new Error(`Unsupported codec for LONG: ${codec}`);
      }
    });
  }

  private decodeLongBigInt(
    loc: ColumnLocation,
    count: number,
    codec: Codec,
    name: string,
  ): BigInt64Array {
    if (count === 0) return new BigInt64Array(0);
    return decoded(name, count, () => {
      switch (codec) {
        case Codec.DELTA_VARINT:
          return decodeDeltaVarintBigInt(this.column(loc), count);
        case Codec.RAW:
          return decodeRawLongsBigInt(this.column(loc), count);
        default:
          throw new Error(`Unsupported codec for LONG: ${codec}`);
      }
    });
  }

  private decodeDouble(
    loc: ColumnLocation,
    count: number,
    codec: Codec,
    name: string,
  ): Float64Array {
    if (count === 0) return new Float64Array(0);
    return decoded(name, count, () => {
      switch (codec) {
        case Codec.ALP:
          return decodeAlp(this.column(loc), count);
        case Codec.GORILLA:
          return decodeGorilla(this.column(loc), count);
        case Codec.PONGO:
          return decodePongo(this.column(loc), count);
        case Codec.RAW:
          return decodeRawDoubles(this.column(loc), count);
        default:
          throw new Error(`Unsupported codec for DOUBLE: ${codec}`);
      }
    });
  }

  private decodeBinary(loc: ColumnLocation, count: number, name: string): (Uint8Array | null)[] {
    if (count === 0) return [];
    return decoded(name, count, () => decodeVarlen(this.column(loc), count));
  }

  private async decodeBinaryAsync(
    loc: ColumnLocation,
    count: number,
    name: string,
  ): Promise<(Uint8Array | null)[]> {
    if (count === 0) return [];
    try {
      const values = await decodeVarlenAsync(this.column(loc), count);
      return decoded(name, count, () => values);
    } catch (e) {
      if (e instanceof LastraFormatError) throw e;
      throw corrupt(`column '${name}' cannot be decoded (${describe(e)})`);
    }
  }

  private findColumn(columns: ColumnInfo[], name: string): [number, ColumnInfo] {
    const idx = columns.findIndex((c) => c.name === name);
    if (idx < 0) throw new Error(`Column not found: ${name}`);
    return [idx, columns[idx]];
  }
}

/** Runs a decoder, turning whatever a damaged column makes it throw into a format error. */
function decoded<T extends { length: number }>(name: string, count: number, fn: () => T): T {
  let values: T;
  try {
    values = fn();
  } catch (e) {
    if (e instanceof LastraFormatError) throw e;
    throw corrupt(`column '${name}' cannot be decoded (${describe(e)})`);
  }
  if (values.length !== count) {
    throw corrupt(`column '${name}' decodes to ${values.length} values but ${count} were declared`);
  }
  return values;
}

// --- Parsing ---

function parse(data: Uint8Array, maxRows: number | undefined): Parsed {
  const n = data.byteLength;
  if (n < HEADER_SIZE) {
    throw corrupt(`the file is ${n} bytes, shorter than the ${HEADER_SIZE}-byte header`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  // Header
  const magic = view.getUint32(0, true);
  if (magic !== MAGIC) {
    throw new LastraFormatError(`Not a Lastra file (magic: 0x${magic.toString(16)})`);
  }
  const version = view.getUint16(4, true);
  if (version > 1) {
    throw new LastraFormatError(`Unsupported Lastra version: ${version}`);
  }
  const flags = view.getUint16(6, true);
  const seriesRowCount = view.getUint32(8, true);
  const seriesColCount = view.getUint32(12, true);
  const declaredEventRows = view.getUint32(16, true);
  const declaredEventCols = view.getUint16(20, true);

  if ((flags & FLAG_HAS_FOOTER) === 0) {
    throw corrupt(
      'the footer flag is not set; no writer produces such a file and the column offsets ' +
        'cannot be found without a footer',
    );
  }
  // The event counts only mean something when the events flag is set (FORMAT.md, "Header").
  const hasEvents = (flags & FLAG_HAS_EVENTS) !== 0;
  const eventsRowCount = hasEvents ? declaredEventRows : 0;
  const eventColCount = hasEvents ? declaredEventCols : 0;
  if (maxRows !== undefined && Math.max(seriesRowCount, eventsRowCount) > maxRows) {
    throw new LastraFormatError(
      `The file declares ${Math.max(seriesRowCount, eventsRowCount)} rows, above the limit of ${maxRows}`,
    );
  }
  const room = Math.floor((n - HEADER_SIZE) / 4); // a descriptor is at least 4 bytes
  if (seriesColCount > room || eventColCount > room) {
    throw corrupt('it declares more columns than the file can hold');
  }

  // Column descriptors
  let pos = HEADER_SIZE;
  let seriesColumns: ColumnInfo[];
  let eventColumns: ColumnInfo[] = [];
  [seriesColumns, pos] = readColumnDescriptors(data, view, pos, seriesColCount);
  if (hasEvents) {
    [eventColumns, pos] = readColumnDescriptors(data, view, pos, eventColCount);
  }
  const dataOffset = pos;

  const hasChecksums = (flags & FLAG_HAS_CHECKSUMS) !== 0;
  const hasRowGroups = (flags & FLAG_HAS_ROW_GROUPS) !== 0;

  const out: Parsed = {
    flags,
    seriesRowCount,
    eventsRowCount,
    seriesColumns,
    eventColumns,
    hasChecksums,
    rowGroupCount: 1,
    seriesLocs: [],
    seriesCrcs: [],
    rgStats: [],
    rgColLocs: [],
    rgColCrcs: [],
    eventLocs: [],
    eventCrcs: [],
  };

  // Two trailers coexist: [LAS!][footerSize] (current) and [LAS!] alone (files written before the
  // size hint). Try the current one first.
  let trailer: number;
  let hasHint: boolean;
  if (n >= TRAILER_SIZE && view.getUint32(n - 8, true) === FOOTER_MAGIC) {
    trailer = TRAILER_SIZE;
    hasHint = true;
  } else if (n >= LEGACY_TRAILER_SIZE && view.getUint32(n - 4, true) === FOOTER_MAGIC) {
    trailer = LEGACY_TRAILER_SIZE;
    hasHint = false;
  } else {
    throw corrupt('the footer trailer is missing (the file is truncated or not finished)');
  }
  const trailerStart = n - trailer;
  if (trailerStart < dataOffset) {
    throw corrupt('the footer trailer overlaps the column descriptors');
  }

  const eventCols = eventColumns.length;

  if (hasRowGroups) {
    parseWithRowGroups(data, view, out, dataOffset, trailerStart, hasHint, seriesColCount, eventCols);
  } else if (
    seriesRowCount === 0 &&
    seriesColCount > 0 &&
    eventCols === 0 &&
    dataOffset + trailer === n &&
    (!hasHint || view.getUint32(n - 4, true) === 0)
  ) {
    // A series with columns and no rows, as older writers left it: no column data and no footer
    // entries. Read it as empty columns.
    for (let i = 0; i < seriesColCount; i++) out.seriesLocs.push({ pos: dataOffset, len: 0 });
  } else {
    parseFlat(data, view, out, dataOffset, trailerStart, hasHint, seriesColCount, eventCols);
  }
  return out;
}

function frameLength(
  view: DataView,
  pos: number,
  limit: number,
  what: string,
): number {
  if (pos + 4 > limit) throw corrupt(`${what} starts at byte ${pos}, past the end of the data`);
  const len = view.getUint32(pos, true);
  if (pos + 4 + len > limit) {
    throw corrupt(`${what} declares ${len} bytes at byte ${pos}, more than the data that is left`);
  }
  return len;
}

function parseFlat(
  data: Uint8Array,
  view: DataView,
  out: Parsed,
  dataOffset: number,
  trailerStart: number,
  hasHint: boolean,
  seriesCols: number,
  eventCols: number,
): void {
  const totalCols = seriesCols + eventCols;
  const footerLen = totalCols * 4 * (out.hasChecksums ? 2 : 1);
  if (hasHint) {
    const footerSize = view.getUint32(data.byteLength - 4, true);
    if (footerSize !== footerLen) {
      throw corrupt(`the footer is ${footerSize} bytes but ${totalCols} columns imply ${footerLen}`);
    }
  }
  const footerStart = trailerStart - footerLen;
  if (footerStart < dataOffset) {
    throw corrupt(`the footer of ${footerLen} bytes does not fit the file`);
  }

  // Column positions come from walking the length prefixes; the footer holds checksums (and
  // offsets, which are redundant).
  let pos = dataOffset;
  for (let i = 0; i < seriesCols; i++) {
    const len = frameLength(view, pos, footerStart, `series column ${i}`);
    out.seriesLocs.push({ pos: pos + 4, len });
    pos += 4 + len;
  }
  for (let i = 0; i < eventCols; i++) {
    const len = frameLength(view, pos, footerStart, `event column ${i}`);
    out.eventLocs.push({ pos: pos + 4, len });
    pos += 4 + len;
  }
  if (pos !== footerStart) {
    throw corrupt(`the column data ends at byte ${pos} but the footer starts at byte ${footerStart}`);
  }

  if (out.hasChecksums) {
    let fp = footerStart + totalCols * 4; // skip offsets
    for (let i = 0; i < seriesCols; i++) {
      out.seriesCrcs.push(view.getUint32(fp, true));
      fp += 4;
    }
    for (let i = 0; i < eventCols; i++) {
      out.eventCrcs.push(view.getUint32(fp, true));
      fp += 4;
    }
  }
}

function parseWithRowGroups(
  data: Uint8Array,
  view: DataView,
  out: Parsed,
  dataOffset: number,
  trailerStart: number,
  hasHint: boolean,
  seriesCols: number,
  eventCols: number,
): void {
  const hasChecksums = out.hasChecksums;
  let eventEntries = true;
  let footerPos: number;
  let rgCount: number;

  if (hasHint) {
    const footerSize = view.getUint32(data.byteLength - 4, true);
    if (footerSize < 4 || footerSize > trailerStart - dataOffset) {
      throw corrupt(`the footer size ${footerSize} does not fit the file`);
    }
    footerPos = trailerStart - footerSize;
    rgCount = view.getUint32(footerPos, true);
    if (rgCount < 1) {
      throw corrupt(`the file has the row-groups flag but declares ${rgCount} row groups`);
    }
    const withEvents = footerSizeFor(rgCount, seriesCols, eventCols, hasChecksums);
    const withoutEvents = footerSizeFor(rgCount, seriesCols, 0, hasChecksums);
    if (footerSize === withEvents) {
      // the layout of FORMAT.md
    } else if (eventCols > 0 && footerSize === withoutEvents) {
      // Written by lastra-java 0.8.1 to 0.8.6, which left the event entries out of the footer
      // when a file had events and several row groups.
      eventEntries = false;
    } else {
      throw corrupt(`the footer is ${footerSize} bytes but ${rgCount} row groups imply ${withEvents}`);
    }
  } else {
    [footerPos, rgCount] = scanRowGroupsForFooter(
      view,
      dataOffset,
      trailerStart,
      seriesCols,
      eventCols,
      hasChecksums,
    );
  }

  // Footer: [rgCount][rg stats...][rg CRCs...][event offsets][event CRCs]
  let fp = footerPos + 4;
  let rowSum = 0;
  for (let i = 0; i < rgCount; i++) {
    const rgOffset = view.getUint32(fp, true);
    const rgRows = view.getUint32(fp + 4, true);
    const tsMinBig = view.getBigInt64(fp + 8, true);
    const tsMaxBig = view.getBigInt64(fp + 16, true);
    fp += 24;
    rowSum += rgRows;
    out.rgStats.push({
      rowCount: rgRows,
      offset: rgOffset,
      tsMin: Number(tsMinBig),
      tsMax: Number(tsMaxBig),
      tsMinBigInt: tsMinBig,
      tsMaxBigInt: tsMaxBig,
    });
  }
  if (rowSum !== out.seriesRowCount) {
    throw corrupt(`the row groups hold ${rowSum} rows but the header declares ${out.seriesRowCount}`);
  }

  if (hasChecksums) {
    for (let i = 0; i < rgCount; i++) {
      const crcs: number[] = [];
      for (let c = 0; c < seriesCols; c++) {
        crcs.push(view.getUint32(fp, true));
        fp += 4;
      }
      out.rgColCrcs.push(crcs);
    }
  }

  if (eventEntries) {
    fp += 4 * eventCols; // event offsets: redundant, the frames are walked below
    if (hasChecksums) {
      for (let i = 0; i < eventCols; i++) {
        out.eventCrcs.push(view.getUint32(fp, true));
        fp += 4;
      }
    }
  }
  // else: no event checksums to verify when the writer left the entries out.

  // Walk the row-group data to record per-group, per-column positions and lengths.
  let scan = dataOffset;
  for (let rg = 0; rg < rgCount; rg++) {
    const locs: ColumnLocation[] = [];
    for (let c = 0; c < seriesCols; c++) {
      const len = frameLength(view, scan, footerPos, `a column of row group ${rg}`);
      locs.push({ pos: scan + 4, len });
      scan += 4 + len;
    }
    out.rgColLocs.push(locs);
  }

  // Events follow the row groups in the data section.
  for (let i = 0; i < eventCols; i++) {
    const len = frameLength(view, scan, footerPos, `event column ${i}`);
    out.eventLocs.push({ pos: scan + 4, len });
    scan += 4 + len;
  }
  if (scan !== footerPos) {
    throw corrupt(`the column data ends at byte ${scan} but the footer starts at byte ${footerPos}`);
  }
  out.rowGroupCount = rgCount;
}

/**
 * Find the footer of a row-group file written without the size hint. Walks the data group by
 * group; at each boundary it tries to read the event columns and checks whether what remains up
 * to the trailer is exactly the footer those groups imply.
 */
function scanRowGroupsForFooter(
  view: DataView,
  dataOffset: number,
  trailerStart: number,
  seriesCols: number,
  eventCols: number,
  hasChecksums: boolean,
): [number, number] {
  let scan = dataOffset;
  let rgCount = 0;
  while (true) {
    let eventEnd = scan;
    let eventsValid = true;
    for (let e = 0; e < eventCols; e++) {
      if (eventEnd + 4 > trailerStart) {
        eventsValid = false;
        break;
      }
      const len = view.getUint32(eventEnd, true);
      if (eventEnd + 4 + len > trailerStart) {
        eventsValid = false;
        break;
      }
      eventEnd += 4 + len;
    }
    if (eventsValid && rgCount > 0) {
      const expected = footerSizeFor(rgCount, seriesCols, eventCols, hasChecksums);
      if (trailerStart - eventEnd === expected) return [eventEnd, rgCount];
    }
    if (scan >= trailerStart) {
      throw corrupt('could not locate the row-groups footer: the scan ran off the data');
    }
    let next = scan;
    for (let c = 0; c < seriesCols; c++) {
      if (next + 4 > trailerStart) {
        throw corrupt('truncated row-group data while scanning for the footer');
      }
      const len = view.getUint32(next, true);
      if (next + 4 + len > trailerStart) {
        throw corrupt(
          `invalid column length while scanning for the footer at byte ${next} (rgCount=${rgCount})`,
        );
      }
      next += 4 + len;
    }
    scan = next;
    rgCount++;
    if (rgCount > MAX_SCANNED_GROUPS) throw corrupt('the row-group scan exceeded 1M groups');
  }
}

// --- Column descriptors and metadata ---

const decoder = new TextDecoder();

function readColumnDescriptors(
  data: Uint8Array,
  view: DataView,
  start: number,
  count: number,
): [ColumnInfo[], number] {
  let pos = start;
  const columns: ColumnInfo[] = [];
  for (let i = 0; i < count; i++) {
    if (pos + 4 > data.byteLength) throw corrupt(`column descriptor ${i} is cut short`);
    const codec = data[pos] as Codec;
    const dataType = data[pos + 1] as DataType;
    const colFlags = data[pos + 2];
    const nameLen = data[pos + 3];
    pos += 4;
    if (pos + nameLen > data.byteLength) {
      throw corrupt(`the name of column descriptor ${i} is cut short`);
    }
    const name = decoder.decode(data.subarray(pos, pos + nameLen));
    pos += nameLen;

    let metadata: Record<string, string> = {};
    if (colFlags & 0x02) {
      if (pos + 2 > data.byteLength) throw corrupt(`the metadata length of column '${name}' is cut short`);
      const metaLen = view.getUint16(pos, true);
      pos += 2;
      if (pos + metaLen > data.byteLength) throw corrupt(`the metadata of column '${name}' is cut short`);
      metadata = parseMetadata(decoder.decode(data.subarray(pos, pos + metaLen)));
      pos += metaLen;
    }
    if (DataType[dataType] === undefined) throw corrupt(`column '${name}' has the unknown data type ${dataType}`);
    if (Codec[codec] === undefined) throw corrupt(`column '${name}' has the unknown codec ${codec}`);
    if (!isValidCodec(dataType, codec)) {
      throw corrupt(`column '${name}' is ${DataType[dataType]} but its codec is ${Codec[codec]}`);
    }
    columns.push({ name, dataType, codec, metadata });
  }
  return [columns, pos];
}

/** What Java's String.trim() removes: every character up to U+0020. */
const TRIM = /^[\u0000- ]+|[\u0000- ]+$/g;

/**
 * Decodes a metadata blob like the Java and Python readers do (FORMAT.md, "Metadata"): lenient, it
 * never throws. A pair that cannot be parsed is skipped and a blob that is not an object reads as an
 * empty map. Keys keep the order they were written in (except integer-like keys, which JavaScript
 * itself orders first).
 */
export function parseMetadata(json: string): Record<string, string> {
  const text = json.replace(TRIM, '');
  if (!text.startsWith('{') || !text.endsWith('}')) return {};
  const body = text.slice(1, -1);
  const map: Record<string, string> = {};
  if (body.replace(TRIM, '').length === 0) return map;
  for (const pair of body.split(',')) {
    const colon = pair.indexOf(':');
    if (colon < 0) continue;
    const key = pair.slice(0, colon).replace(TRIM, '').replaceAll('"', '');
    const value = pair.slice(colon + 1).replace(TRIM, '').replaceAll('"', '');
    if (key.length === 0) continue;
    // defineProperty: a key such as "__proto__" must become an entry, not change the prototype
    Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return map;
}

// --- CRC32 (IEEE 802.3, same as java.util.zip.CRC32) ---

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c;
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
