# M15 — `replace_in_note`: partial note-body replacement

> Source: GitHub issue #48 ("Feature request: partial note editing and line-range
> reading (replace_in_note, read_note_lines) with optimistic concurrency").
> Branch: `feature/48-partial-note-editing` (cut from `origin/testing`).
> Sibling milestones: `plans/M16-read-note-lines.md` (read side) and
> `plans/M17-edit-note-concurrency-and-docs.md` (edit_note guard + docs).
> Implementation starts from this file alone.

## Problem

`edit_note` only replaces the whole `body`. Changing one line forces a full
read + full rewrite, which costs tokens, risks silent truncation/reformatting,
and saturates clients on long notes. This milestone adds a partial-edit tool
that reads the body, applies one or more exact substring replacements, verifies
the stored result, and returns only the changed lines.

## Goal

Add the `replace_in_note` MCP tool (schema, handler, registry entry, unit
tests) with the contract below. No existing tool behaviour changes in this
milestone.

## Contract

### Input (`ReplaceInNoteSchema`, `src/mcp/schemas.ts`)

The schema must remain a plain `z.object(...)` — `extractSchemaShape()` in
`src/mcp/schemas.ts` only handles `ZodObject` and returns `{}` for
`ZodEffects`. Cross-field validation therefore lives in the handler.

```ts
{
  note_id: joplinId,                                    // 32-char hex
  old_text?: string,                                    // pair mode, min 1, max 1_000_000
  new_text?: string,                                    // pair mode, max 1_000_000 ("" deletes)
  replacements?: Array<{ old_text: string; new_text: string }>, // batch mode, 1–50
  replace_all?: boolean,                                // pair mode only, default false
  expected_updated_time?: number,                       // int >= 0 (unix ms)
}
```

Handler-level validation (throw `Error`, no write):

- Exactly one mode: reject pair fields (`old_text`/`new_text`) combined with
  `replacements`; reject neither; reject `old_text` without `new_text` or vice
  versa.
- `replace_all: true` combined with `replacements` is rejected.
- Reject any pair where `old_text === new_text` (after line-ending alignment).

### Matching and replacement semantics

- Fetch the note with `client.getNote(note_id, ['id', 'body', 'updated_time'])`;
  treat `body ?? ''` as the body.
- If `expected_updated_time` is set and `note.updated_time !== expected_updated_time`,
  throw `expected_updated_time mismatch: note updated_time is <actual>, expected <expected>; no changes written`.
- Line endings: body style is CRLF iff the body contains `\r\n` and no lone `\n`;
  otherwise LF (mixed bodies count as LF). Align `old_text`/`new_text` to the
  body style: CRLF body → `text.replace(/\r?\n/g, '\r\n')`; LF body →
  `text.replace(/\r\n/g, '\n')`. Match against the unmodified stored body.
- Occurrences are counted **non-overlapping, left-to-right** (`indexOf` scan
  advancing by `old_text.length`).
- Pair mode:
  - 0 occurrences → throw `old_text not found in note body`.
  - >1 occurrences and `replace_all` not true → throw
    `old_text occurs <N> times in note body; add surrounding context or set replace_all: true`.
  - `replace_all: true` replaces all occurrences in one write.
- Batch mode: every `old_text` must occur exactly once in the **original** body
  (else throw naming `replacements[i]: ...`). Matched spans must not overlap
  (else throw naming the two indices). All replacements are computed against
  the original body simultaneously and applied in one `updateNote`.
- No-op check: if any pair's aligned `old_text === new_text`, reject before writing.
- Build the expected new body from the original body by applying the span edits
  in ascending offset order.

### Write, verification, sync

1. `await client.updateNote(note_id, { body: expectedBody })`.
2. Re-read `await client.getNote(note_id, ['id', 'body', 'updated_time'])`.
   If `(stored.body ?? '') !== expectedBody`, throw
   `re-read verification failed: stored body does not match expected body; the note may have been modified concurrently`.
3. If `ctx.syncManager` exists, `await ctx.syncManager.triggerSync('replace_in_note')`
   (only after verification passes).
4. Return `updated_time` from the re-read note.

## Output

```json
{
  "updated_time": 1734249600000,
  "line_start": 5,
  "line_end": 6,
  "length_before": 120,
  "length_after": 118,
  "changed_lines": [
    { "line": 5, "text": "new line one" },
    { "line": 6, "text": "new line two" }
  ]
}
```

- `changed_lines`: lines of the new body covered by replacement text, ascending,
  1-based line numbers (batch numbers may skip). Deletion → `[]`.
- `line_start`/`line_end`: 1-based inclusive bounds of the affected region in the
  new body. For deletion/insertion-only the region collapses to the edit-point
  line in the new body (clamped to ≥1); batch uses min/max across replacements.
- `length_before` / `length_after`: whole-body character lengths (`.length`).

## Implementation steps

1. **New helper module `src/note-text.ts`** (pure, exported, unit-tested):
   - `type LineEnding = '\n' | '\r\n'`
   - `detectLineEnding(body: string): LineEnding`
   - `alignLineEndings(text: string, style: LineEnding): string`
   - `interface BodyLine { number: number; text: string; start: number; end: number }`
   - `getBodyLines(body: string): BodyLine[]` — POSIX line model: split on `\n`;
     strip one trailing `\r` from each line's text; a trailing newline is a
     terminator and does not create an extra empty line; `""` → `[]`.
   - `findOccurrences(haystack: string, needle: string): number[]` — non-overlapping
     left-to-right offsets.
   - `lineNumberAtOffset(lines: readonly BodyLine[], bodyLength: number, offset: number): number`
     — 1-based line containing `offset` (last line with `start <= offset`),
     clamped to ≥1; returns 1 when `lines` is empty.
   - `applyReplacements(originalBody: string, edits: readonly { start: number; end: number; newText: string }[])`
     → `{ body: string; newStarts: number[]; changedLines: { line: number; text: string }[]; lineStart: number; lineEnd: number }`
     implementing the output rules above, or keep this logic in `tools.ts`
     with helpers in `note-text.ts` if cleaner.
2. **Schema** `ReplaceInNoteSchema` in `src/mcp/schemas.ts` with fields/limits above.
3. **Handler** `replaceInNote` in `src/mcp/tools.ts` implementing the contract;
   use `getNote` fields `['id', 'body', 'updated_time']`.
4. **Registry** add `replace_in_note` entry in `src/mcp/tool-registry.ts` with a
   description covering pair/batch/replace_all/expected_updated_time and the
   changed-lines result.
5. **Tool-count bookkeeping** (repo pins the count 17 in many places; see
   `tests/mcp/tool-registry.test.ts` comment): update 17 → 18 in
   `tests/mcp/tool-registry.test.ts`, `tests/container/mcp-connection.test.ts`,
   `README.md`, `PROMPT.md`, `SBOM.md`, `docs/architecture.md`,
   `docs/development.md`, `docs/testing.md`, `docs/tools.md` (overview + write
   table row; full prose is M17).

## Unit tests (add, do not only rely on manual checks)

- `tests/note-text.test.ts`: `detectLineEnding` (LF, CRLF, mixed, no newline),
  `alignLineEndings` both directions and idempotence, `getBodyLines`
  (empty, trailing newline, multiple blank lines, CRLF, no trailing newline),
  `findOccurrences` (0, 1, many, non-overlapping for `"aa"` in `"aaa"`),
  `lineNumberAtOffset`.
- `tests/mcp/schemas.test.ts`: `ReplaceInNoteSchema` accepts pair mode, batch
  mode, `replace_all`, `expected_updated_time`; rejects empty `old_text`,
  empty/51-item `replacements`, invalid id, invalid timestamp type.
- `tests/mcp/tools.test.ts` (or a new `tests/mcp/replace-in-note.test.ts` using
  the same mock-client/mock-syncManager/mock-logger pattern):
  - pair mode success: update payload, re-read verification, result shape
    (`updated_time`, `line_start`, `line_end`, `length_before`, `length_after`,
    `changed_lines`), sync triggered with `'replace_in_note'`.
  - multi-line replacement and deletion (`changed_lines: []`, collapsed bounds).
  - `old_text` absent → rejects, `updateNote` not called.
  - ambiguous `old_text` (2 occurrences, `replace_all` false) → rejects, no write.
  - `replace_all: true` replaces all occurrences and reports changed lines.
  - `old_text === new_text` rejected, no write.
  - batch success with two non-adjacent replacements, real line numbers.
  - batch rejects on not-found, multiple occurrences, overlapping matches (no write).
  - `replace_all` combined with `replacements` rejected.
  - pair fields + `replacements` together rejected; neither rejected;
    `old_text` without `new_text` rejected.
  - CRLF body + LF input: stored body keeps CRLF, replacement matches.
  - `expected_updated_time` match proceeds; mismatch rejects with explanatory
    message and does not call `updateNote`.
  - read-back mismatch (second `getNote` returns different body) rejects and
    does not trigger sync.
  - client errors propagate.

## Acceptance criteria

- `replace_in_note` is registered and executable via `ToolRegistry.executeTool`.
- All safety rules (exact-once unless `replace_all`, no-op rejection, batch
  all-or-nothing with overlap rejection, CRLF alignment, read-back verification,
  concurrency guard, sync after verified write) have direct unit tests.
- `pnpm test`, `pnpm lint`, and `pnpm build` pass.
- `docs/tools.md` count/overview reflects 18 tools (detailed prose deferred to M17).

## Verification

```bash
cd /home/werner/dev/joplin-mcp
pnpm test
pnpm lint
pnpm build
```

## Rollback

Revert the commit implementing this milestone; the added module, schema,
handler, registry entry and tests are additive and do not alter existing tool
behaviour.
