# M19 — Sync failure visibility: state file, `/health` sync block, tool warnings, opt-in unhealthy

> Source: GitHub issue #59 ("Surface sync health: state file, /health sync block,
> tool warnings, opt-in unhealthy healthcheck").
> Implementation branch: `feature/59-sync-failure-visibility` (cut from `origin/testing`).
> Supersedes issue #26 and the retired `plans/_finished/sync-failure-detection-plan.md`;
> absorbs the Node-side halt-marker read from the retired
> `plans/M14-node-health-e2ee-endpoint.md`.
> Implementation starts from this file alone.

## Problem

A sync failure can be invisible to operators and clients:

- `joplin sync` can exit 0 while logging errors in `log.txt` (e.g. the server
  minimum-version rejection from #21), or exit non-zero. `check_sync_errors()`
  (`entrypoint-combined.sh:137`) already detects the patterns and logs
  `[SYNC_FAIL]`, but nothing machine-readable records it.
- `GET /health` (`src/mcp/server.ts:148-152`) always returns `{"status":"ok"}`,
  so the Docker healthcheck stays green.
- Mutating MCP tools return plain success and the `sync` tool
  (`src/mcp/tools.ts:781`) says only that sync is automatic. Local writes are
  silently local-only while the container serves a stale database.

## Goal

Surface sync health through one ephemeral state file written by the bash sync
loop, read by Node and exposed via `/health`, the `sync` tool, and a
`syncWarning` on mutating-tool responses. Default behaviour stays unchanged
(healthcheck passes, `/health` HTTP 200); an opt-in env var makes `/health`
return 503 when sync is `broken`. No new endpoints or Dockerfile changes.

## Contract

### State file (bash writer, Node reader)

Path: `${LOG_DIR}/sync-state.json` = `/var/log/joplin/sync-state.json`; override
with `SYNC_STATE_FILE`. Written atomically (temp file in the same directory +
`mv`) after every sync outcome: initial sync, every periodic sync, and shutdown
final sync. Ephemeral: survives across syncs, resets on container recreate.

```json
{
  "status": "healthy | degraded | broken",
  "lastSuccessAt": "2026-12-18T10:00:00Z | null",
  "lastAttemptAt": "2026-12-18T10:05:00Z",
  "consecutiveFailures": 0,
  "errorClass": "version-mismatch | auth-encryption | network | unknown | null",
  "errorMessage": "truncated one-line message | null"
}
```

Transitions:

- Clean sync (`SYNC_EXIT == 0` and no `check_sync_errors()` pattern):
  `consecutiveFailures = 0`, `status = "healthy"`, `lastSuccessAt = lastAttemptAt`,
  `errorClass = null`, `errorMessage = null`.
- Failed sync (exit ≠ 0 or pattern detected): read previous state, increment
  `consecutiveFailures` (missing/unparsable → treat previous count as 0),
  `status = "degraded"` while below `SYNC_FAILURE_THRESHOLD` (default `3`) and
  `"broken"` at or above it; keep `lastSuccessAt`; set `errorClass` and
  `errorMessage`.
- No time-based staleness rule.

Error classification (`classify_sync_error()`, additive helper; the same sync
window is `LOG_TAIL_START` slice of `log.txt` plus `sync-stdout.log` /
`sync-stderr.log`). First match wins:

1. `version-mismatch`: literal `please upgrade your application`.
2. `auth-encryption`: `Master key is not loaded`, `no master key is currently
   loaded`, `Could not encrypt item`.
3. `network`: no class-1/2 match and `curl -sf --connect-timeout 5 --max-time 10
   "${JOPLIN_SERVER_URL}/api/ping?token=${JOPLIN_API_TOKEN}"` fails.
4. `unknown`: any other failure.

`check_sync_errors()` keeps its boolean contract and return codes; only the
pattern list gains the literal `please upgrade your application` (synced into
its verbatim test copies).

The state writer must also be callable from the exported periodic-loop
subshell (add to `export -f`). JSON escaping/merging may use `node` (present in
the image) or an equivalent helper; tests assert behaviour, not implementation.

### `/health` (Node)

`GET /health` returns:

```json
{
  "status": "ok",
  "sync": { "...state fields..." },
  "halt": null
}
```

- `sync`: parsed state file; omitted entirely when the state file is absent
  (native / two-container deployments keep today's response body with no
  `sync` key). Unparsable or incomplete file → a `sync` block with
  `status: "unknown"`.
- `halt`: `null` when `.sync-halt` is absent or empty; otherwise
  `{ "tag": "<TAG>", "issue": <number | null> }` using the same tag → issue
  mapping as `halt_marker_issue()` (`entrypoint-combined.sh:81-101`):
  `CIRCUIT_BREAKER` / `SYNC_ABORT` → `27`, `E2EE_*` → `29`, unknown non-empty
  tag → `null` issue (never guess).
- HTTP status: `200` by default. If `SYNC_ERROR_IS_CONTAINER_HEALTH` is truthy
  (`1`/`true`/`yes`, case-insensitive) **and** `sync.status === "broken"`,
  return `503` with the same JSON body. The existing
  `curl -f http://127.0.0.1:3000/health` check in `Dockerfile.combined:86-87`
  then fails; no healthcheck script or Dockerfile edit.

### Tools (Node)

- `sync` tool: when no `ctx.syncManager` is wired (combined container), keep
  the existing schedule hint and add `sync: { ...state }` (or `null` when the
  state file is absent). The `SyncManager` path is unchanged.
- Mutating tools (`mutatesData: true` on `RegisteredTool` for `create_note`,
  `edit_note`, `replace_in_note`, `update_note_section`, `create_folder`,
  `edit_folder`, `create_tag`, `tag_note`, `untag_note`, `delete_note`,
  `delete_folder`): in the central MCP response wrapper
  (`src/mcp/server.ts:85-92`), when state is `degraded`/`broken`, attach a
  `syncWarning` string to the result object:
  - `broken`: `SYNC_BROKEN: sync has failed N consecutive times (class: <class>) — changes are local-only until sync recovers; last successful sync: <lastSuccessAt or "never">`
  - `degraded`: `SYNC_DEGRADED: last sync attempt failed (class: <class>) — changes may be local-only until sync recovers`
- Omit `syncWarning` entirely (not `null`) when `healthy`, `unknown`, or no
  state file. Read tools never warn. Do not edit individual tool handlers for
  the warning.

## Implementation

### Bash (`entrypoint-combined.sh`, `export -f` block at `:1058-1059`)

1. Add env defaults near `:586-590`: `SYNC_FAILURE_THRESHOLD:-3`,
   `SYNC_STATE_FILE:-${LOG_DIR}/sync-state.json`,
   `SYNC_ERROR_IS_CONTAINER_HEALTH:-false`; export all three to the Node
   process at `:1145-1148` along with `JOPLIN_PROFILE_DIR` (for `.sync-halt`).
2. Add `classify_sync_error()` and the state writer helper near
   `check_sync_errors()` (`:137`); extend `combined_pattern` at `:143` with
   `please upgrade your application`.
3. Wire state updates at each outcome:
   - initial sync: failure branches around `:763-807` and success at `:809`;
   - periodic loop: failure branches around `:1076-1108` and success at `:1109`;
   - shutdown final sync: both outcomes around `:1248-1281`.
   Call the writer on every outcome; do not change whether syncing halts or
   continues.
4. State helper failures must be non-fatal (log a warning, continue).

### Node (`src/`)

1. Add `src/sync-state.ts`: `readSyncState(path)` (ready for unit tests with an
   injectable path), `readHaltMarker(profileDir)`, and the warning formatter.
   Do not throw on missing/unreadable/unparsable files.
2. `src/config.ts`: extend the zod schema with `syncStateFile`
   (default `/var/log/joplin/sync-state.json`),
   `syncErrorIsContainerHealth` (boolean, default false), and `joplinProfileDir`
   (default `/home/joplin/.config/joplin`), mirroring the env names above.
3. `src/mcp/entry.ts`: pass the new config values into `ToolContext` (or a
   state reader object) so handlers and the server share one reader.
4. `src/mcp/tool-registry.ts`: add optional `mutatesData?: boolean` to
   `RegisteredTool` (`:55`) and set it on the eleven mutating tools in `TOOLS`
   (`:62`).
5. `src/mcp/server.ts`: in the `/health` handler (`:148-152`) build the JSON
   body and choose 200/503; in the tool-result wrapper (`:85-92`) attach
   `syncWarning` for `mutatesData` tools when degraded/broken.
6. `src/mcp/tools.ts`: extend the `sync` handler (`:781`) return with the state
   block (no `SyncManager` branch only).

## Tests

- Bash (`tests/test-sync-failure-visibility.sh`, plus verbatim copies updated in
  `tests/test-check-sync-errors.sh` / `tests/test-sync-failure-diagnostics.sh`):
  each error class; `degraded` → `broken` at threshold; recovery resets count
  and sets `lastSuccessAt`; atomic write (no partial file); missing-state
  start; JSON escaping of messages containing quotes/newlines; non-fatal
  unwritable state path.
- Vitest (`tests/sync-state.test.ts`, `tests/mcp-server.test.ts` additions):
  `/health` with healthy/degraded/broken/missing/unparsable state; halt marker
  present/absent/unknown; `SYNC_ERROR_IS_CONTAINER_HEALTH` 503 only when broken;
  `syncWarning` appears only on mutating tools and only when degraded/broken;
  `sync` tool includes state; `SyncManager` sync path unchanged.
- Container test (`tests/container/`): write a crafted state file before the
  health check and assert `/health` shows it and a mutating tool response
  carries `syncWarning`; verify default healthcheck passes and the opt-in
  variable fails it on `broken`.

## Docs

- `docs/sync.md`: state file, classification, thresholds, `/health` sync/halt
  blocks, `syncWarning`, env vars.
- `docs/architecture.md#healthcheck`: `/health` contract and opt-in 503.
- `docs/troubleshooting.md`: stale-data/`SYNC_DEGRADED`/`SYNC_BROKEN` entry.
- `README.md`, `PROMPT.md`, `.env.example`: env table entries.

## Out of scope

- Silent-no-op / liveness-proof detection (MCP write marker + zero remote
  operations in the sync window) — deferred to a future issue; the state schema
  has no write-marker fields yet.
- Halting or refusing sync on generic sync errors.
- `SYNC_NOOP_THRESHOLD`.
- Email reports.
- `/health/e2ee` endpoint and Dockerfile E2EE-probe rewrite (M14 retired;
  `halt` in `/health` is the accepted read-side replacement).
- M13 periodic `check_e2ee_state()` wiring.

## Acceptance criteria

- [ ] State file written atomically after initial, periodic, and final sync
      outcomes with the fields and transitions above; thresholds configurable.
- [ ] `classify_sync_error()` returns the documented classes; existing
      `check_sync_errors()` callers and test lockstep unchanged.
- [ ] `/health` returns `{status, sync, halt}` as specified; `sync` omitted
      when absent; 503 only when opt-in env is truthy and status is `broken`.
- [ ] `sync` tool returns the state block; mutating tools carry `syncWarning`
      only when degraded/broken; read tools never warn.
- [ ] New bash, vitest, and container tests pass; existing suites stay green.
- [ ] Docs and env tables updated.

## Guard notes

- Deliberate duplication between `entrypoint-combined.sh` and its verbatim test
  copies (review S1/S2): copy new helper definitions verbatim into the test
  harness; do not refactor into sourced files.
- State file write/read failures must never break syncing, `/health`, or tool
  calls.
- Default healthcheck and `/health` HTTP 200 stay unchanged unless
  `SYNC_ERROR_IS_CONTAINER_HEALTH` is set.
