# M18 — Heading/section-addressed note reading

> Source: GitHub issue #51 ("Feature request: heading/section-addressed note
> reading (read_note_section) with revision guard"), an enhancement split out of
> #48. Branch: `feature/51-read-note-section` (cut from `origin/testing`).
> Implementation starts from this file alone.

## Problem

`read_note_lines` still requires the caller to know line numbers up front. For
long, structured markdown notes, clients want to find and read a logical part
of a note by its heading structure.

## Goal

Add three read-only MCP tools sharing one pure heading/outline scanner:

1. `read_note_section` — read a section by outline path.
2. `list_sections` — list the heading outline, optionally depth-limited.
3. `find_sections` — find the most specific sections containing a substring.

No existing tool behaviour changes. No revision guard is added to
`read_note_section`.

## Shared heading model

`src/markdown-outline.ts` implements one documented ATX-only scanner used by
all three tools (no new dependency):

- **ATX headings only**: 0–3 leading spaces, 1–6 `#`, then a space/tab or end of
  line. `#hashtag`, 7+ hashes and 4-space-indented lines are not headings.
- **Title extraction**: leading/trailing spaces and tabs trimmed; optional
  closing hashes preceded by a space/tab stripped (`## Title ##` → `Title`).
  A line with only `#`…`######` (plus optional whitespace) is an empty heading
  with title `""`. `# Title#` keeps `Title#`.
- **Escaped `\#`** is not a heading.
- **Fenced code blocks** (3+ backticks or tildes, up to 3 leading spaces;
  closing fence uses the same character, at least the opening length, only
  whitespace after it) are skipped; unclosed fences run to EOF. For backtick
  fences an info string containing a backtick does not open a fence.
- **Setext headings** (`===` / `---` underline) are explicitly unsupported.
- **Headings inside blockquotes/lists** (`> # x`, `- # x`) are not headings.
- CRLF is stripped from line text before matching; line numbers use the POSIX
  line model from `src/note-text.ts`.

### Outline paths

- Path depth equals the raw markdown heading level (1–6).
- Skipped ancestor levels are written as `0`: `# A` + `### B` → `1`, `1.0.1`;
  a document starting with `##` → `0.1`, `0.0.1` for a leading `###`.
- Sibling counters count real headings at that level under the nearest
  preceding lower-level heading (e.g. `# A`, `### B`, `## C` → `1`, `1.0.1`,
  `1.1`).
- Exact `"0"` is the preamble (lines before the first heading). Paths like
  `0.1` / `0.0.1` are real headings; synthetic paths (`1.0`, `0.0`) do not
  resolve.
- Valid path syntax: `"0"`, or 1–6 dot-separated components each matching
  `0` or `[1-9][0-9]*` (no leading zeros, whitespace, empty components or
  more than 6 components).

### Sections

- A heading section spans from its heading line through all descendants until
  the line before the next heading of the same or higher markdown level (or
  EOF).
- A section's **owned lines** are its heading line plus the following lines
  until the next heading of any level. Descendant headings and their content
  are not owned by the ancestor.
- Preamble owns all lines before the first heading (or the whole document when
  there are no headings).

## Tool contracts

### `read_note_section`

- Input: `{ note_id, section, max_chars? }` — `max_chars` 1–3500, default 3000.
  No revision/expected-time field and no line-range parameters.
- Malformed paths are rejected before fetching the note; unknown paths are
  rejected after parsing with an explanatory error.
- Output:
  ```json
  {
    "section": "2.2",
    "title": "And back to h1 chapter",
    "updated_time": 1700000000000,
    "total_lines": 42,
    "line_start": 10,
    "line_end": 15,
    "blocks": [{ "lines": [{ "line": 10, "text": "## And back to h1 chapter" }] }],
    "next_start_line": 13
  }
  ```
  - `title` is `""` for the preamble.
  - Heading sections include their heading line; `"0"` returns the preamble or
    the whole document when there are no headings.
  - `line_start`/`line_end` are the section's full 1-based inclusive bounds and
    are omitted when the section/preamble has zero lines.
  - `blocks` and truncation follow `read_note_lines`: budget is
    `text.length + 1` per line, one oversized first line is still emitted
    (soft cap), `next_start_line` is present only when truncated.
  - Callers resume truncated sections with
    `read_note_lines(start_line: next_start_line, end_line: section.line_end)`.

### `list_sections`

- Input: `{ note_id, depth? }` — `depth` integer 1–6 evaluates path component
  count; omitted means all levels; `0` is rejected.
- Output: `{ updated_time, total_lines, sections: [{ path, title, line }] }`
  in document order. Preamble is not listed. No capping.

### `find_sections`

- Input: `{ note_id, searchtext, case_sensitive? }` — `searchtext` 2–1000
  chars, plain substring; case-insensitive by default with `case_sensitive`
  (default `false`) as the documented toggle.
- Matches against each section's most-specific owned text: heading line as
  written (minus CRLF) plus its own body lines, joined with `\n` (so phrases
  spanning line breaks within the owned text match). Descendant content is
  never matched for a parent.
- Every section (including preamble `"0"`) is reported at most once, in
  document order. Preamble entries have `title: ""` and `line: 1`.
- Output: identical wrapper/descriptor shape to `list_sections`. No snippets,
  no `depth`, no `max_chars`.

## Implementation steps

1. `plans/M18-read-note-section.md` (this file).
2. **Pure module `src/markdown-outline.ts`**: heading scanner, fence tracker,
   path assignment, section spans/owned lines, path validation/resolution,
   `listOutlineSections`, `findMatchingSections`; plus line-capping helper
   shared with `read_note_lines` (extracted to `src/note-text.ts` so the two
   read tools cannot drift).
3. **Schemas** `ReadNoteSectionSchema`, `ListSectionsSchema`,
   `FindSectionsSchema` in `src/mcp/schemas.ts`.
4. **Handlers** `readNoteSection`, `listSections`, `findSections` in
   `src/mcp/tools.ts`, wired through `read_note_lines` to the shared capper.
5. **Registry** entries and descriptions in `src/mcp/tool-registry.ts`.
6. **Tool-count and documentation bookkeeping** 19 → 22 in
   `README.md`, `PROMPT.md`, `SBOM.md`, `docs/architecture.md`,
   `docs/development.md`, `docs/testing.md`, `docs/tools.md`; add the source
   module to documented layouts.
7. **Docs**: full prose contracts for the heading model, path grammar, three
   tools and their rules/edge cases in `docs/tools.md`.

## Unit tests

- `tests/markdown-outline.test.ts` (exhaustive, table-driven scanner cases):
  ATX levels/spacing/hash counts, closing hashes, empty headings, escaped
  hashes, CRLF, setext rejection, blockquote/list rejection, fence openers and
  closers (` and ~, lengths, indentation, trailing text, unclosed,
  backtick-in-info), path numbering including skipped levels and leading `##`/
  `###`, worked example spans, owned vs span lines, path syntax validation and
  resolution, depth filtering, search ownership/case/cross-line/dedup/preamble.
- `tests/mcp/schemas.test.ts`: accept/reject cases for all three schemas,
  including `searchtext` length bounds, `depth` 1–6, `max_chars` bounds.
- `tests/mcp/note-sections.test.ts`: handler behaviour for the three tools
  (worked example, empty notes/preamble, malformed/unknown paths, truncation
  and soft cap, depth filters, search semantics, no sync, error propagation,
  `getNote` field selection).
- `tests/mcp/tool-registry.test.ts`: count 22 and new names.

## Container integration tests

`tests/container/note-sections.test.ts` against the real MCP stack: outline
listing (full/depth), section reads for preamble/nested/spans, heading
detection edge cases (fences, setext, hashtags), truncation followed by
`read_note_lines` resume, search (case toggle, most-specific ownership,
preamble, dedup), malformed/unknown path errors. Update
`tests/container/mcp-connection.test.ts` count 22 and names.

## Acceptance criteria

- All three tools registered and executable through `ToolRegistry`.
- Heading model and every rule/edge case above covered by unit tests.
- Container integration tests cover the end-to-end tool flow.
- `pnpm test`, `pnpm lint`, `pnpm build` pass and docs/counts are consistent.

## Verification

```bash
cd /home/werner/dev/joplin-mcp
pnpm test
pnpm lint
pnpm build
make test-integration   # when Docker is available
```

## Rollback

Revert the milestone commit(s); the new module and tools are additive and do
not alter existing tool behaviour.
