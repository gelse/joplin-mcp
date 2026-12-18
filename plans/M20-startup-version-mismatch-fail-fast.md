# M20 — Fail fast at startup on client/server version mismatch

> Source: GitHub issue #60 ("Fail fast at startup on Joplin client/server
> version mismatch").
> Implementation branch: `feature/60-startup-version-mismatch-fail-fast` (cut
> from `origin/testing`).
> Supersedes the startup fail-fast part of issue #26.
> Sibling plan: `plans/M19-sync-failure-visibility.md` (issue #59 — runtime
> sync health; independent, can land before or after).

## Problem

When Joplin Server raises its minimum client version, `joplin sync` exits 0
while logging `There was some errors: … In order to synchronise, please upgrade
your application to version X+` (the #21 incident; `JOPLIN_CLI_VERSION` is
currently pinned to `3.7.1`). During initial sync the wrapper detects the error
via `check_sync_errors()` and logs `[SYNC_FAIL]`, but then starts the periodic
loop and the MCP server anyway. The container looks healthy while the database
never syncs.

## Goal

Turn a version-mismatch detected during initial sync into a loud, actionable
startup failure: log the required and current versions and exit 1 before the
MCP server starts. Leave every other initial-sync failure class (network,
auth, lock) on today's log-and-continue path so temporary boot-time outages do
not become crash loops.

## Contract

- After the initial `joplin sync` completes (success or non-zero exit), inspect
  the initial-sync window (`LOG_TAIL_START` slice of `log.txt`, plus
  `sync-stdout.log` and `sync-stderr.log`) for the literal
  `please upgrade your application`.
- If found:
  - log an `ERROR` line containing the server-required version (extracted from
    the log message, e.g. `please upgrade your application to version 3.7.0+`),
    the currently pinned CLI version (`joplin version`), and the remedy (pull a
    newer image or rebuild with `--build-arg JOPLIN_CLI_VERSION=<n>`);
  - `exit 1` before the periodic loop and `node /app/dist/mcp/entry.js` start.
- If not found, all current initial-sync outcomes keep their existing
  behaviour unchanged (log FAIL/ABORT as today, continue).
- Add `please upgrade your application` to the `check_sync_errors()` pattern
  list at `entrypoint-combined.sh:143` (hardening: today the message is caught
  only through the generic `There was some errors` line).

## Implementation

1. `entrypoint-combined.sh`: add a focused check in the initial-sync section
   (after the sync attempt at `:765-810`, before the periodic loop starts).
   Reuse the existing window variables and `log_sync()`/`log` helpers; keep the
   exit beside the existing initial-sync failure handling.
2. Add the literal to `combined_pattern` (`:143`) and mirror it verbatim into
   the copies in `tests/test-check-sync-errors.sh` and
   `tests/test-sync-failure-diagnostics.sh`.
3. Never echo the whole log line if it could contain request details; log only
   the extracted version phrase / matched line.
4. Do not add a network version probe at startup: the server only reveals its
   minimum version during a sync attempt.

## Tests

- Bash: extend `tests/test-check-sync-errors.sh` (new pattern case) and
  `tests/test-sync-failure-diagnostics.sh` (structural coverage that the
  initial-sync path exits 1 on the upgrade message, and that generic initial
  failures do not).
- Run the existing shell suites (`make test` / `npm test` per repo docs).

## Docs

- `docs/sync.md` (minimum client version section): state that a version
  mismatch now aborts startup with a non-zero exit and actionable error.
- `docs/troubleshooting.md`: short entry pointing at the upgrade remedy.

## Out of scope

- Runtime sync-health state file, `/health` changes, tool warnings (M19).
- Failing startup on generic/transient initial-sync errors.
- Automatic image or CLI upgrade.
- Comparing versions during the connectivity probe.

## Acceptance criteria

- [ ] Initial sync with `please upgrade your application` in the sync window
      exits non-zero before the MCP server starts and logs the actionable
      message.
- [ ] Other initial-sync failure classes keep the current log-and-continue
      behaviour.
- [ ] Pattern added to `check_sync_errors()` and its verbatim test copies.
- [ ] Bash tests cover the new class and startup path; existing suites green.
- [ ] `docs/sync.md` and `docs/troubleshooting.md` updated.

## Guard notes

- Keep the literal pattern synced across `entrypoint-combined.sh` and both
  test-copy locations (deliberate duplication S1/S2).
- Do not log credentials; log only the version phrase.
