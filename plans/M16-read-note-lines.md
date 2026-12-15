# M16 — `read_note_lines`: line-range and pattern reading

> Source: GitHub issue #48. Branch: `feature/48-partial-note-editing`.
> Builds on the shared pure helpers in `src/note-text.ts` introduced by
> `plans/M15-replace-in-note.md` (POSIX line model, CRLF stripping,
> `getBodyLines`). Sibling: `plans/M17-edit-note-concurrency-and-docs.md`.

## Problem

An LLM client editing one part of a long note has no cheap way to read just
that part: `read_note` returns the whole body. This milestone adds a
line-oriented read tool so the client can inspect a range or find matching
lines with context, then edit via `replace_in_note`.

## Goal

Add the `read_note_lines` MCP tool (schema, handler, registry entry, unit
tests) with the contract below.

## Contract

### Input (`ReadNoteLinesSchema`, `src/mcp/schemas.ts`)

Plain `z.object(...)` (keep `extractSchemaShape()` working):

```ts
{
  note_id: joplinId,                 // 32-char hex
  start_line?: number,               // int >= 1, 1-based inclusive
  end_line?: number,                 // int >= 1, 1-based inclusive
  pattern?: string,                  // non-empty substring, matched per line
  ignore_case?: boolean,             // default false
  around?: number,                   // int 0–50, default 0
  max_chars?: number,                // int 1–3500, default 3000
}
```

Handler-level validation: if both `start_line` and `end_line` are given and
`end_line < start_line`, throw `Error('end_line must be greater than or equal to start_line')`.

### Line model (POSIX)

- Split the body on `\n`; strip one trailing `\r` from each line for display and
  matching (`getBodyLines` in `src/note-text.ts`).
- A trailing newline is a terminator, not an extra line: `"a\nb\n"` →
  `total_lines: 2`; `"a\n\n"` → 2 lines (`a`, `""`); `""` → `total_lines: 0`.
- Line numbers are 1-based and absolute even when a range/pattern is requested.

### Range mode (no `pattern`)

- `start_line` defaults to 1; `end_line` defaults to `total_lines`.
- If `start_line > total_lines` (or the note is empty): return `blocks: []`
  with `total_lines` and `updated_time` — not an error.
- Clamp `end_line` to `total_lines`.
- Return one block containing the selected lines.

### Pattern mode (`pattern` set)

- Match the pattern as a case-sensitive substring (or case-insensitive when
  `ignore_case: true`) against each line's text — never across lines.
- If `start_line`/`end_line` are given they restrict candidate lines, and
  context is clipped to the same range; returned line numbers stay absolute.
- `around` (default 0) expands each matching line to
  `[max(rangeStart, n-around), min(rangeEnd, n+around)]`.
- Expand, sort and merge overlapping or adjacent ranges into contiguous blocks.
- No matches → `blocks: []`.
- Each block is `{ lines: [{ line, text }] }` (the `--` separator from the
  issue is represented structurally instead of as a sentinel string).

### Truncation (`max_chars`)

- Default 3000; Zod allows 1–3500.
- Walk candidate lines across blocks in order, budget `text.length + 1` per
  emitted line. Stop before exceeding `max_chars`.
- Soft cap: if no line fits but candidates exist, emit the first candidate line
  alone so callers always make progress.
- Drop blocks left empty after truncation.
- When truncated, include `next_start_line` = line number of the first omitted
  candidate line (in pattern mode, the first omitted line of the next/remaining
  block). Omit the field entirely when not truncated.
- Budget is documented as `text.length + 1` (content characters plus newline
  overhead); line-number prefix is not counted.

### Output

```json
{
  "updated_time": 1734249600000,
  "total_lines": 42,
  "blocks": [
    { "lines": [ { "line": 1, "text": "first line" }, { "line": 2, "text": "second line" } ] }
  ],
  "next_start_line": 3
}
```

`updated_time` comes from the fetched note; `next_start_line` is omitted when
not truncated.

## Implementation steps

1. **Schema** `ReadNoteLinesSchema` in `src/mcp/schemas.ts`.
2. **Handler** `readNoteLines` in `src/mcp/tools.ts`:
   - `client.getNote(note_id, ['id', 'body', 'updated_time'])`, `body ?? ''`.
   - Build lines via `getBodyLines` from `src/note-text.ts`.
   - Implement range/pattern/merge/truncation rules above; return structured
     blocks.
3. **Registry** add `read_note_lines` entry in `src/mcp/tool-registry.ts` with
   a description covering range/pattern/around/max_chars, structured blocks and
   `next_start_line`.
4. **Tool-count bookkeeping** 18 → 19 in `tests/mcp/tool-registry.test.ts`,
   `tests/container/mcp-connection.test.ts`, `README.md`, `PROMPT.md`,
   `SBOM.md`, `docs/architecture.md`, `docs/development.md`,
   `docs/testing.md`, `docs/tools.md` (overview + read table row; full prose in M17).

## Unit tests

- `tests/mcp/schemas.test.ts`: accepts empty options, full options, rejects
  `start_line`/`end_line` < 1, `around` < 0 or > 50, `max_chars` > 3500 or < 1,
  empty `pattern`, wrong types, invalid id.
- `tests/mcp/tools.test.ts` (or a new `tests/mcp/read-note-lines.test.ts` using
  the existing mock pattern):
  - whole-note default range, verifies single block, `total_lines`, `updated_time`,
    `getNote` fields, no sync triggered.
  - explicit range; line numbers absolute.
  - empty note: `total_lines: 0`, `blocks: []`.
  - trailing newline POSIX behaviour.
  - CRLF body: `\r` stripped in returned text.
  - `start_line > total_lines` → `blocks: []`, no error.
  - `end_line > total_lines` clamped.
  - `end_line < start_line` rejects.
  - pattern mode: matches only matching lines with `around` context, blocks
    merged when adjacent/overlapping, non-adjacent blocks separate, `--` never
    appears.
  - `ignore_case` toggle.
  - pattern + range restricts matches and clips context.
  - pattern no matches → `blocks: []`.
  - `max_chars` truncation at line boundary with `next_start_line`; budget uses
    `text.length + 1`; `next_start_line` omitted when untruncated.
  - soft cap: single line longer than `max_chars` still returned alone with
    `next_start_line` pointing after it (or omitted at EOF).
  - pattern-mode truncation: `next_start_line` points to first omitted line.
  - client errors propagate.

## Acceptance criteria

- `read_note_lines` registered and executable through the registry.
- Every rule above has a unit test; pattern/truncation edge cases covered.
- `pnpm test`, `pnpm lint`, `pnpm build` pass.
- Tool-count references updated to 19.

## Verification

```bash
cd /home/werner/dev/joplin-mcp
pnpm test
pnpm lint
pnpm build
```

## Rollback

Revert the milestone commit; additive only.
