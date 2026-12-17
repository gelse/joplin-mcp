# MCP Tools

Reader: an MCP client integrator wiring AI assistants to this server — which tools exist, what input each accepts, what each returns, and how errors are shaped.

## Tool overview

The server exposes 23 tools, registered in [`src/mcp/tool-registry.ts`](../src/mcp/tool-registry.ts):

| Tool             | Description                                    | Writes? |
| ---------------- | ---------------------------------------------- | ------- |
| `list_notes`     | List notes with pagination and metadata fields | No      |
| `list_notebooks` | List all notebooks/folders                     | No      |
| `search_notes`   | Search notes, folders, and tags                | No      |
| `read_note`      | Read a single note by ID                       | No      |
| `read_note_lines` | Read a note as numbered lines or matching blocks | No      |
| `read_note_section` | Read a markdown section by outline path         | No      |
| `list_sections`  | List a note's heading outline                  | No      |
| `find_sections`  | Find sections containing a substring           | No      |
| `read_notebook`  | Read a single notebook by ID                   | No      |
| `read_multinote` | Read multiple notes by IDs                     | No      |
| `read_tags`      | Get tags for a note                            | No      |
| `create_note`    | Create a new note                              | **Yes** |
| `create_folder`  | Create a new notebook                          | **Yes** |
| `edit_note`      | Edit an existing note                          | **Yes** |
| `replace_in_note` | Replace exact text in a note body              | **Yes** |
| `update_note_section` | Replace a section or a heading's own content | **Yes** |
| `edit_folder`    | Edit an existing folder                        | **Yes** |
| `create_tag`     | Create a new tag                               | **Yes** |
| `tag_note`       | Apply a tag to a note                          | **Yes** |
| `untag_note`     | Remove a tag from a note                       | **Yes** |
| `delete_note`    | Delete a note                                  | **Yes** |
| `delete_folder`  | Delete a folder                                | **Yes** |
| `sync`           | Report sync handling                           | No      |

All input is validated with [Zod](https://zod.dev/) schemas ([`src/mcp/schemas.ts`](../src/mcp/schemas.ts)). Every ID is a lowercase 32-character hex string. Writes persist to the local Data API immediately and reach Joplin Server on the next scheduled sync — see [`docs/sync.md`](sync.md).

## Read tools

| Tool             | Input                                                                  | Output                                            |
| ---------------- | ---------------------------------------------------------------------- | ------------------------------------------------- |
| `list_notebooks` | `{}`                                                                   | `Folder[]`                                        |
| `list_notes`     | `{ limit?: number (1–100), page?: number (≥1) }`                       | `{ items: Note[], has_more: boolean }`            |
| `search_notes`   | `{ query: string (1–1000 chars), type?: "note" \| "folder" \| "tag" }` | `SearchResult[]`                                  |
| `read_note`      | `{ note_id: string (32-char hex) }`                                    | `Note`                                            |
| `read_note_lines` | `{ note_id, start_line?, end_line?, pattern?, ignore_case?, around?, max_chars? }` | `{ updated_time, total_lines, blocks: { lines: { line, text }[] }[], next_start_line? }` |
| `read_note_section` | `{ note_id, section, max_chars? }`                                   | `{ section, title, updated_time, total_lines, line_start?, line_end?, blocks: { lines: { line, text }[] }[], next_start_line? }` |
| `list_sections`  | `{ note_id, depth? (1–6) }`                                            | `{ updated_time, total_lines, sections: { path, title, line }[] }` |
| `find_sections`  | `{ note_id, searchtext (2–1000 chars), case_sensitive? }`              | `{ updated_time, total_lines, sections: { path, title, line }[] }` |
| `read_notebook`  | `{ notebook_id: string (32-char hex) }`                                | `Folder`                                          |
| `read_multinote` | `{ note_ids: string[] (array of 32-char hex IDs) }`                    | `{ notes: Note[], errors: { note_id, error }[] }` |
| `read_tags`      | `{ note_id: string (32-char hex) }`                                    | `Tag[]`                                           |

### `search_notes` FTS limitation

`search_notes` returns empty results for notes created or edited through the Data API: Joplin's `/search` endpoint reads a SQLite full-text-search index that the headless CLI (`joplin server start`) does not build or update. Such notes remain readable via `list_notes`/`read_note` but are not findable through `search_notes`. This is a known upstream issue: [laurent22/joplin#11631](https://github.com/laurent22/joplin/issues/11631). Until it is resolved, locate recently-written notes with `list_notes` and filter client-side.

### Heading and section model

`read_note_section`, `list_sections`, `find_sections` and `update_note_section` share one pure markdown outline scanner ([`src/markdown-outline.ts`](../src/markdown-outline.ts)), implemented without an external markdown dependency:

- **ATX headings only**: 0–3 leading spaces, 1–6 `#`, then a space/tab or end of line. `#hashtag`, `#1`, 7+ hashes and 4-space-indented lines are not headings. Setext headings (`Title` followed by `===`/`---`) are **not supported**.
- **Titles**: leading/trailing spaces and tabs are trimmed; an optional closing sequence of `#`s preceded by a space/tab is stripped (`## Title ##` → `Title`). A line containing only hashes (`#`, `##  `) is an empty heading with title `""`. `# Title#` keeps `Title#`; `# Title ## extra` keeps `Title ## extra`.
- **Context restrictions**: `\# ...`, headings inside blockquotes/lists (`> # x`, `- # x`, `1. # x`) are not headings. Lines inside backtick or tilde fenced code blocks (` ``` ` / `~~~`, 3+ chars, up to 3 leading spaces) are skipped; a closing fence must use the same character, be at least as long as the opener, and have only trailing whitespace (an unclosed fence runs to EOF). For backtick fences, an info string containing a backtick does not open a fence.
- **CRLF**: trailing `\r` is stripped from each line (same POSIX line model as `read_note_lines`); heading titles and line numbers are unaffected.
- **Outline paths**: path depth equals the raw markdown heading level (1–6). Skipped ancestor levels are written as `0`, so `# A` + `### B` → `1`, `1.0.1`, and a document starting with `##` → `0.1` (`###` → `0.0.1`). Sibling counters count real headings at that level under the nearest preceding lower-level heading (`# A`, `### B`, `## C` → `1`, `1.0.1`, `1.1`). Exact `"0"` means the **preamble** (lines before the first heading, or the whole note when there are no headings). Synthetic paths such as `1.0` or `0.0` never resolve as outline paths for the read tools. `update_note_section` additionally accepts a trailing `.0` edit address (a valid heading path plus `.0`) to target that heading's own body lines without its heading or descendants; `.0` alone (`0.0`) and other synthetic paths do not resolve.
- **Path grammar**: for read tools, `"0"`, or 1–6 dot-separated components each matching `0` or `[1-9][0-9]*` (no leading zeros, whitespace, empty components, or more than 6 components). For `update_note_section`, the same grammar plus a valid heading path followed by `.0` (up to 7 components, final component `0`) to address the heading's own content; `"0"` remains the preamble. Syntax is validated independently of the note. Malformed paths fail with `Invalid section path "<path>": ...` before the note is fetched. Well-formed but absent paths fail with `Section not found: "<path>"`.
- **Section span**: a heading section starts at its heading line and includes all descendants until the line before the next heading of the **same or higher** markdown level (or EOF). Its **owned lines** are its heading line plus its own body lines until the next heading of **any** level; descendant content is not owned by the ancestor. The preamble owns all lines before the first heading.
- **Line bounds**: `line_start`/`line_end` are 1-based inclusive bounds; a zero-line preamble (empty note, or note starting with a heading) emits `blocks: []` and omits both fields. Heading sections always include their heading line.

### `read_note_section`

Reads one section by outline path without returning the whole note:

```json
{
  "section": "2.2",
  "title": "And back to h1 chapter",
  "updated_time": 1700000000000,
  "total_lines": 42,
  "line_start": 10,
  "line_end": 15,
  "blocks": [{ "lines": [
    { "line": 10, "text": "## And back to h1 chapter" },
    { "line": 11, "text": "back intro" }
  ] }],
  "next_start_line": 12
}
```

Rules and edge cases:

- `section` is `"0"` for the preamble (or the whole note when no headings exist; `title` is `""`) or a dot-separated path like `2.1` / `1.0.1`. The returned `section` is the resolved path.
- The section includes its heading line plus descendant content; `line_start`/`line_end` describe the **full** section bounds, even when output is truncated (omit both when the section/preamble has zero lines).
- `max_chars` defaults to 3000 and accepts 1–3500; the budget, soft cap, and `next_start_line` follow the same rules as `read_note_lines` (`text.length + 1` per line; a single oversized first line is still emitted). `next_start_line` is present only when truncated. Resume truncated sections with `read_note_lines(note_id, start_line: next_start_line, end_line: result.line_end)`.
- There is no revision guard: `expected_updated_time` is not supported (unknown input properties are stripped) and no consistency check is performed. `read_note_section` does not trigger sync.

### `list_sections`

Lists the heading outline in document order without returning any note body text:

```json
{
  "updated_time": 1700000000000,
  "total_lines": 42,
  "sections": [
    { "path": "1", "title": "Introduction", "line": 3 },
    { "path": "1.1", "title": "Background", "line": 7 }
  ]
}
```

- `sections` entries are `{ path, title, line }` where `line` is the 1-based heading line number. The preamble is not listed.
- `depth` (integer 1–6) filters by path component count, which equals the raw heading level; `depth: 0` is rejected as a validation error. Omitted means all levels (heading depth can still be less than 6 for skipped-level paths, e.g. a `###` entry has path length 3).
- No output cap applies and no sync is triggered.

### `find_sections`

Finds sections whose **own text** contains a plain substring (no regex) and returns the same `{ updated_time, total_lines, sections: [{ path, title, line }] }` shape as `list_sections`, in document order:

- `searchtext` must be 2–1000 characters. Matching is case-insensitive by default; set `case_sensitive: true` for case-sensitive matching (default `false`).
- The searchable text of a section is its heading line **as written** (including `#` markers, minus CRLF) plus its own body lines, joined with `\n`. Consequently, phrases can match across line breaks within a section's owned text, and markers like `##` are searchable; descendant content is never searched as part of a parent.
- Matches are deduplicated per section. The preamble is searchable and is returned as `{ path: "0", title: "", line: 1 }` (only when non-empty and matching).
- No snippets, matching line numbers, `depth`, or `max_chars` are supported. No sync is triggered.

### `read_note_lines`

Reads a note body as numbered lines without returning the whole body. Output is structured:

```json
{
  "updated_time": 1700000000000,
  "total_lines": 3,
  "blocks": [{ "lines": [{ "line": 1, "text": "first" }, { "line": 2, "text": "second" }] }],
  "next_start_line": 3
}
```

Rules and edge cases:

- **Line model (POSIX)**: lines split on `\n`; a trailing newline is a terminator and does **not** create an extra empty line (`"a\nb\n"` is 2 lines, `"a\n\n"` is 2 lines, `""` is 0 lines). A trailing `\r` (CRLF) is stripped from each line's `text` for display and pattern matching.
- **Range mode** (default, no `pattern`): `start_line` and `end_line` are 1-based and inclusive; `start_line` defaults to 1 and `end_line` defaults to `total_lines`. `end_line` beyond the note is clamped. `start_line` beyond `total_lines` returns `blocks: []` (not an error). `start_line > end_line` is rejected. A valid range is returned as a single block with absolute line numbers.
- **Pattern mode** (`pattern` non-empty): substring match per line only — matches never span lines. `ignore_case` defaults to `false`. `around` (0–50, default 0) adds that many context lines before/after each match, clipped to the note bounds and, when supplied, to `start_line`/`end_line`; matching selects the lines in that range plus matches before `start_line` whose context window (match ± `around`) reaches `start_line`, while returned lines stay absolute and are clipped to the range. Matches are sorted, expanded by `around`, and overlapping or adjacent ranges are merged into one block. No matches returns `blocks: []`. There is no `--` separator sentinel.
- **Truncation**: `max_chars` defaults to 3000 and accepts 1–3500. The budget counts `text.length + 1` per emitted line (the `+1` accounts for the line break). Lines are emitted in order until the next would exceed the budget; if no line has been emitted yet and the first candidate alone exceeds `max_chars`, that first line is emitted alone (soft cap) so callers can make progress. When lines are omitted, `next_start_line` is the 1-based line number of the first omitted candidate (use it as the next `start_line`); `next_start_line` is omitted when nothing was truncated. Resuming with `next_start_line` is strictly forward: it neither loses nor repeats lines.
- `read_note_lines` does not trigger sync.

## Write tools

| Tool            | Input                                                                                                                                                                          | Output              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| `create_note`   | `{ title (1–500 chars, required), parent_id (32-char hex, **required**), body? (max 1 MB), author? (max 200), source_url? (validated URL), is_todo?, todo_due? (unix ms) }`    | `Note`              |
| `create_folder` | `{ title (1–500 chars), parent_id? (32-char hex), icon? (JSON-object string) }`                                                                                                 | `Folder`            |
| `edit_note`     | `{ note_id (required), title?, parent_id?, body?, author?, source_url?, is_todo?, todo_due?, expected_updated_time?, silent? }`                                              | `{ success: true, updated_time, length_before, length_after }` |
| `replace_in_note` | `{ note_id, old_text?, new_text?, replacements?, replace_all?, expected_updated_time?, max_changed_lines?, max_context_words?, max_excerpt_chars?, silent? }`                                   | `{ success: true, updated_time, line_start, line_end, length_before, length_after, changed_lines: { line, text }[], affected_lines, affected_lines_total, changed_lines_truncated }` (or silent summary) |
| `update_note_section` | `{ note_id, section, content, expected_updated_time?, silent? }`                                                                                                           | `{ success: true, updated_time, line_start, line_end, length_before, length_after }` (or silent summary) |
| `edit_folder`   | `{ folder_id (required), title?, parent_id?, icon? }`                                                                                                                           | `Folder`            |
| `create_tag`    | `{ title (1–200 chars) }`                                                                                                                                                       | `Tag`               |
| `tag_note`      | `{ note_id, tag_id }`                                                                                                                                                           | `NoteTag`           |
| `untag_note`    | `{ note_id, tag_id }`                                                                                                                                                           | `{ success: true }` |

Field-level rules worth knowing before you build a client ([`src/mcp/schemas.ts`](../src/mcp/schemas.ts)):

- **`parent_id` is required for `create_note`** — a note must be created inside a notebook. For `edit_note` it is optional (moving a note between notebooks).
- **`icon` must be a JSON-object string** with `emoji`, `name`, and `type` fields, e.g. `"{\"emoji\":\"🧙\",\"name\":\"mage\",\"type\":1}"`, max 100 chars. A plain string or raw object is rejected.
- **`is_todo` accepts a boolean or any number**; any non-zero number means `true`.

### Bounded write responses

All line numbers reported by `edit_note`, `replace_in_note`, and `update_note_section` (`line_start`, `line_end`, `affected_lines`, `changed_lines[].line`) refer to the note **after** the change.

- **`edit_note`** returns `{ success: true, updated_time, length_before, length_after }` instead of echoing the full `Note`. Its optional `silent` flag is accepted for consistency; the response is already minimal. `length_before` requires a pre-write read of `id`, `body`, and `updated_time`.
- **`update_note_section`** returns `{ success: true, updated_time, line_start, line_end, length_before, length_after }`: no `changed_lines` (its text would just repeat the submitted `content`) and no `affected_lines`.
- **`replace_in_note`** returns `success: true` plus `updated_time`, `line_start`, `line_end`, `length_before`, `length_after` and reports:
  - `changed_lines`: `{ line, text }[]`, one entry per affected line. `text` is an excerpt around the replacement: up to `max_context_words` whitespace-delimited words before the replacement, the replacement text itself, and up to `max_context_words` words after it. The replacement text does not count toward those word limits. Windows are computed in the new body, attributed to the affected lines, and merged when a line contains multiple replacements. Deletions use the same before/after window around the deletion point. This excerpting applies on every call.
  - Each excerpt is hard-capped at `max_excerpt_chars` characters, including the replacement text. The cap window is centred on the replacement (spanning `floor((cap - replacement) / 2)` characters to either side, clamped inside the word window), so the replacement is always part of the excerpt — unless the replacement alone exceeds the cap, in which case the capped replacement is returned.
  - `max_changed_lines` caps `changed_lines` to the first N affected lines in ascending order (`0` returns no entries). Default `EDIT_MAX_CHANGED_LINES` (30); per-request value wins.
  - `max_context_words` sets the before/after word window (`0` returns the replacement text only). Default `EDIT_MAX_CONTEXT_WORDS` (10); per-request value wins.
  - `max_excerpt_chars` sets the hard character cap above (`0` returns empty excerpt text). Default `EDIT_MAX_EXCERPT_CHARS` (500); per-request value wins.
  - `affected_lines`: the full, untruncated list of affected post-change line numbers.
  - `affected_lines_total`: length of `affected_lines`.
  - `changed_lines_truncated`: `true` iff the line-count cap omitted some affected lines.
- **`silent: true`** on any of the three tools returns exactly `{ success: true, updated_time, length_before, length_after }`: no line bounds, `changed_lines`, `affected_lines`, `affected_lines_total`, or `changed_lines_truncated`. Failures remain MCP errors (`isError: true`) with content-free messages; there is no `success: false` body.

### `update_note_section`

Replaces a markdown section or only a heading's own content, addressed with the same heading paths as `read_note_section` plus a trailing `.0` edit address:

- **Address forms.** `section: "0"` targets the preamble (before the first heading, or the whole note if it has no headings). A heading path such as `"1"` or `"2.1"` targets the whole section, replacing the heading line plus its own body lines and **all descendants** until the next heading of the same or higher level. A heading path followed by `.0` (e.g. `"1.0"`, `"2.1.0"`) targets only that heading's own body lines between the heading line and the next heading of any level, keeping the heading line and all descendants untouched. The `.0` suffix is an edit-only address form; `"0.0"` never resolves.
- **Content and line endings.** `content` is a string (max 1 MB); `content: ""` deletes the addressed span (whole section, own content, or preamble). Replacement content is aligned to the note's line-ending style (LF input becomes CRLF for CRLF notes; CRLF becomes LF for LF notes). Multi-line content may be supplied with `\n` separators and is aligned as a whole. When a heading has no own body lines, content is inserted directly after the heading line.
- **Write, verify, sync.** The handler fetches `id`, `body`, and `updated_time`, resolves the target, writes only `body` via `updateNote`, re-reads the note, and requires the stored body to equal the expected body; otherwise it fails with `re-read verification failed: stored body does not match expected body; the note may have been modified concurrently`. When a `SyncManager` is wired, sync is triggered with `update_note_section` only after verification succeeds (the combined container has none and relies on its periodic loop).
- **Result.** Returns `{ success: true, updated_time, line_start, line_end, length_before, length_after }` (or the silent summary with `silent: true`), with 1-based post-change line bounds, raw body lengths before/after, and `updated_time` read back from the stored note. It does not return `changed_lines`.
- **Errors.** Invalid paths fail with `Invalid section path "<path>": ...` before fetching the note; absent paths fail with `Section not found: "<path>"`; stale writes fail with the `expected_updated_time` mismatch message below.

### `replace_in_note`

Applies exact substring replacements to a note body without rewriting the whole body. Input is either **pair mode** (`old_text` + `new_text`) or **batch mode** (`replacements`, 1–50 `{ old_text, new_text }` pairs), never both. `new_text: ""` deletes the matched text. Every pair must change something: `old_text === new_text` is rejected, as are empty `old_text` values (Zod enforces min length 1).

Matching and safety rules:

- **Exact matching on the original body.** Pair mode requires exactly one occurrence unless `replace_all: true`, which replaces every non-overlapping left-to-right occurrence. `replace_all` is rejected together with `replacements`.
- **Batch mode is all-or-nothing.** Every `old_text` must occur exactly once in the original body, matches are computed simultaneously against the original body, and overlapping ranges are rejected. Nothing is written if any validation or match fails. Errors name the offending index (e.g. `replacements[1]: old_text not found in note body`).
- **Line endings.** The body style is CRLF iff the body contains `\r\n` and no lone `\n`; otherwise LF (mixed bodies count as LF). `old_text`/`new_text` inputs are aligned to the body style before matching/writing (LF input becomes CRLF for CRLF bodies; `\r\n` becomes `\n` for LF bodies), so CRLF bodies stay CRLF.
- **Write, verify, sync.** The handler writes only `body` via `updateNote`, re-reads the note, and requires the stored body to equal the expected body; otherwise it fails with `re-read verification failed: stored body does not match expected body; the note may have been modified concurrently`. When a `SyncManager` is wired, sync is triggered with `replace_in_note` only after verification succeeds (the combined container has none and relies on its periodic loop).
- **Result.**
  ```json
  {
    "success": true,
    "updated_time": 1700000000000,
    "line_start": 2,
    "line_end": 3,
    "length_before": 42,
    "length_after": 43,
    "changed_lines": [
      { "line": 2, "text": "beta new text delta" },
      { "line": 3, "text": "next line" }
    ],
    "affected_lines": [2, 3],
    "affected_lines_total": 2,
    "changed_lines_truncated": false
  }
  ```
  `line_start`/`line_end` are 1-based inclusive bounds in the new body (batch results report min/max across all replacements). `changed_lines` contains bounded context excerpts as described under [Bounded write responses](#bounded-write-responses); for a deletion, the line containing the deletion point is reported with its excerpt, unless the deletion removes that line entirely (then `changed_lines`/`affected_lines` are `[]` and `line_end` collapses to `line_start` at the deletion point). `length_before`/`length_after` are raw body lengths in characters (including line-ending characters). `updated_time` is read back from the stored note. With `silent: true` only `{ success: true, updated_time, length_before, length_after }` is returned.
- **Errors.** Important failure messages: `old_text not found in note body`; `old_text occurs N times in note body; add surrounding context or set replace_all: true`; `replacements[i]: old_text occurs N times in note body; batch replacements require exactly one occurrence`; `replacements[i] and replacements[j] overlap in note body; no changes written`; `old_text equals new_text`.

## Optimistic concurrency (`expected_updated_time`)

`replace_in_note`, `update_note_section`, and `edit_note` accept an optional `expected_updated_time` (integer ≥ 0, unix milliseconds). When supplied, the handler fetches the note and compares the stored `updated_time` strictly; on mismatch it aborts with `expected_updated_time mismatch: note updated_time is <actual>, expected <expected>; no changes written` and performs no write or sync. When omitted, behaviour is unchanged.

**Known limitation:** the Joplin Data API offers no compare-and-swap update. There is an unavoidable race between the guard/read and the subsequent write, and between the write and read-back verification; the server does not retry or lock against concurrent writers. Use `expected_updated_time` to catch stale edits early, not as a hard concurrency guarantee.

## Delete tools

| Tool            | Input           | Output              |
| --------------- | --------------- | ------------------- |
| `delete_note`   | `{ note_id }`   | `{ success: true }` |
| `delete_folder` | `{ folder_id }` | `{ success: true }` |

## The `sync` tool

In the combined container the `sync` tool does **not** trigger a sync. The entrypoint's bash scheduler owns all syncing, and the MCP server is started without a `SyncManager` ([`src/mcp/entry.ts`](../src/mcp/entry.ts)). The tool always returns a fixed status ([`src/mcp/tools.ts`](../src/mcp/tools.ts)):

```json
{
  "status": "Sync is handled automatically on a schedule by the container entrypoint.",
  "lastSyncTime": null
}
```

Writes are picked up by the scheduler within one `SYNC_INTERVAL_SECONDS` window; see [`docs/sync.md`](sync.md) and [`docs/architecture.md#component-map`](architecture.md#component-map).

## Error response format

When a tool execution fails, the MCP server returns `isError: true` with a single text entry ([`src/mcp/server.ts`](../src/mcp/server.ts)):

```json
{
  "content": [{ "type": "text", "text": "Error message describing the failure" }],
  "isError": true
}
```

Two error classes are distinguished:

- **Validation errors** (Zod schema mismatch) are logged at `warn` level and name the field path and reason, e.g. `Validation error: note_id: Expected 32-character hex ID`
- **Execution errors** (API failures, timeouts) are logged at `error` level and read `Error executing <tool>: <message>`

**No note content in errors or logs.** Error responses and log lines never contain actual note content — bodies, titles, or caller-supplied text fields (`body`, `content`, `old_text`, `new_text`, `title`, `searchtext`, `pattern`, etc.). Error messages may reference identifiers and metadata only (`note_id`, section paths, field or replacement indices, counts, lengths, timestamps), e.g. `Bad request (400) accessing notes` without the upstream response body. The MCP server logs only tool names and field names (never raw inputs) at debug level, and validation warnings log issue paths and codes only. Data API error bodies are scrubbed before logging or returning because they may echo note content.

## Where to read next

- How the server and its transport are deployed: [`docs/architecture.md`](architecture.md)
- Running and extending the server locally: [`docs/development.md`](development.md)
