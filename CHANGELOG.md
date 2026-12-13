# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The format specification is kept in [`lastra-java`](https://github.com/QTSurfer/lastra-java/blob/master/FORMAT.md).

## [0.9.3] - 2026-12-12

Format review: the three implementations were compared with each other and with FORMAT.md. The wire
format is unchanged; every file that 0.9.2 read still reads.

### Fixed

- A damaged or hostile file raised `RangeError`, `TypeError` or read garbage. Header, descriptor,
  footer, frame, codec/type and decoded-size checks now end in a `LastraFormatError` that says what is
  wrong; row-group counts must add up to the header's row count; a stream's own count (ALP, Gorilla,
  Pongo) must equal the declared rows before anything is allocated; bitstreams that end early raise
  instead of decoding zeros.
- The header's event counts are only read when the events flag is set (Java 0.8.1 to 0.8.6 left them
  set on files with declared but unwritten event columns).
- Files written by Java 0.8.1 to 0.8.6 with several row groups **and** events (a footer without the
  event entries) are read; their event columns have no checksum to verify.
- Files with the 4-byte legacy trailer and several row groups (found by walking the data), and zero-row
  series as older writers left them (no data, empty footer), are read.
- A file without the footer flag is refused (it cannot be located without a footer).
- `DELTA_VARINT` wraps at 64 bits like the Java codec.
- Reading row group 0 of a file stored without row groups returns the series instead of failing.
- Column metadata is parsed like the Java and Python readers do (a `:` inside a value, a pair that
  cannot be parsed is skipped, a key such as `__proto__` is an ordinary entry).

### Added

- `new LastraReader(buffer, { maxRows })`: refuse a file whose header declares more rows than that.
- `LastraFormatError`, `LastraReader.flags`, `parseMetadata`.
- Exact 64-bit readers: `readSeriesLongBigInt`, `readRowGroupLongBigInt`, `readEventLongBigInt`;
  `RowGroupStats.tsMinBigInt` / `tsMaxBigInt`.
- `readSeriesBinaryAsync` and `readRowGroupBinaryAsync` (read `VARLEN_GZIP` columns).
- The shared corpus (26 scenarios) with corpus, hardening and fuzz tests.
