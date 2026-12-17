# M17 — `edit_note` optimistic concurrency + documentation

> Source: GitHub issue #48. Branch: `feature/48-partial-note-editing`.
> Builds on `plans/M15-replace-in-note.md` and
> `plans/M16-read-note-lines.md`. Final milestone of the #48 implementation.

## Problem

`edit_note` rewrites whole fields (including `body`) with no protection against
concurrent modification between the client's read and its write. Issue #48 asks
for an optional optimistic-concurrency guard on `replace_in_note` and,
backward-compatibly, on `edit_note`. It also requires user-facing
documentation of the two new tools, their rules, and limitations.

## Goal

1. Add optional `expected_updated_time` to `edit_note`.
2. Document `replace_in_note`, `read_note_lines`, the concurrency guard, every
   rule/edge case, and known limitations in `docs/tools.md` and the other
   tool-reference surfaces.

## Part A — `edit_note` concurrency guard

- `EditNoteSchema` (`src/mcp/schemas.ts`): add
  `expected_updated_time: z.number().int().min(0).optional()`.
- `editNote` handler (`src/mcp/tools.ts`): destructure
  `{ note_id, expected_updated_time, ...rest }`. If `expected_updated_time` is
  defined:
  - `const current = await ctx.client.getNote(note_id, ['id', 'updated_time'])`;
  - if `current.updated_time !== expected_updated_time`, throw
    `expected_updated_time mismatch: note updated_time is <actual>, expected <expected>; no changes written`;
  - do not call `updateNote` and do not trigger sync on mismatch.
- `expected_updated_time` must NOT be forwarded in the `updateNote` payload.
- When absent, behaviour is unchanged (no extra `getNote` call).
- Sync still happens after successful update with `'edit_note'`.

### Unit tests

- `tests/mcp/schemas.test.ts`: `EditNoteSchema` accepts `expected_updated_time`;
  rejects non-integer/negative/wrong type.
- `tests/mcp/tools.test.ts`: existing `editNote` tests still pass unchanged;
  add tests for guard match (updates, payload excludes the guard field, sync
  triggered), guard mismatch (rejects with explanatory message, `updateNote` not
  called, sync not triggered), and absent guard (no `getNote` call).

## Part B — documentation

Update these files so the user-facing and AI-context docs match the
implementation:

1. **`docs/tools.md`**
   - Overview table: add `read_note_lines` (No) and `replace_in_note` (Yes);
     update tool count/reference line to 19 and registry line range.
   - Read tools table: `read_note_lines` input/output row.
   - Write tools table: `replace_in_note` input/output row; `edit_note` gains
     `expected_updated_time`.
   - Add a section for `read_note_lines`: POSIX line model (trailing newline not
     an extra line, empty body = 0 lines, CRLF stripped), range defaults/clamps
     and out-of-range empty result, pattern mode with `ignore_case`/`around`,
     block merging, structured `blocks` output, `max_chars` default/max and
     `text.length + 1` budget, soft cap for oversized single line,
     `next_start_line` semantics.
   - Add a section for `replace_in_note`: pair vs batch exclusivity, `new_text: ""`
     deletes, no-op rejection, exact-once rule unless pair-mode `replace_all`
     (rejected in batch), non-overlapping left-to-right occurrence counting,
     simultaneous batch matching on the original body with overlap rejection,
     CRLF alignment rule (CRLF iff `\r\n` with no lone `\n`, mixed = LF, inputs
     aligned to body style), read-back verification, sync after verified write,
     structured result fields including deletion/insertion collapsed line bounds
     and batch min/max bounds.
   - Add a concurrency section: `expected_updated_time` on both `replace_in_note`
     and `edit_note`; strict comparison with fetched `updated_time`; no write on
     mismatch; explain the unavoidable read-then-write race on the Data API as a
     known limitation (no retry loop).
2. **`PROMPT.md`**: tool counts 17 → 19; add `read_note_lines` (Read) and
   `replace_in_note` (Write) rows; note `expected_updated_time` on `edit_note`;
   add `src/note-text.ts` to the source file map and update handler/schema
   counts.
3. **`README.md`**: tool count 17 → 19 and mention partial editing/line reading
   in the description.
4. **`SBOM.md`**: tool counts 17 → 19 (lines mentioning 17 tools).
5. **`docs/architecture.md`**, **`docs/development.md`**, **`docs/testing.md`**:
   update tool counts to 19; add `src/note-text.ts` to the source tree in
   `docs/development.md`.
6. Leave `CHANGELOG.md` to the release process.

## Acceptance criteria

- `edit_note` accepts and enforces `expected_updated_time`; no payload leakage.
- Docs describe all rules and edge cases decided for #48 and the read-then-write
  race limitation.
- All tool-count references say 19 consistently.
- `pnpm test`, `pnpm lint`, `pnpm build` pass.

## Verification

```bash
cd /home/werner/dev/joplin-mcp
pnpm test
pnpm lint
pnpm build
grep -rn "17 tools\|17 MCP\|17 registered" README.md PROMPT.md SBOM.md docs tests src || true
```

## Follow-up (out of scope)

Heading/section-addressed reading (`read_note_section`, outline numbering like
`"0"`, `"2.2"`, revision guard, markdown heading-detection rules) is deferred to
a separate GitHub issue referencing #48.

## Rollback

Revert the milestone commit; `expected_updated_time` is optional and docs-only
changes are safe to revert independently.
