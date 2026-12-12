# Contributing

## Tests

```
npm ci
npm test          # vitest run
npm run lint      # tsc --noEmit
```

## The shared test corpus

`test/fixtures/corpus` holds a catalogue of small `.lastra` files and a `manifest.json` that says what
each one contains (flags, rows, columns, codecs, metadata, row-group statistics, and the SHA-256 of every
decoded column). The same folder is kept in `lastra-java` (`src/test/resources/corpus`) and `lastra-py`
(`tests/fixtures/corpus`).

The files are **written by lastra-java** (the canonical writer) and copied here unchanged; do not edit
them by hand. Here:

- `test/corpus.test.ts` reads every file and checks flags, rows, columns, metadata, row-group
  statistics and the hash of every decoded column against the manifest, row group by row group as well;
- `test/hardening.test.ts` covers the header and footer rules, files from older writers, row-group
  access, checksums, the `BigInt` readers and metadata parsing;
- `test/fuzz.test.ts` truncates, overwrites and bit-flips every file and requires a `LastraFormatError`
  (never a `RangeError`, a `TypeError` or a hang).

To regenerate after a deliberate change of the format or the scenarios, follow `CONTRIBUTING.md` in
`lastra-java`, then copy `src/test/resources/corpus/*` over `test/fixtures/corpus/` and run `npm test`.
