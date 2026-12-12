/** Magic bytes: "LAST" in LE */
export const MAGIC = 0x4C415354;

/** Footer sentinel: "LAS!" in LE */
export const FOOTER_MAGIC = 0x4C415321;

/** Current format version */
export const VERSION = 1;

/** Header size in bytes (4+2+2+4+4+4+2) */
export const HEADER_SIZE = 22;

export enum DataType {
  LONG = 0,
  DOUBLE = 1,
  BINARY = 2,
}

export enum Codec {
  RAW = 0,
  DELTA_VARINT = 1,
  ALP = 2,
  VARLEN = 3,
  VARLEN_ZSTD = 4,
  VARLEN_GZIP = 5,
  GORILLA = 6,
  PONGO = 7,
}

export const FLAG_HAS_EVENTS = 1;
export const FLAG_HAS_FOOTER = 1 << 1;
export const FLAG_HAS_CHECKSUMS = 1 << 2;
export const FLAG_HAS_ROW_GROUPS = 1 << 3;

/** Limits that come from the width of the wire fields (FORMAT.md, "Limits"). */
export const MAX_NAME_BYTES = 255;
export const MAX_METADATA_BYTES = 65535;

/**
 * Whether `codec` may encode a column of `dataType`:
 * LONG takes RAW or DELTA_VARINT, DOUBLE takes RAW, ALP, GORILLA or PONGO,
 * BINARY takes VARLEN, VARLEN_ZSTD or VARLEN_GZIP.
 */
export function isValidCodec(dataType: DataType, codec: Codec): boolean {
  switch (dataType) {
    case DataType.LONG:
      return codec === Codec.RAW || codec === Codec.DELTA_VARINT;
    case DataType.DOUBLE:
      return (
        codec === Codec.RAW || codec === Codec.ALP || codec === Codec.GORILLA || codec === Codec.PONGO
      );
    case DataType.BINARY:
      return (
        codec === Codec.VARLEN || codec === Codec.VARLEN_ZSTD || codec === Codec.VARLEN_GZIP
      );
    default:
      return false;
  }
}
