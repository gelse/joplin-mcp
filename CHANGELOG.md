# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/).

> **Live diff:** To see the full commit-level diff between releases, compare
> the release tags on GitHub (e.g. `v0.1.0...v0.2.0`).

## [Unreleased]

### Changed

- Bound edit-tool responses to avoid echoing note content ([#57](https://github.com/gelse/joplin-mcp/issues/57)):
  - `replace_in_note` returns `changed_lines` as bounded context excerpts (configurable `max_context_words` / `EDIT_MAX_CONTEXT_WORDS`, default 10; hard-capped at `max_excerpt_chars` / `EDIT_MAX_EXCERPT_CHARS` characters per entry, default 500, with the cap centred on the replacement so it is always included unless it alone exceeds the cap), plus `affected_lines`, `affected_lines_total`, and `changed_lines_truncated`; `max_changed_lines` / `EDIT_MAX_CHANGED_LINES` (default 30; `0` returns no excerpt entries) caps the excerpt array
  - `replace_in_note` now returns `success: true` on non-silent responses, matching `edit_note` and `update_note_section`
  - `edit_note` returns `{ success, updated_time, length_before, length_after }` instead of echoing the full `Note`
  - `update_note_section` returns `{ success, updated_time, line_start, line_end, length_before, length_after }` without `changed_lines`
  - `edit_note`, `replace_in_note`, and `update_note_section` accept `silent: true` for a summary-only response
  - Reported line numbers are post-change
- Errors and logs no longer include note content: raw tool-input debug logging is replaced by field names, Zod warnings log only issue paths/codes, and Data API error response bodies are scrubbed from errors and logs

### Fixed

- An empty `EDIT_MAX_CHANGED_LINES`, `EDIT_MAX_CONTEXT_WORDS`, or `EDIT_MAX_EXCERPT_CHARS` value is treated as unset and falls back to its default instead of coercing to `0`

## [0.3.2] - 2026-12-15

### Fixed

- Periodic post-sync E2EE decrypt now passes `--retry-failed-items`, so an item that fails decryption once no longer stays permanently encrypted behind a `SYNC_FAIL` that never clears ([#44](https://github.com/gelse/joplin-mcp/issues/44))
- Drop `DecryptionWorker` from the sync-error pattern: it is a routine log line, not an error, so healthy sync cycles no longer raise false-positive `SYNC_FAIL` ([#45](https://github.com/gelse/joplin-mcp/issues/45))
- Periodic E2EE verification now logs the IDs of items still encrypted after a decrypt attempt, aiding diagnosis when retry still fails

## [0.3.1] - 2026-10-16

### Changed

- Update CI workflows and add arm64 builds

### Documentation

- Split the README into topic pages under `docs/` (architecture, development, e2ee, migration, security, sync, testing, tools, troubleshooting) and remove stale analysis documents
- Strip source-line citations and source-code links from the README
- Fix stale claims in PROMPT.md and clarify the test-stack sync target wording
- Update code comments and tool/schema descriptions for the combined container; the sync tool description now covers both SyncManager paths
- Remove the historical migration note from docker-compose.yml

## [0.3.0] - 2026-10-13

### Added

- `make docker-test` — runs the unit test suite inside Docker, for machines without Node or pnpm installed

### Fixed

- Run the post-sync E2EE decrypt on every sync, not just at boot: with `JOPLIN_MASTER_PASSWORD` set, notes added remotely now decrypt as soon as the periodic sync pulls them ([#29](https://github.com/gelse/joplin-mcp/issues/29))
- Detect destructive SQLITE_BUSY signatures in sync logs and halt sync via a persistent marker file, limiting the issue #27 data-destruction scenario to at most one occurrence ([#27](https://github.com/gelse/joplin-mcp/issues/27))
- Add flock serialization around all `joplin sync` invocations (sync-vs-sync; does not cover Data API contention — see issue #27)
- Add deletion circuit-breaker (`SYNC_MAX_DELETE_COUNT`, `-1` disables) that halts sync when too many items would be deleted
- Run compose test stacks with generated container names instead of pinning `joplin-mcp`, so parallel test runs no longer collide
- Fix double sleep in the periodic halt gate and harden its structure test (M12)

## [0.2.2] - 2026-09-13

### Changed

- Bump pinned Joplin CLI to 3.7.1 in the combined container image
- Document Joplin Server version coupling in README; regenerate SBOM

### Documentation

- Record Plan #7 slow-initial-sync investigation verdict: remaining bottleneck is intrinsic to Joplin CLI; Data API contention during initial sync eliminated in 0.2.0 architecture

## [0.2.1] - 2026-09-02

### Fixed

- Sync error diagnostics resolved `log.txt` from `LOG_DIR`, which is not set in the combined container — the path now derives from `JOPLIN_PROFILE_DIR` ([Fixes #18](https://github.com/gelse/joplin-mcp/issues/18))

### Added

- `scripts/measure-initial-sync.sh` — measures initial-sync throughput (items/min) against a live Joplin Server

### Documentation

- Record Plan #7 slow-initial-sync investigation verdict: remaining bottleneck is intrinsic to the Joplin CLI; Data API contention during initial sync eliminated in the 0.2.0 architecture
- Document initial-sync timing expectations in README

### Changed (dev environment)

- Add shellcheck to devcontainer

## [0.2.0] - 2026-09-01

84 commits on `testing` since `origin/main` at branch cut.

### Added

- Combined single-container Dockerfile and entrypoint (`Dockerfile.combined`, `entrypoint-combined.sh`) — Joplin CLI + Data API + bash sync scheduler + MCP HTTP server in one container
- `MCP_HOST_PORT` environment variable for host-side MCP port mapping (container always listens on 3000)
- `JOPLIN_MASTER_PASSWORD` environment variable — declarative E2EE master password support on fresh container start ([`entrypoint-combined.sh`](entrypoint-combined.sh))
- `SQLITE_BUSY` retry logic with exponential backoff in `JoplinDataClient` for transient read errors during sync windows
- Sync failure diagnostics and connectivity probe (`check_sync_errors`)
- E2EE documentation section in README
- Container integration test infrastructure and test suites (notes-crud, folders-crud, search-tags, error-handling, mcp-connection)
- Unit tests for sync failure diagnostics, `SQLITE_BUSY` retry logic, and `check_sync_errors`
- CI workflow split: separate `unit-tests.yml` and `integration-tests.yml` workflows
- Release workflow (`release.yml`) and testing image publish (`publish-testing.yml`)
- Devcontainer setup and Makefile with self-documenting help target

### Changed

- Collapsed two-container production compose to single combined container (no more socat proxy)
- Replaced TypeScript `SyncManager` with a bash periodic-sync loop as the sole sync mechanism in the combined container
- Made sync behavior documentation and tool descriptions honest — scheduled sync only, no false write-triggered sync claims ([Fixes #13](https://github.com/gelse/joplin-mcp/issues/13))
- Bumped version to 0.2.0; fixed package metadata (repository, bugs, homepage URLs)

### Fixed

- Combined entrypoint review findings (drain loop, signal handling, log file paths)
- `tagNote`/`untagNote` to use correct Joplin Data API endpoints
- `SQLITE_BUSY` exhausted-path status code
- Sync error detection logic (inverted condition, unbounded log grep)
- SIGPIPE race in `check_sync_errors`
- 15 failing container integration tests across 4 test files
- Flaky `SQLITE_BUSY` tests with proper coverage
- Stale `test.yml` reference in SBOM.md
- Devcontainer forwarded port, permissions, and idempotent `groupadd`

### Removed

- Obsolete two-container build artifacts (`Dockerfile`, two-service `docker-compose.yml`)
- Legacy `test.yml` workflow (replaced by split unit/integration workflows)

## [0.1.0] - 2026-06-13

Initial development release.

- MCP server for Joplin exposing 17 tools (notes, folders, tags, search, sync)
- Joplin Data API HTTP client with token auth and session management
- Zod-validated input schemas for all tools
- TypeScript `SyncManager` serialized sync queue (legacy — superseded by bash scheduler in 0.2.0)
- Unit test suite with v8 coverage
- Container integration test infrastructure
- MIT license
