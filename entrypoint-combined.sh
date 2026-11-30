#!/bin/bash
set -euo pipefail

# =============================================================================
# Combined single-container entrypoint — joplin-core + joplin-mcp
# =============================================================================
# Consolidates entrypoint-core.sh + entrypoint-mcp.sh into one process.
#
# Signal flow:
#   docker stop → init sends SIGTERM → bash trap fires cleanup()
#     → kill periodic-sync loop (own process group, drain bounded ~10 s)
#     → send SIGTERM to MCP child (Node) and wait briefly for graceful close
#     → if Data API is still alive: stop it, then perform final joplin sync
#     → if Data API already died: skip final sync (would fail over loopback)
#     → exit 0
#
# Liveness: a monitor loop waits on BOTH MCP_PID and JOPLIN_SERVER_PID.
# If either child dies, we log which one failed, run cleanup, and exit non-zero
# so Docker's restart policy kicks in.
#
# The Data API binds to 127.0.0.1:${JOPLIN_DATA_API_PORT} (loopback-only).
# Joplin CLI hardcodes 127.0.0.1 in ClipperServer.ts; no proxy is needed
# because both the MCP server and the sync loop run inside the same container.
# =============================================================================

LOG_DIR="/var/log/joplin"
LOG_FILE="${LOG_DIR}/joplin-core.log"
SYNC_LOG_FILE="${LOG_DIR}/sync.log"

JOPLIN_PROFILE_DIR="${JOPLIN_PROFILE_DIR:-/home/joplin/.config/joplin}"
JOPLIN_LOG_FILE="${JOPLIN_PROFILE_DIR}/log.txt"
SYNC_HALT_MARKER="${JOPLIN_PROFILE_DIR}/.sync-halt"
SYNC_LOCK_FILE="${JOPLIN_PROFILE_DIR}/.sync-flock"

# Ensure log directory exists (should be created in Dockerfile, but be safe)
mkdir -p "${LOG_DIR}"

# -----------------------------------------------------------------------------
# Logging function — writes to both stderr (Docker logs) and log file
# -----------------------------------------------------------------------------
log() {
    local level="$1"
    shift
    local message="$*"
    local timestamp
    timestamp="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
    local line="[${timestamp}] [${level}] ${message}"
    echo "${line}" >&2
    echo "${line}" >> "${LOG_FILE}"
}

# -----------------------------------------------------------------------------
# Log sync events to a dedicated sync log file
# -----------------------------------------------------------------------------
log_sync() {
    local status="$1"
    shift
    local message="$*"
    local timestamp
    timestamp="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
    local line="[${timestamp}] [SYNC_${status}] ${message}"
    echo "${line}" >&2
    echo "${line}" >> "${SYNC_LOG_FILE}"
}

# -----------------------------------------------------------------------------
# Sync halt marker — tag-aware read side (backlog decision D4)
# -----------------------------------------------------------------------------
# The WRITE side of the halt marker is specific: every halt site emits its own
# bracketed tag plus the responsible issue number ([CIRCUIT_BREAKER] /
# [SYNC_ABORT] → issue #27, [E2EE_*] → issue #29). The READ side used to
# hardcode "issue #27" for ANY marker, wrongly routing E2EE halts (#29) to the
# destructive-deletion bug. The helpers below extract the tag from the marker's
# FIRST line and map it to the correct issue. Read path only: one `head` plus a
# pure-bash parse, executed solely in the refusal path.
#
# Fail-safe contract: any unknown state — missing/empty marker, no bracketed
# tag, unrecognized/future tag, unreadable file — yields an empty issue ref and
# callers fall back to the pre-D4 generic wording. Never a wrong issue.
# -----------------------------------------------------------------------------
# ----- D4 block begin: halt-marker read-side helpers (extracted verbatim by tests/test-sync-halt-tag-aware.sh) -----
halt_marker_tag() {
    local first_line tag=""
    # Guarded read: a missing/unreadable marker must never crash the caller.
    first_line="$(head -n 1 "${SYNC_HALT_MARKER}" 2>/dev/null || true)"
    # First bracketed UPPERCASE tag on the first line. Writer format:
    #   "<utc-timestamp> [TAG] reason. See issue #NN."
    # Anything else (no tag, lowercase/unknown shape) yields "" → generic wording.
    if [[ "${first_line}" =~ ^[^[]*\[([A-Z][A-Z0-9_]*)\] ]]; then
        tag="${BASH_REMATCH[1]}"
    fi
    echo "${tag}"
}

halt_marker_issue() {
    local tag="$1"
    case "${tag}" in
        CIRCUIT_BREAKER|SYNC_ABORT) echo "27" ;;
        E2EE_DECRYPT_FAIL|E2EE_DECRYPT_INCOMPLETE|E2EE_NO_MASTER_KEY) echo "29" ;;
        *) echo "" ;;
    esac
}

# Emits the two-line refusal pair for an existing halt marker, routing the
# operator to the issue named by the marker's tag. Unknown/unreadable states
# fall back to the pre-D4 generic wording (never a wrong issue).
log_halt_marker_refusal() {
    local tag issue
    tag="$(halt_marker_tag)"
    issue="$(halt_marker_issue "${tag}")"
    if [ -n "${issue}" ]; then
        log "ERROR" "Sync halt marker exists — refusing to sync (see ${SYNC_HALT_MARKER}, tag [${tag}], issue #${issue})"
        log "ERROR" "Remove ${SYNC_HALT_MARKER} to re-enable sync after investigating issue #${issue}"
    else
        log "ERROR" "Sync halt marker exists — refusing to sync (see ${SYNC_HALT_MARKER})"
        log "ERROR" "Remove ${SYNC_HALT_MARKER} to re-enable sync after investigating issue #27"
    fi
}

# Suffix for single-line logs that reference an existing halt marker:
# ", tag [TAG], issue #NN" — or empty (wording unchanged) for unknown states.
halt_marker_issue_note() {
    local tag issue
    tag="$(halt_marker_tag)"
    issue="$(halt_marker_issue "${tag}")"
    if [ -n "${issue}" ]; then
        echo ", tag [${tag}], issue #${issue}"
    fi
}
# ----- D4 block end -----

# -----------------------------------------------------------------------------
# Check log files for sync error patterns
# Returns 0 if no errors found, 1 if error patterns detected
# Usage: check_sync_errors <label> [log_offset]
# -----------------------------------------------------------------------------
check_sync_errors() {
    local label="$1"
    local log_offset="${2:-0}"
    local combined_pattern='\[error\]|There was some errors|Could not encrypt item|Master key is not loaded|no master key is currently loaded|SQLITE_BUSY|database is locked|Upgrading database from version 0|Current database version.*null'

    local files=(
        "${JOPLIN_LOG_FILE}"
        "${LOG_DIR}/sync-stdout.log"
        "${LOG_DIR}/sync-stderr.log"
    )

    local match=false
    for f in "${files[@]}"; do
        if [ ! -f "${f}" ]; then
            if [ "${f}" = "${JOPLIN_LOG_FILE}" ]; then
                log "WARN" "[${label}] ${f} not found — sync error detection limited to stdout/stderr logs"
            fi
            continue
        fi

        if [ "${f}" = "${JOPLIN_LOG_FILE}" ] && [ "${log_offset}" -gt 0 ]; then
            if grep -i -q -E "${combined_pattern}" <(tail -n +"${log_offset}" "${f}" 2>/dev/null) 2>/dev/null; then
                match=true
                break
            fi
        else
            if grep -i -q -E "${combined_pattern}" "${f}" 2>/dev/null; then
                match=true
                break
            fi
        fi
    done

    if [ "${match}" = true ]; then
        log "WARN" "[${label}] Sync log files contain error patterns — sync may have encountered issues despite exit code 0"
        return 1
    fi

    return 0
}

# -----------------------------------------------------------------------------
# Check log files for specifically DANGEROUS sync signatures (issue #27)
# Returns 0 if no dangerous patterns found, 2 if destructive signatures detected
# Usage: check_sync_danger <label> [log_offset]
# NOTE: tests duplicate these sync-safety functions verbatim in
# tests/test-check-sync-errors.sh — this duplication is DELIBERATE (test
# independence; code review 2026-09-21, finding S1) — keep the copies in
# lockstep: update both in the same commit.
# -----------------------------------------------------------------------------
check_sync_danger() {
    local label="$1"
    local log_offset="${2:-0}"
    local dangerous_pattern='SQLITE_BUSY|database is locked|Upgrading database from version 0|Current database version.*null'

    local files=(
        "${JOPLIN_LOG_FILE}"
        "${LOG_DIR}/sync-stdout.log"
        "${LOG_DIR}/sync-stderr.log"
    )

    for f in "${files[@]}"; do
        [ -f "${f}" ] || continue
        if [ "${f}" = "${JOPLIN_LOG_FILE}" ] && [ "${log_offset}" -gt 0 ]; then
            if grep -i -q -E "${dangerous_pattern}" <(tail -n +"${log_offset}" "${f}" 2>/dev/null) 2>/dev/null; then
                log "ERROR" "[${label}] DANGEROUS sync signature detected in ${f} — sync halted to limit data destruction"
                log "ERROR" "[${label}] Issue #27: ${f} contains destructive pattern; refusing further syncs"
                return 2
            fi
        else
            if grep -i -q -E "${dangerous_pattern}" "${f}" 2>/dev/null; then
                log "ERROR" "[${label}] DANGEROUS sync signature detected in ${f} — sync halted to limit data destruction"
                log "ERROR" "[${label}] Issue #27: ${f} contains destructive pattern; refusing further syncs"
                return 2
            fi
        fi
    done
    return 0
}

# -----------------------------------------------------------------------------
# Pre-sync item-count snapshot for the deletion circuit-breaker
# Returns counts on stdout; echoes "skip" and returns nonzero on failure.
# Caller treats a failed count as skip-with-WARN, never as 0.
# Each joplin ls is flock-wrapped with SYNC_LOCK_FILE.
# -----------------------------------------------------------------------------
get_sync_item_count() {
    local notes folders
    if ! notes=$(flock -w 60 "${SYNC_LOCK_FILE}" joplin ls -n 99999 2>/dev/null | wc -l); then
        log "WARN" "get_sync_item_count: note count failed — skipping check"
        echo "skip"
        return 1
    fi
    if ! folders=$(flock -w 60 "${SYNC_LOCK_FILE}" joplin ls / 2>/dev/null | wc -l); then
        log "WARN" "get_sync_item_count: folder count failed — skipping check"
        echo "skip"
        return 1
    fi
    echo "$((notes + folders))"
}

# -----------------------------------------------------------------------------
# Flattened, length-capped tail of the current decrypt attempt's stderr
# (backlog §5 F1a): the retry loop's per-attempt WARN previously surfaced
# none of e2ee-decrypt-stderr.log, leaving per-attempt failures opaque.
# Never fails (a missing/unreadable log yields an empty string): the caller
# embeds the result inside a log line. LOCKSTEP: copied verbatim into
# tests/test-check-sync-errors.sh (deliberate duplication, test independence).
# -----------------------------------------------------------------------------
decrypt_stderr_summary() {
    tail -n 2 "${LOG_DIR}/e2ee-decrypt-stderr.log" 2>/dev/null | tr '\n' ' ' | cut -c 1-300 || true
}

# -----------------------------------------------------------------------------
# Post-decrypt E2EE state check (M2-T3)
# Detection re-based per the plan's 2026-10-04 amendment on M2-T1's read-only
# SQLite probe — the drafted `joplin ls -l | grep '[Encrypted]'` probe is
# VOID: joplin 3.7.1 emits no such marker (Spike 3 comment in the M2-T1 block
# below). Counts rows with non-empty encryption_cipher_text instead.
# Return-code contract (mirrors check_deletion_circuit_breaker): 0 = PASS,
# 1 = SKIP-WARN (reserved; not currently produced), 2 = TRIP (writes the
# [E2EE_DECRYPT_INCOMPLETE] halt marker).
# Deliberate fail-closed deviation from the plan draft: the draft's "probe
# failed → warn, do not halt" (return 1) was converted to a TRIP so a probe
# that cannot confirm zero encrypted items never passes silently — same
# semantics as the verification gate's `case` in the M2-T1 block below.
# The probe is flock-wrapped with SYNC_LOCK_FILE (60 s) so it does not race a
# concurrent sync (same convention as get_sync_item_count).
# LOCKSTEP: the probe JS below duplicates the E2EE_VERIFY_SCRIPT in the M2-T1
# block and the inline node probe in Dockerfile.combined's HEALTHCHECK CMD
# (same SQL: rows with non-empty encryption_cipher_text across notes, folders,
# resources, tags, note_tags, revisions). Update all three in the same commit.
# The JS must stay free of single quotes: it is assigned via a single-quoted
# shell string.
# -----------------------------------------------------------------------------
check_e2ee_state() {
    local label="$1"

    # JOPLIN_MASTER_PASSWORD not set ⇒ nothing to check (no E2EE expected).
    if [ -z "${JOPLIN_MASTER_PASSWORD:-}" ]; then
        return 0
    fi

    local e2ee_state_probe_script='const s = require("/usr/local/lib/node_modules/joplin/node_modules/sqlite3").verbose();
const db = new s.Database(process.env.JOPLIN_DB_PATH, s.OPEN_READONLY, (err) => {
  if (err) { console.error(err.message); process.exit(1); }
  db.run("PRAGMA busy_timeout = 10000", (pe) => {
    if (pe) { console.error(pe.message); process.exit(1); }
    const sql = "SELECT " +
      "(SELECT count(*) FROM notes WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM folders WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM resources WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM tags WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM note_tags WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM revisions WHERE length(encryption_cipher_text) > 0) AS n";
    db.get(sql, (e, row) => {
      if (e) { console.error(e.message); process.exit(1); }
      console.log(row.n);
      const idSql = "SELECT id FROM notes WHERE length(encryption_cipher_text) > 0 " +
        "UNION ALL SELECT id FROM folders WHERE length(encryption_cipher_text) > 0 " +
        "UNION ALL SELECT id FROM resources WHERE length(encryption_cipher_text) > 0 " +
        "UNION ALL SELECT id FROM tags WHERE length(encryption_cipher_text) > 0";
      db.all(idSql, (e2, rows) => {
        if (e2) { console.error(e2.message); }
        else { console.log((rows || []).map(r => r.id).join(",")); }
        db.close();
      });
    });
  });
});'
    # The :- default keeps the exported form usable if JOPLIN_PROFILE_DIR is
    # not inherited (mirrors the entrypoint's own declaration default).
    local e2ee_state_db_path="${JOPLIN_PROFILE_DIR:-/home/joplin/.config/joplin}/database.sqlite"

    local enc_count
    enc_count=$(JOPLIN_DB_PATH="${e2ee_state_db_path}" flock -w 60 "${SYNC_LOCK_FILE}" node -e "${e2ee_state_probe_script}" 2>>"${LOG_DIR}/e2ee-decrypt-stderr.log") || enc_count=""
    # The count is validated as a plain non-negative integer before any
    # numeric use (`case`, like the M2-T1 verification gate): a failed probe
    # or garbage output cannot produce an "integer expression expected" error
    # and falls through to the fail-closed arm.
    case "${enc_count}" in
        0)
            log "INFO" "[${label}] E2EE state check passed; 0 encrypted items remaining"
            return 0
            ;;
        ''|*[!0-9]*)
            log "ERROR" "[${label}] E2EE state check failed: encrypted-item count probe failed or returned a non-integer — refusing to start periodic sync (issue #29)"
            log "ERROR" "[${label}] Remove ${SYNC_HALT_MARKER} after investigating"
            echo "$(date -u +'%Y-%m-%dT%H:%M:%SZ') [E2EE_DECRYPT_INCOMPLETE] verification probe failed (redundant post-decrypt check). See issue #29." > "${SYNC_HALT_MARKER}"
            return 2
            ;;
        *)
            log "ERROR" "[${label}] E2EE state check failed: ${enc_count} item(s) still encrypted after decrypt (issue #29)"
            log "ERROR" "[${label}] Remove ${SYNC_HALT_MARKER} after investigating"
            echo "$(date -u +'%Y-%m-%dT%H:%M:%SZ') [E2EE_DECRYPT_INCOMPLETE] ${enc_count} item(s) still encrypted (redundant post-decrypt check). See issue #29." > "${SYNC_HALT_MARKER}"
            return 2
            ;;
    esac
}

# ----- periodic-E2EE block begin: post-sync decrypt for the loop body (extracted verbatim by tests/test-periodic-e2ee-decrypt.sh) -----
# -----------------------------------------------------------------------------
# Periodic-path post-sync E2EE decrypt (issue #29 comment 6072403277)
# -----------------------------------------------------------------------------
# The boot path decrypts in the M2-T1 block below, but notes added remotely
# AFTER boot reach this container only through a PERIODIC sync — and the loop
# body never decrypted, so such notes stayed encrypted until the operator ran
# `joplin e2ee decrypt` by hand. This helper is the loop-side counterpart of
# the M2-T1 block: same gating (JOPLIN_MASTER_PASSWORD), same master-key
# preflight, same flock-serialized `joplin e2ee decrypt --force`, same
# 4×5 s bounded retry, same SQLite verification gate.
#
# Deliberate differences from the boot block (do NOT unify them away):
#   - NEVER writes the halt marker and NEVER touches START_PERIODIC_LOOP.
#     Halt-on-E2EE-failure in the loop is M13's detect-and-halt scope
#     (plans/M13-periodic-e2ee-state-check.md); a transient decrypt failure
#     here must only be logged — the next periodic sync retries naturally.
#   - Failures use log_sync FAIL/SKIP (never ABORT) and return nonzero for
#     the decrypt/verify failures; the loop body ignores the exit code.
#
# Runtime context — the function executes inside the `setsid bash -c` loop
# child, so:
#   - it MUST be listed in the `export -f` line below,
#   - it must not reference non-exported variables (JOPLIN_PROFILE_DIR
#     therefore gets the same `:-` default as check_e2ee_state above),
#   - decrypt output goes to the dedicated e2ee-decrypt-*.log files, NOT to
#     sync-stdout/stderr.log: the NEXT cycle's check_sync_errors greps those
#     files in full, so stale decrypt stderr there would false-FAIL a later
#     clean sync (decrypt runs after those checks in the same cycle, and the
#     next cycle's log.txt tail offset already excludes this cycle's lines).
#
# LOCKSTEP: the probe JS below duplicates the M2-T1 block's master-key probe
# (E2EE_MK_PROBE_SCRIPT) and its verification gate (E2EE_VERIFY_SCRIPT),
# which in turn duplicate check_e2ee_state and Dockerfile.combined's
# HEALTHCHECK probe (same SQL: syncInfoCache masterKeys count; rows with
# non-empty encryption_cipher_text). Deliberate duplication — the M2-T1
# block is extracted VERBATIM by tests/test-e2ee-master-key-preflight.sh and
# must not gain external dependencies. Update all copies in the same commit.
# The JS must stay free of single quotes: it is assigned via single-quoted
# shell strings.
# -----------------------------------------------------------------------------
run_periodic_e2ee_decrypt() {
    # Risk #1 guard (same as the boot block): no master password configured ⇒
    # E2EE was never enabled here; neither the probes nor the decrypt retry
    # budget may be spent on such deployments.
    if [ -z "${JOPLIN_MASTER_PASSWORD:-}" ]; then
        return 0
    fi

    # D3 preflight (same rationale as the boot block): zero master keys after
    # the sync means every decrypt attempt deterministically fails
    # ("cannot start because no master key is currently loaded"), so a doomed
    # 4×5 s retry is skipped instead of burned. NOT a halt: E2EE may be
    # (re)enabled on the server later; the next periodic sync re-checks.
    local periodic_mk_probe_script='const s = require("/usr/local/lib/node_modules/joplin/node_modules/sqlite3").verbose();
const db = new s.Database(process.env.JOPLIN_DB_PATH, s.OPEN_READONLY, (err) => {
  if (err) { console.error(err.message); process.exit(1); }
  db.run("PRAGMA busy_timeout = 10000", (pe) => {
    if (pe) { console.error(pe.message); process.exit(1); }
    db.get("SELECT value FROM settings WHERE key = ?", ["syncInfoCache"], (e, row) => {
      if (e) { console.error(e.message); process.exit(1); }
      if (!row) { console.log(0); db.close(); return; }
      let syncInfo = null;
      try {
        syncInfo = JSON.parse(row.value);
      } catch (e2) {
        console.error(e2.message);
        process.exit(1);
      }
      const masterKeys = (syncInfo && Array.isArray(syncInfo.masterKeys)) ? syncInfo.masterKeys : [];
      console.log(masterKeys.length);
      db.close();
    });
  });
});'
    local master_key_count
    master_key_count=$(JOPLIN_DB_PATH="${JOPLIN_PROFILE_DIR:-/home/joplin/.config/joplin}/database.sqlite" node -e "${periodic_mk_probe_script}" 2>>"${LOG_DIR}/e2ee-decrypt-stderr.log") || master_key_count=""
    case "${master_key_count}" in
        0)
            log_sync "SKIP" "Periodic E2EE decrypt skipped: no master key is present after the sync (E2EE disabled on the server?) — decrypt cannot succeed; retrying on the next periodic sync (issue #29)"
            return 0
            ;;
        ''|*[!0-9]*)
            log "WARN" "Periodic E2EE master-key preflight probe failed or returned a non-integer — cannot confirm master-key presence; proceeding with the bounded decrypt retry (downstream verification remains fail-closed) (issue #29)"
            ;;
        *)
            log "INFO" "Periodic E2EE master-key preflight passed: ${master_key_count} master key(s) present"
            ;;
    esac

    local decrypt_max_attempts=4
    local decrypt_backoff_s=5
    local decrypt_exit=1
    local dc
    for dc in $(seq 1 "${decrypt_max_attempts}"); do
        log "INFO" "Running periodic post-sync E2EE decrypt (attempt ${dc}/${decrypt_max_attempts})…"
        # --force mirrors the boot block (F1b): without it a non-interactive
        # prompt failure would exit 0 — a false pass the retry loop cannot
        # distinguish from success.
        if flock -w 120 "${SYNC_LOCK_FILE}" -c 'joplin e2ee decrypt --force --retry-failed-items' \
            > "${LOG_DIR}/e2ee-decrypt-stdout.log" 2> "${LOG_DIR}/e2ee-decrypt-stderr.log"; then
            decrypt_exit=0
            break
        fi
        local stderr_summary
        stderr_summary="$(decrypt_stderr_summary)"
        log "WARN" "Periodic joplin e2ee decrypt attempt ${dc} failed — backing off ${decrypt_backoff_s}s (last stderr: ${stderr_summary:-(none)})"
        sleep "${decrypt_backoff_s}"
    done

    if [ "${decrypt_exit}" -ne 0 ]; then
        log_sync "FAIL" "Periodic E2EE decrypt failed after ${decrypt_max_attempts} attempts — items synced this cycle may remain encrypted; continuing the loop, will retry on the next periodic sync (issue #29)"
        return 1
    fi

    # Verification gate (same SQLite count as the boot block / check_e2ee_state):
    # a partially completed decrypt exits 0 and can only be caught here.
    local periodic_verify_script='const s = require("/usr/local/lib/node_modules/joplin/node_modules/sqlite3").verbose();
const db = new s.Database(process.env.JOPLIN_DB_PATH, s.OPEN_READONLY, (err) => {
  if (err) { console.error(err.message); process.exit(1); }
  db.run("PRAGMA busy_timeout = 10000", (pe) => {
    if (pe) { console.error(pe.message); process.exit(1); }
    const sql = "SELECT " +
      "(SELECT count(*) FROM notes WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM folders WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM resources WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM tags WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM note_tags WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM revisions WHERE length(encryption_cipher_text) > 0) AS n";
    db.get(sql, (e, row) => {
      if (e) { console.error(e.message); process.exit(1); }
      console.log(row.n);
      db.close();
    });
  });
});'
    local remaining_enc
    local remaining_ids
    local verify_out
    verify_out=$(JOPLIN_DB_PATH="${JOPLIN_PROFILE_DIR:-/home/joplin/.config/joplin}/database.sqlite" node -e "${periodic_verify_script}" 2>>"${LOG_DIR}/e2ee-decrypt-stderr.log") || verify_out=""
    remaining_enc=$(printf '%s\n' "${verify_out}" | sed -n '1p')
    remaining_ids=$(printf '%s\n' "${verify_out}" | sed -n '2p')
    case "${remaining_enc}" in
        0)
            log_sync "PASS" "Periodic E2EE decrypt complete; 0 encrypted items remaining"
            return 0
            ;;
        ''|*[!0-9]*)
            log_sync "FAIL" "Periodic E2EE verification failed: encrypted-item count probe failed or returned a non-integer — items may remain encrypted; continuing the loop, will retry on the next periodic sync (issue #29)"
            return 1
            ;;
        *)
            log_sync "FAIL" "Periodic E2EE verification failed: ${remaining_enc} item(s) still encrypted after decrypt (ids: ${remaining_ids:-(none)}) — continuing the loop, will retry on the next periodic sync (issue #29)"
            return 1
            ;;
    esac
}
# ----- periodic-E2EE block end -----

# -----------------------------------------------------------------------------
# Post-sync deletion circuit-breaker
# Return-code contract: 0 = check passed, 1 = check skipped (WARN), 2 = breaker tripped
# SYNC_MAX_DELETE_COUNT = -1 disables the circuit breaker.
# Every invocation MUST be in a conditional context (set -e invariant).
# -----------------------------------------------------------------------------
check_deletion_circuit_breaker() {
    local label="$1"
    local pre_count="$2"

    # SYNC_MAX_DELETE_COUNT = -1 disables the circuit breaker.
    if [ "${SYNC_MAX_DELETE_COUNT}" -lt 0 ]; then
        return 0
    fi

    # Validate BOTH counts BEFORE any arithmetic (set -e: a "skip" or
    # non-numeric operand in $(( )) would be a fatal arithmetic error).
    if [ -z "${pre_count}" ] || [ "${pre_count}" = "skip" ] || ! [ "${pre_count}" -ge 0 ] 2>/dev/null; then
        log "WARN" "[${label}] Pre-sync item count invalid ('${pre_count}') — skipping deletion circuit-breaker check"
        return 1
    fi

    # Suspicious-zero guard for the PRE count: `joplin ls` can fail silently
    # (exit 0, empty output) in either direction. A pre-count of 0 combined with
    # a post-count of 0 would compute deleted = 0 and pass the breaker while a
    # full wipe happened. Retry once; if still 0, skip — the breaker can only
    # compare like-for-like trusted measurements, and skipping is the safe default.
    if [ "${pre_count}" -eq 0 ]; then
        log "WARN" "[${label}] Pre-sync count is 0 — suspicious (possible joplin ls failure); cannot verify baseline, skipping deletion circuit-breaker check"
        return 1
    fi

    local post_count
    post_count=$(get_sync_item_count) || post_count="skip"  # guarded: skip path must not kill the caller
    if [ -z "${post_count}" ] || [ "${post_count}" = "skip" ] || ! [ "${post_count}" -ge 0 ] 2>/dev/null; then
        log "WARN" "[${label}] Post-sync item count failed — skipping deletion circuit-breaker check"
        return 1
    fi

    # Suspicious-zero guard (F3): `joplin ls` can fail silently (exit 0,
    # empty output). A post-count of exactly 0 when pre_count > 0 must NOT
    # trip the breaker — retry once; if still 0, WARN and skip.
    if [ "${post_count}" -eq 0 ] && [ "${pre_count}" -gt 0 ]; then
        log "WARN" "[${label}] Post-sync count is 0 with pre-sync count ${pre_count} — suspicious (possible joplin ls failure); retrying once"
        post_count=$(get_sync_item_count) || post_count="skip"
        if [ -z "${post_count}" ] || [ "${post_count}" = "skip" ] || ! [ "${post_count}" -ge 0 ] 2>/dev/null || [ "${post_count}" -eq 0 ]; then
            log "WARN" "[${label}] Post-sync count still 0/failed after retry — skipping deletion circuit-breaker check (no trip)"
            return 1
        fi
    fi

    local deleted=$((pre_count - post_count))
    if [ "${deleted}" -lt 0 ]; then
        deleted=0  # Items were added, not deleted
    fi

    if [ "${deleted}" -gt "${SYNC_MAX_DELETE_COUNT}" ]; then
        log "ERROR" "[${label}] CIRCUIT BREAKER TRIPPED: sync deleted ${deleted} items (threshold: ${SYNC_MAX_DELETE_COUNT})"
        log "ERROR" "[${label}] Pre-sync count: ${pre_count}, post-sync count: ${post_count}"
        log "ERROR" "[${label}] Writing halt marker to prevent further syncs (see ${SYNC_HALT_MARKER})"
        echo "$(date -u +'%Y-%m-%dT%H:%M:%SZ') [CIRCUIT_BREAKER] ${deleted} items deleted (threshold: ${SYNC_MAX_DELETE_COUNT}). Pre-sync: ${pre_count}, post-sync: ${post_count}. Sync halted. See issue #27." > "${SYNC_HALT_MARKER}"
        return 2
    fi

    log "INFO" "[${label}] Deletion check passed: ${deleted} items deleted (threshold: ${SYNC_MAX_DELETE_COUNT})"
    return 0
}

# -----------------------------------------------------------------------------
# Validate required environment variables (from core entrypoint)
# -----------------------------------------------------------------------------
log "INFO" "============================================="
log "INFO" "joplin combined container starting"
log "INFO" "============================================="

REQUIRED_VARS=("JOPLIN_SERVER_URL" "JOPLIN_USERNAME" "JOPLIN_PASSWORD")
MISSING=()

for VAR in "${REQUIRED_VARS[@]}"; do
    if [ -z "${!VAR:-}" ]; then
        MISSING+=("$VAR")
    fi
done

if [ ${#MISSING[@]} -gt 0 ]; then
    log "ERROR" "Missing required environment variables: ${MISSING[*]}"
    log "ERROR" "Please set JOPLIN_SERVER_URL, JOPLIN_USERNAME, and JOPLIN_PASSWORD"
    exit 1
fi

# --- Set defaults ---
JOPLIN_DATA_API_PORT="${JOPLIN_DATA_API_PORT:-41184}"
SYNC_INTERVAL_SECONDS="${SYNC_INTERVAL_SECONDS:-300}"
LOG_LEVEL="${LOG_LEVEL:-info}"
SYNC_MAX_DELETE_COUNT="${SYNC_MAX_DELETE_COUNT:-100}"
# Canonicalize MCP port — the container always binds to 3000.
# env_file may inject a non-3000 MCP_PORT from .env; ignore it.
if [ "${MCP_PORT:-3000}" != "3000" ]; then
    log "WARN" "MCP_PORT is set to '${MCP_PORT}' via env_file — ignoring (container always listens on 3000; use MCP_HOST_PORT for host mapping)"
fi
MCP_PORT=3000

# The Data API binds directly to this port — no offset needed.
# In the old two-container setup a TCP proxy forwarded from the public
# port to an internal port (+1). Now the CLI listens on the same port
# that is exposed.
JOPLIN_INTERNAL_PORT="${JOPLIN_DATA_API_PORT}"

log "INFO" "Configuration:"
log "INFO" "  Joplin Server URL: ${JOPLIN_SERVER_URL}"
log "INFO" "  Data API Port: ${JOPLIN_DATA_API_PORT}"
log "INFO" "  MCP Port: ${MCP_PORT}"
log "INFO" "  Log Level: ${LOG_LEVEL}"
log "INFO" "  Sync Interval: ${SYNC_INTERVAL_SECONDS}s"
log "INFO" "  Log File: ${LOG_FILE}"
log "INFO" "  Sync Log File: ${SYNC_LOG_FILE}"

# -----------------------------------------------------------------------------
# Configure Joplin CLI for server sync
# -----------------------------------------------------------------------------
log "INFO" "Configuring Joplin CLI sync target..."

joplin config sync.target 10
joplin config "sync.10.path" "${JOPLIN_SERVER_URL}"
joplin config "sync.10.username" "${JOPLIN_USERNAME}"
joplin config "sync.10.password" "${JOPLIN_PASSWORD}"

# database.busyTimeout is NOT supported by Joplin CLI 3.7.1 (`joplin config
# database.busyTimeout` → "Unknown key"). The container relies on flock
# serialization (sync-vs-sync) plus detection + halt-marker circuit-breaking
# for the Data API contention race (issue #27).
log "WARN" "database.busyTimeout not supported by Joplin CLI 3.7.1 — relying on flock serialization + detection circuit-breaker (see issue #27)"

# Configure E2EE master password from environment (optional)
if [ -n "${JOPLIN_MASTER_PASSWORD:-}" ]; then
    joplin config encryption.masterPassword "${JOPLIN_MASTER_PASSWORD}"
    log "INFO" "Master password configured from environment"
fi

log "INFO" "Joplin CLI sync target configured (server reachability will be checked after API token is obtained)"

# -----------------------------------------------------------------------------
# Export env vars for Joplin CLI (JOPLIN_API_TOKEN exported later after
# Data API starts — the server generates the token on first boot).
# -----------------------------------------------------------------------------
export JOPLIN_SERVER_URL
export JOPLIN_USERNAME
export JOPLIN_PASSWORD
export JOPLIN_DATA_API_PORT
export LOG_LEVEL

# -----------------------------------------------------------------------------
# Start Joplin Data API with retry loop (loopback-only)
# -----------------------------------------------------------------------------
# The Data API binds directly to 127.0.0.1:${JOPLIN_INTERNAL_PORT} which
# equals ${JOPLIN_DATA_API_PORT}. No proxy is needed.

log "INFO" "Configuring Joplin Data API to listen on 127.0.0.1:${JOPLIN_INTERNAL_PORT}..."
joplin config api.port "${JOPLIN_INTERNAL_PORT}"

log "INFO" "Starting Joplin Data API (127.0.0.1:${JOPLIN_INTERNAL_PORT})..."
nohup joplin server start \
    > "${LOG_DIR}/joplin-server-stdout.log" 2> "${LOG_DIR}/joplin-server-stderr.log" &
JOPLIN_SERVER_PID=$!

log "INFO" "Joplin Data API process started (PID: ${JOPLIN_SERVER_PID})"

# --- Retry loop: wait for Data API to become healthy ---
MAX_RETRIES=30
RETRY_DELAY=2
HEALTH_CHECK_URL="http://127.0.0.1:${JOPLIN_INTERNAL_PORT}/ping"

log "INFO" "Waiting for Data API to become healthy (max ${MAX_RETRIES} attempts, ${RETRY_DELAY}s apart)..."

DATA_API_HEALTHY=false
for i in $(seq 1 ${MAX_RETRIES}); do
    if curl -s -f "${HEALTH_CHECK_URL}" > /dev/null 2>&1; then
        log "INFO" "Data API is healthy (attempt ${i}/${MAX_RETRIES})"
        DATA_API_HEALTHY=true
        break
    fi

    if [ "${i}" -eq "${MAX_RETRIES}" ]; then
        log "ERROR" "Data API failed to become healthy after ${MAX_RETRIES} attempts"
        log "ERROR" "Last 50 lines of Data API stderr log:"
        tail -n 50 "${LOG_DIR}/joplin-server-stderr.log" >&2
        log "ERROR" "Last 50 lines of Data API stdout log:"
        tail -n 50 "${LOG_DIR}/joplin-server-stdout.log" >&2
        log "ERROR" "Last 50 lines of core log:"
        tail -n 50 "${LOG_FILE}" >&2
        exit 1
    fi

    log "WARN" "Data API not ready yet (attempt ${i}/${MAX_RETRIES}), retrying in ${RETRY_DELAY}s..."
    sleep "${RETRY_DELAY}"
done

if [ "${DATA_API_HEALTHY}" != true ]; then
    log "ERROR" "Data API never became healthy — cannot start MCP server"
    exit 1
fi

log "INFO" "Joplin Data API is running and healthy on 127.0.0.1:${JOPLIN_INTERNAL_PORT}"

# -----------------------------------------------------------------------------
# Extract API token from Joplin config
# The Data API generates the token on first boot and writes it to
# settings.json, so we must extract it AFTER the server is healthy.
# If JOPLIN_API_TOKEN is already set (e.g. via .env), honour it directly.
# -----------------------------------------------------------------------------
log "INFO" "Reading Joplin API token..."

if [ -z "${JOPLIN_API_TOKEN:-}" ]; then
    # The Data API may still be writing settings.json — retry a few times.
    TOKEN_MAX_RETRIES=10
    TOKEN_RETRY_DELAY=2
    for t in $(seq 1 ${TOKEN_MAX_RETRIES}); do
        _RAW_TOKEN=$(joplin config api.token 2>/dev/null || true)
        # `joplin config` outputs "api.token = <value>" — strip the prefix.
        JOPLIN_API_TOKEN="${_RAW_TOKEN#api.token = }"
        if [ -n "${JOPLIN_API_TOKEN:-}" ]; then
            break
        fi
        # Fallback: read directly from settings.json
        if [ -f /home/joplin/.config/joplin/settings.json ]; then
            JOPLIN_API_TOKEN=$(grep -o '"api\.token"[[:space:]]*:[[:space:]]*"[^"]*"' /home/joplin/.config/joplin/settings.json | grep -o '[^"]*"$' | tr -d '"' || true)
            if [ -n "${JOPLIN_API_TOKEN:-}" ]; then
                break
            fi
        fi
        if [ "${t}" -eq "${TOKEN_MAX_RETRIES}" ]; then
            log "ERROR" "Could not read Joplin API token after ${TOKEN_MAX_RETRIES} attempts"
            log "ERROR" "Ensure Joplin CLI is authenticated with the server"
            exit 1
        fi
        log "WARN" "API token not ready yet (attempt ${t}/${TOKEN_MAX_RETRIES}), retrying in ${TOKEN_RETRY_DELAY}s..."
        sleep "${TOKEN_RETRY_DELAY}"
    done
    log "INFO" "Joplin API token extracted from Joplin CLI config"
else
    log "INFO" "Using pre-set Joplin API token from environment"
fi

export JOPLIN_API_TOKEN

# -----------------------------------------------------------------------------
# Probe Joplin Server connectivity
# -----------------------------------------------------------------------------
log "INFO" "Probing Joplin Server connectivity..."
if curl -sf --connect-timeout 5 --max-time 10 "${JOPLIN_SERVER_URL}/api/ping?token=${JOPLIN_API_TOKEN}" -o /dev/null 2>/dev/null; then
    log "INFO" "Joplin Server is reachable at ${JOPLIN_SERVER_URL}"
else
    log "WARN" "Joplin Server not reachable at ${JOPLIN_SERVER_URL} — sync may fail"
    log "WARN" "This is expected if the server is temporarily unavailable or the token is incorrect"
fi

# -----------------------------------------------------------------------------
# Periodic sync loop (same as core entrypoint)
# -----------------------------------------------------------------------------
log "INFO" "Starting periodic sync loop (interval: ${SYNC_INTERVAL_SECONDS}s)..."

# Halt gate: refuse to sync if a halt marker was previously written
# (tag-aware refusal — routes the operator to the issue named by the marker)
if [ -f "${SYNC_HALT_MARKER}" ]; then
    log_halt_marker_refusal
else

log_sync "START" "Performing initial sync..."
LOG_TAIL_START=$(( $(wc -l < "${JOPLIN_LOG_FILE}" 2>/dev/null || echo 0) + 1 ))
PRE_SYNC_COUNT=$(get_sync_item_count) || PRE_SYNC_COUNT="skip"
SYNC_EXIT=0
flock -w 120 "${SYNC_LOCK_FILE}" -c 'joplin sync' > "${LOG_DIR}/sync-stdout.log" 2> "${LOG_DIR}/sync-stderr.log" || SYNC_EXIT=$?

START_PERIODIC_LOOP=1
if [ "${SYNC_EXIT}" -ne 0 ]; then
    log_sync "FAIL" "Initial sync failed (exit code: ${SYNC_EXIT})"
    log "ERROR" "Sync stderr output:"
    cat "${LOG_DIR}/sync-stderr.log" >&2
    log "ERROR" "Last 20 lines of Joplin log (log.txt):"
    tail -n 20 "${JOPLIN_LOG_FILE}" >&2 || log "WARN" "log.txt not found or empty"
    # Destructive-signature check ALSO in the nonzero-exit branch (a lock
    # error exits nonzero and lands here, not in the elif):
    DANGER_RC=0
    check_sync_danger "Initial" "${LOG_TAIL_START}" || DANGER_RC=$?
    if [ "${DANGER_RC}" -eq 2 ]; then
        log_sync "ABORT" "Destructive signature detected in failed sync — halting"
        echo "$(date -u +'%Y-%m-%dT%H:%M:%SZ') [SYNC_ABORT] Destructive sync signature detected — sync halted. See issue #27." > "${SYNC_HALT_MARKER}"
        START_PERIODIC_LOOP=0
    fi
    # Issue #29 (every sync is followed by a decrypt): even a FAILED initial
    # sync may have pulled partial items that would otherwise stay encrypted,
    # so the decrypt pass runs here too. The helper is the non-halting
    # loop-side variant (failures are logged only); boot fail-closed decrypt
    # semantics stay with the M2-T1 block in the success branch below.
    # (Its log prefix says "Periodic" — historical naming of the shared routine.)
    run_periodic_e2ee_decrypt || true
else
    ERR_RC=0
    check_sync_errors "Initial" "${LOG_TAIL_START}" || ERR_RC=$?
    if [ "${ERR_RC}" -ne 0 ]; then
        log_sync "FAIL" "Initial sync reported errors despite exit code 0"
        DANGER_RC=0
        check_sync_danger "Initial" "${LOG_TAIL_START}" || DANGER_RC=$?
        if [ "${DANGER_RC}" -eq 2 ]; then
            log_sync "ABORT" "Destructive signature detected — halting"
            echo "$(date -u +'%Y-%m-%dT%H:%M:%SZ') [SYNC_ABORT] Destructive sync signature detected — sync halted. See issue #27." > "${SYNC_HALT_MARKER}"
            START_PERIODIC_LOOP=0
        fi
        # Issue #29 (every sync is followed by a decrypt): the sync exited 0
        # but logged error patterns — items may still have arrived, so the
        # decrypt pass runs here too instead of only on the clean branch.
        run_periodic_e2ee_decrypt || true
    else
        log_sync "PASS" "Initial sync completed successfully"

        # ----- M2-T1: post-sync E2EE decrypt + verification gate (A) -----
        # Placement: inside the initial-sync SUCCESS branch — after
        # `check_sync_errors "Initial"` returns success, next to the
        # `log_sync "PASS"` line (~:474). `START_PERIODIC_LOOP=1` at :445 has
        # already executed; this block must only ever override it to 0
        # (fail-closed) on decrypt/verify failure, plus write the halt marker.
        # It must NOT set it to 1.
        # Risk #1 guard (issue #29): with no master password configured there
        # is nothing to decrypt, so this whole block is a NO-OP — without the
        # guard, `joplin e2ee decrypt` would burn the full retry budget
        # (~20 s) on a deployment that never enabled E2EE.
        if [ -n "${JOPLIN_MASTER_PASSWORD:-}" ]; then
            # After the initial sync, master keys are synced but the
            # DecryptionWorker has not been triggered. `joplin config
            # encryption.masterPassword` does NOT trigger it in the CLI
            # (command-config.ts only sets the setting; the worker is only
            # scheduled from the setting side-effect when hasGui() is true —
            # false for app-cli). We trigger it here, bounded-retry to absorb
            # master-key propagation timing (issue #29), then verify zero
            # remaining encrypted items before starting the periodic sync
            # loop. No `-p` flag is needed: the CLI loads master keys from
            # settings at startup (loadMasterKeysFromSettings), and
            # findMasterKeyPassword checks encryption.masterPassword first;
            # in 3.7.1 the `-p` option is only consumed by `e2ee enable`.
            #
            # D3 preflight (plans/backlog.md §3 D3 — "no silent
            # fails"): if the master password is configured but E2EE is fully
            # disabled on the server, the initial sync pulls NO master keys
            # and every `joplin e2ee decrypt` attempt deterministically fails
            # (CLI 3.7.1 DecryptionWorker.start_ returns its "cannot start
            # because no master key is currently loaded" error exactly when
            # the profile has zero master keys), so retrying cannot succeed.
            # Detect that inconsistent configuration BEFORE the retry loop
            # and halt with a dedicated [E2EE_NO_MASTER_KEY] marker naming
            # the real cause, instead of burning the 4×5 s retry budget and
            # ending in the generic [E2EE_DECRYPT_FAIL].
            #
            # Signal chosen: a read-only SQLite read of the `syncInfoCache`
            # setting (settings table), counting its `masterKeys` array —
            # the same probe mechanism as the verification gate below. This
            # is the authoritative store: CLI 3.7.1 resolves every
            # "which master keys exist?" query through
            # `localSyncInfo().masterKeys` (MasterKey.all()/allIds()/
            # count() in models/MasterKey.ts all return it, and
            # loadMasterKeysFromSettings iterates it), and after a
            # successful sync it mirrors the server's keys. NOT the
            # `master_keys` SQL table: it can be empty even when a key was
            # synced via the sync-info merge (empirically falsified on the
            # compose test stack — the table read 0 while the CLI loaded 1
            # key and decrypt succeeded), so counting it would false-halt
            # healthy deployments. Also chosen over `joplin e2ee status`
            # (exits 0 in BOTH states, and its "Disabled" verdict would
            # false-halt servers that disabled E2EE but still hold master
            # keys able to decrypt legacy items) and over stderr
            # string-matching (free-form log text, only observable after
            # burning an attempt). Count 0 (or a missing setting row —
            # localSyncInfo() defaults to no keys) is EXACTLY the
            # DecryptionWorker "no master key is currently loaded"
            # condition, so decrypt cannot succeed and retrying is wasted.
            # Fail direction: a failed or non-integer probe means we CANNOT
            # confirm the inconsistent state, so we fall through to the
            # bounded retry loop — the pre-existing fail-closed gates
            # ([E2EE_DECRYPT_FAIL] / [E2EE_DECRYPT_INCOMPLETE]) still halt
            # there, so this is never a silent pass; it only avoids
            # false-halting healthy deployments on a transient probe error.
            E2EE_MK_PROBE_SCRIPT='const s = require("/usr/local/lib/node_modules/joplin/node_modules/sqlite3").verbose();
const db = new s.Database(process.env.JOPLIN_DB_PATH, s.OPEN_READONLY, (err) => {
  if (err) { console.error(err.message); process.exit(1); }
  db.run("PRAGMA busy_timeout = 10000", (pe) => {
    if (pe) { console.error(pe.message); process.exit(1); }
    db.get("SELECT value FROM settings WHERE key = ?", ["syncInfoCache"], (e, row) => {
      if (e) { console.error(e.message); process.exit(1); }
      if (!row) { console.log(0); db.close(); return; }
      let syncInfo = null;
      try {
        syncInfo = JSON.parse(row.value);
      } catch (e2) {
        console.error(e2.message);
        process.exit(1);
      }
      const masterKeys = (syncInfo && Array.isArray(syncInfo.masterKeys)) ? syncInfo.masterKeys : [];
      console.log(masterKeys.length);
      db.close();
    });
  });
});'
            MASTER_KEY_COUNT=$(JOPLIN_DB_PATH="${JOPLIN_PROFILE_DIR}/database.sqlite" node -e "${E2EE_MK_PROBE_SCRIPT}" 2>>"${LOG_DIR}/e2ee-decrypt-stderr.log") || MASTER_KEY_COUNT=""
            # The count is validated as a plain non-negative integer before
            # any branch use (`case`, like the verification gate): "0" is
            # the ONLY value that confirms the inconsistent state.
            case "${MASTER_KEY_COUNT}" in
                0)
                    log "ERROR" "E2EE configuration inconsistent: JOPLIN_MASTER_PASSWORD is set but no master key is present after the initial sync (E2EE is disabled or was never enabled on the server) — decrypt cannot succeed; skipping the retry loop and refusing to start periodic sync (issue #29)"
                    echo "$(date -u +'%Y-%m-%dT%H:%M:%SZ') [E2EE_NO_MASTER_KEY] master password configured but no master key is present (E2EE disabled on the server). See issue #29." > "${SYNC_HALT_MARKER}"
                    START_PERIODIC_LOOP=0
                    ;;
                ''|*[!0-9]*)
                    log "WARN" "E2EE master-key preflight probe failed or returned a non-integer — cannot confirm master-key presence; proceeding with the bounded decrypt retry (downstream gates remain fail-closed)"
                    ;;
                *)
                    log "INFO" "E2EE master-key preflight passed: ${MASTER_KEY_COUNT} master key(s) present after initial sync"
                    ;;
            esac

            if [ "${MASTER_KEY_COUNT}" != "0" ]; then
                DECRYPT_MAX_ATTEMPTS=4
                DECRYPT_BACKOFF_S=5
                DECRYPT_EXIT=1
                for dc in $(seq 1 "${DECRYPT_MAX_ATTEMPTS}"); do
                    log "INFO" "Running post-sync E2EE decrypt (attempt ${dc}/${DECRYPT_MAX_ATTEMPTS})…"
                    # F1b hardening: `--force` (joplin 3.7.1 command-e2ee.ts:
                    # "Do not ask for input on failure") re-throws the
                    # masterKeyNotLoaded error instead of prompting on stdin.
                    # Without it, a non-interactive prompt failure would end
                    # the command with exit 0 ("Operation cancelled") — a
                    # false pass the retry loop cannot distinguish from
                    # success; with it the attempt fails fast and retries.
                    if flock -w 120 "${SYNC_LOCK_FILE}" -c 'joplin e2ee decrypt --force' \
                        > "${LOG_DIR}/e2ee-decrypt-stdout.log" 2> "${LOG_DIR}/e2ee-decrypt-stderr.log"; then
                        DECRYPT_EXIT=0
                        break
                    fi
                    # F1a: surface a truncated tail of the failed attempt's
                    # stderr in the WARN (the per-attempt log file holds the
                    # CURRENT attempt — it is truncated by the redirect above).
                    _DECRYPT_STDERR_SUMMARY="$(decrypt_stderr_summary)"
                    log "WARN" "joplin e2ee decrypt attempt ${dc} failed — backing off ${DECRYPT_BACKOFF_S}s (master-key propagation timing per issue #29; last stderr: ${_DECRYPT_STDERR_SUMMARY:-(none)})"
                    sleep "${DECRYPT_BACKOFF_S}"
                done

                if [ "${DECRYPT_EXIT}" -ne 0 ]; then
                    log "ERROR" "E2EE decrypt failed after ${DECRYPT_MAX_ATTEMPTS} attempts — refusing to start periodic sync (issue #29)"
                    echo "$(date -u +'%Y-%m-%dT%H:%M:%SZ') [E2EE_DECRYPT_FAIL] decrypt did not complete after ${DECRYPT_MAX_ATTEMPTS} attempts. See issue #29." > "${SYNC_HALT_MARKER}"
                    START_PERIODIC_LOOP=0
                else
                    # Verify: zero items still encrypted. This is the verification
                    # gate — a partially completed decrypt (skipped items) exits 0
                    # and can only be caught here.
                    #
                    # Spike 3 (resolved — Risk #5 escape hatch IS in effect):
                    # `joplin ls -l` does NOT emit an `[Encrypted]` marker in
                    # joplin 3.7.1 — command-ls.ts prints the raw `title` column
                    # (empty while an item is encrypted) and the literal string
                    # "[Encrypted]" appears nowhere in the v3.7.1 sources
                    # (BaseItem.displayTitle renders "🔑 Encrypted", which `ls`
                    # never calls). A grep-based gate is impossible; count rows
                    # with non-empty encryption_cipher_text instead —
                    # BaseItem.decrypt clears that column to '' on success, so
                    # the count converges to 0 only when decryption completed.
                    # Read-only probe against the profile DB; the sqlite3 module
                    # path is the pinned global npm root already exercised by
                    # tests/container/sqlite-busy-repro.test.ts (LOCK_SCRIPT).
                    # Scope note: this is a METADATA gate (per the milestone's
                    # fallback definition — non-empty encryption_cipher_text).
                    # Resource BLOBS (encryption_blob_encrypted) are out of scope;
                    # they are not served via the MCP surface (issue #29 is about
                    # titles). The JS must stay free of single quotes: it is
                    # assigned via a single-quoted shell string.
                    E2EE_VERIFY_SCRIPT='const s = require("/usr/local/lib/node_modules/joplin/node_modules/sqlite3").verbose();
const db = new s.Database(process.env.JOPLIN_DB_PATH, s.OPEN_READONLY, (err) => {
  if (err) { console.error(err.message); process.exit(1); }
  db.run("PRAGMA busy_timeout = 10000", (pe) => {
    if (pe) { console.error(pe.message); process.exit(1); }
    const sql = "SELECT " +
      "(SELECT count(*) FROM notes WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM folders WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM resources WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM tags WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM note_tags WHERE length(encryption_cipher_text) > 0) + " +
      "(SELECT count(*) FROM revisions WHERE length(encryption_cipher_text) > 0) AS n";
    db.get(sql, (e, row) => {
      if (e) { console.error(e.message); process.exit(1); }
      console.log(row.n);
      db.close();
    });
  });
});'
                    REMAINING_ENC=$(JOPLIN_DB_PATH="${JOPLIN_PROFILE_DIR}/database.sqlite" node -e "${E2EE_VERIFY_SCRIPT}" 2>>"${LOG_DIR}/e2ee-decrypt-stderr.log") || REMAINING_ENC=""
                    # The count is validated as a plain non-negative integer
                    # before any numeric use (`case`, not `[ -gt ]`): a failed
                    # probe or garbage output cannot produce an "integer
                    # expression expected" error and falls through to the
                    # fail-closed arm.
                    case "${REMAINING_ENC}" in
                        0)
                            log "INFO" "E2EE decrypt complete; 0 encrypted items remaining"
                            ;;
                        ''|*[!0-9]*)
                            log "ERROR" "E2EE verification failed: encrypted-item count probe failed or returned a non-integer — refusing to start periodic sync (issue #29)"
                            echo "$(date -u +'%Y-%m-%dT%H:%M:%SZ') [E2EE_DECRYPT_INCOMPLETE] verification probe failed. See issue #29." > "${SYNC_HALT_MARKER}"
                            START_PERIODIC_LOOP=0
                            ;;
                        *)
                            log "ERROR" "E2EE verification failed: ${REMAINING_ENC} item(s) still encrypted after decrypt (issue #29)"
                            echo "$(date -u +'%Y-%m-%dT%H:%M:%SZ') [E2EE_DECRYPT_INCOMPLETE] ${REMAINING_ENC} item(s) still encrypted after decrypt. See issue #29." > "${SYNC_HALT_MARKER}"
                            START_PERIODIC_LOOP=0
                            ;;
                    esac

                    # ----- M2-T3: redundant post-decrypt E2EE state check -----
                    # Defense-in-depth per the plan: this re-check is
                    # REDUNDANT with the verification gate above but covers
                    # items that become (or remain) encrypted between the
                    # gate and the start of the periodic loop (e.g. a
                    # server-side partial decrypt under contention). TRIP (2)
                    # ⇒ the helper already wrote the [E2EE_DECRYPT_INCOMPLETE]
                    # marker; stop the loop here (same convention as the
                    # deletion circuit-breaker call site).
                    E2EE_STATE_RC=0
                    check_e2ee_state "Initial" || E2EE_STATE_RC=$?
                    if [ "${E2EE_STATE_RC}" -eq 2 ]; then
                        START_PERIODIC_LOOP=0
                    fi
                fi
            fi
        fi
        # ----- end M2-T1 block -----
    fi
fi

# Deletion circuit-breaker (after sync + danger checks)
BREAKER_RC=0
check_deletion_circuit_breaker "Initial" "${PRE_SYNC_COUNT}" || BREAKER_RC=$?
if [ "${BREAKER_RC}" -eq 2 ]; then
    START_PERIODIC_LOOP=0
fi

fi  # end of halt gate else block

# Start periodic sync loop in its own process group so cleanup() can kill
# the whole group (subshell + any in-flight joplin sync child) atomically.
#
# `bash -c` children do not inherit shell functions or non-exported variables,
# so we must export everything the loop body references:
#   - variables: SYNC_INTERVAL_SECONDS, LOG_DIR, LOG_FILE, SYNC_LOG_FILE, JOPLIN_LOG_FILE,
#     SYNC_HALT_MARKER, SYNC_LOCK_FILE, SYNC_MAX_DELETE_COUNT, JOPLIN_MASTER_PASSWORD
#     (the loop body's post-sync decrypt step — run_periodic_e2ee_decrypt —
#     gates on it; the entrypoint itself only ever reads it from the
#     environment, so exporting it here covers the plain-shell-var case)
#   - functions: log, log_sync, halt_marker_tag, halt_marker_issue,
#     log_halt_marker_refusal, halt_marker_issue_note, check_sync_errors,
#     check_sync_danger, get_sync_item_count, check_deletion_circuit_breaker,
#     check_e2ee_state (M2-T3; not yet called by the loop body — exported so
#     the future M13 detect-and-halt call works, per M2-T3 Risk 5 / backlog F2),
#     decrypt_stderr_summary + run_periodic_e2ee_decrypt (the loop body's
#     post-sync E2EE decrypt step, issue #29 comment 6072403277)
# Note: JOPLIN_PROFILE_DIR is intentionally not exported — JOPLIN_LOG_FILE is fully resolved at declaration time.
export SYNC_INTERVAL_SECONDS LOG_DIR LOG_FILE SYNC_LOG_FILE JOPLIN_LOG_FILE SYNC_HALT_MARKER SYNC_LOCK_FILE SYNC_MAX_DELETE_COUNT JOPLIN_MASTER_PASSWORD
export -f log log_sync halt_marker_tag halt_marker_issue log_halt_marker_refusal halt_marker_issue_note check_sync_errors check_sync_danger get_sync_item_count check_deletion_circuit_breaker check_e2ee_state decrypt_stderr_summary run_periodic_e2ee_decrypt
# Fail-safe default: when the halt marker is present the else block above never
# assigns START_PERIODIC_LOOP, and `set -u` would abort the entrypoint here —
# before MCP/Data API start.  Default to 0 (do not start the loop).
: "${START_PERIODIC_LOOP:=0}"
if [ "${START_PERIODIC_LOOP}" = "1" ]; then
    setsid bash -c '
        while true; do
            sleep "${SYNC_INTERVAL_SECONDS}"

            # Halt gate: refuse to sync if a halt marker was previously written
            # (tag-aware refusal — routes the operator to the issue named by the marker)
            if [ -f "${SYNC_HALT_MARKER}" ]; then
                log_halt_marker_refusal
                continue
            fi

            log_sync "START" "Starting periodic sync..."
            SYNC_STDOUT="${LOG_DIR}/sync-stdout.log"
            SYNC_STDERR="${LOG_DIR}/sync-stderr.log"

            LOG_TAIL_START=$(( $(wc -l < "${JOPLIN_LOG_FILE}" 2>/dev/null || echo 0) + 1 ))
            PRE_SYNC_COUNT=$(get_sync_item_count) || PRE_SYNC_COUNT="skip"
            SYNC_EXIT=0
            flock -w 120 "${SYNC_LOCK_FILE}" -c '"'"'joplin sync'"'"' > "${SYNC_STDOUT}" 2> "${SYNC_STDERR}" || SYNC_EXIT=$?

            if [ "${SYNC_EXIT}" -ne 0 ]; then
                log_sync "FAIL" "Periodic sync failed (exit code: ${SYNC_EXIT})"
                log "ERROR" "Sync stderr output (exit code ${SYNC_EXIT}):"
                cat "${SYNC_STDERR}" >&2
                log "ERROR" "Last 20 lines of Joplin log (log.txt):"
                tail -n 20 "${JOPLIN_LOG_FILE}" >&2 || log "WARN" "log.txt not found or empty"
                DANGER_RC=0
                check_sync_danger "Periodic" "${LOG_TAIL_START}" || DANGER_RC=$?
                if [ "${DANGER_RC}" -eq 2 ]; then
                    log_sync "ABORT" "Destructive signature detected in periodic sync — halting"
                    echo "$(date -u +'"'"'%Y-%m-%dT%H:%M:%SZ'"'"') [SYNC_ABORT] Destructive sync signature detected — sync halted. See issue #27." > "${SYNC_HALT_MARKER}"
                fi
            else
                ERR_RC=0
                check_sync_errors "Periodic" "${LOG_TAIL_START}" || ERR_RC=$?
                if [ "${ERR_RC}" -ne 0 ]; then
                    log_sync "FAIL" "Periodic sync reported errors despite exit code 0"
                    DANGER_RC=0
                    check_sync_danger "Periodic" "${LOG_TAIL_START}" || DANGER_RC=$?
                    if [ "${DANGER_RC}" -eq 2 ]; then
                        log_sync "ABORT" "Destructive signature detected — halting"
                        echo "$(date -u +'"'"'%Y-%m-%dT%H:%M:%SZ'"'"') [SYNC_ABORT] Destructive sync signature detected — sync halted. See issue #27." > "${SYNC_HALT_MARKER}"
                    fi
                else
                    log_sync "PASS" "Periodic sync completed successfully"
                fi
            fi

            # Post-sync E2EE decrypt on EVERY sync (issue #29): remotely added
            # items arrive through THIS loop, and a sync that exited nonzero
            # or logged error patterns may still have pulled items that would
            # otherwise stay encrypted until the operator intervenes. The
            # call therefore sits OUTSIDE the outcome branches above: it runs
            # on every cycle regardless of SYNC_EXIT / check_sync_errors /
            # danger outcomes. The helper is gated on JOPLIN_MASTER_PASSWORD
            # internally (no cost for non-E2EE deployments) and logs failures
            # without halting — halt semantics in the loop are the M13
            # detect-and-halt scope.
            # NOTE: no apostrophes in comments here — this body is a
            # single-quoted string, so quotes in it are syntax.
            run_periodic_e2ee_decrypt || true

            # Deletion circuit-breaker (after sync + danger checks)
            BREAKER_RC=0
            check_deletion_circuit_breaker "Periodic" "${PRE_SYNC_COUNT}" || BREAKER_RC=$?
        done
    ' &
    SYNC_LOOP_PID=$!
else
    _HALT_NOTE="$(halt_marker_issue_note)"
    log "ERROR" "Periodic sync loop not started — halt marker present (see ${SYNC_HALT_MARKER}${_HALT_NOTE})"
fi

log "INFO" "Periodic sync loop started (PID: ${SYNC_LOOP_PID:-none}, own process group)"

# -----------------------------------------------------------------------------
# Start MCP HTTP server (Node.js, in background)
# -----------------------------------------------------------------------------
# Export env vars that the Node MCP process needs.
# JOPLIN_CORE_URL points at the Data API running in THIS container.
export JOPLIN_CORE_URL="http://127.0.0.1:${JOPLIN_INTERNAL_PORT}"
export JOPLIN_API_TOKEN
export LOG_LEVEL
export MCP_PORT

log "INFO" "Starting MCP HTTP server on port ${MCP_PORT} (JOPLIN_CORE_URL=${JOPLIN_CORE_URL})..."
node /app/dist/mcp/entry.js &
MCP_PID=$!

log "INFO" "MCP server process started (PID: ${MCP_PID})"

# -----------------------------------------------------------------------------
# Keep container alive and handle graceful shutdown
# -----------------------------------------------------------------------------
log "INFO" "============================================="
log "INFO" "joplin combined container is ready"
log "INFO" "  Data API: http://127.0.0.1:${JOPLIN_DATA_API_PORT} (loopback-only)"
log "INFO" "  MCP Server: http://0.0.0.0:${MCP_PORT}"
log "INFO" "  Sync interval: ${SYNC_INTERVAL_SECONDS}s"
log "INFO" "  Log file: ${LOG_FILE}"
log "INFO" "============================================="

cleanup() {
    [ "${CLEANUP_DONE:-0}" -eq 1 ] && return 0
    CLEANUP_DONE=1

    local signal="$1"
    log "INFO" "Received ${signal}, shutting down gracefully..."

    # 1. Kill the periodic sync loop AND any in-flight joplin sync child.
    #    The loop runs in its own process group (setsid), so we kill the
    #    whole group by sending SIGTERM to the negative PGID.
    if [ -n "${SYNC_LOOP_PID:-}" ] && kill -0 "${SYNC_LOOP_PID}" 2>/dev/null; then
        log "INFO" "Stopping sync loop (PID: ${SYNC_LOOP_PID}) and children..."
        kill -TERM -- -"${SYNC_LOOP_PID}" 2>/dev/null || true
        # Drain: wait up to 10 seconds for the group to exit
        waited=0
        while [ "${waited}" -lt 10 ] && kill -0 "${SYNC_LOOP_PID}" 2>/dev/null; do
            sleep 1
            waited=$((waited + 1))
        done
        if kill -0 "${SYNC_LOOP_PID}" 2>/dev/null; then
            log "WARN" "Sync loop did not exit within 10 s, sending SIGKILL to group"
            kill -KILL -- -"${SYNC_LOOP_PID}" 2>/dev/null || true
            sleep 1
        else
            log "INFO" "Sync loop and children exited cleanly"
        fi
        # Reap the setsid leader so the process group is fully gone before
        # we perform the final sync.
        wait "${SYNC_LOOP_PID}" 2>/dev/null || true
    fi

    # 2. Send SIGTERM to the MCP child process and wait briefly for graceful close.
    #    Node's own SIGTERM handler (see src/mcp/entry.ts) will close the HTTP
    #    server and exit within ~5 s.
    if [ -n "${MCP_PID:-}" ] && kill -0 "${MCP_PID}" 2>/dev/null; then
        log "INFO" "Sending SIGTERM to MCP server (PID: ${MCP_PID})..."
        kill -TERM "${MCP_PID}" 2>/dev/null || true
        waited=0
        while [ "${waited}" -lt 8 ] && kill -0 "${MCP_PID}" 2>/dev/null; do
            sleep 1
            waited=$((waited + 1))
        done
        if kill -0 "${MCP_PID}" 2>/dev/null; then
            log "WARN" "MCP server did not exit within 8 s, sending SIGKILL"
            kill -9 "${MCP_PID}" 2>/dev/null || true
        else
            log "INFO" "MCP server exited gracefully"
        fi
    fi

    # 3. Stop the Joplin Data API if it is still running.
    local data_api_alive=false
    if [ -n "${JOPLIN_SERVER_PID:-}" ] && kill -0 "${JOPLIN_SERVER_PID}" 2>/dev/null; then
        data_api_alive=true
        log "INFO" "Stopping Joplin Data API (PID: ${JOPLIN_SERVER_PID})..."
        kill "${JOPLIN_SERVER_PID}" 2>/dev/null || true
        # Give it a moment to close SQLite cleanly, then escalate to SIGKILL.
        #
        # Zombie race: after SIGTERM the process may die and become a zombie
        # before the drain loop reaps it.  `kill -0` succeeds on zombies, so
        # the loop may report "did not exit within 3 s" spuriously — this is
        # acceptable / best-effort; the single `wait` after escalation reaps
        # either way (zombie or killed).
        waited=0
        while [ "${waited}" -lt 3 ] && kill -0 "${JOPLIN_SERVER_PID}" 2>/dev/null; do
            sleep 1
            waited=$((waited + 1))
        done
        if kill -0 "${JOPLIN_SERVER_PID}" 2>/dev/null; then
            log "WARN" "Joplin Data API did not exit within 3 s, sending SIGKILL"
            kill -9 "${JOPLIN_SERVER_PID}" 2>/dev/null || true
        fi
        # Reap zombie or killed process (non-blocking in both cases).
        wait "${JOPLIN_SERVER_PID}" 2>/dev/null || true
        log "INFO" "Joplin Data API stopped"
    fi

    # 4. Final sync before exit (matches entrypoint-core.sh shutdown semantics).
    #    Skip if the Data API already died — a final sync over loopback would fail.
    #    Skip if the halt marker exists — a previous destructive sync was detected.
    if [ "${data_api_alive}" = true ] && ! [ -f "${SYNC_HALT_MARKER}" ]; then
        log_sync "START" "Performing final sync before shutdown..."
        LOG_TAIL_START=$(( $(wc -l < "${JOPLIN_LOG_FILE}" 2>/dev/null || echo 0) + 1 ))
        PRE_SYNC_COUNT=$(get_sync_item_count) || PRE_SYNC_COUNT="skip"
        SYNC_EXIT=0
        flock -w 120 "${SYNC_LOCK_FILE}" -c 'joplin sync' > "${LOG_DIR}/sync-stdout.log" 2> "${LOG_DIR}/sync-stderr.log" || SYNC_EXIT=$?
        if [ "${SYNC_EXIT}" -eq 0 ]; then
            log_sync "PASS" "Final sync completed successfully"
            # Run danger check and deletion breaker even on final sync
            DANGER_RC=0
            check_sync_danger "Final" "${LOG_TAIL_START}" || DANGER_RC=$?
            if [ "${DANGER_RC}" -eq 2 ]; then
                log_sync "ABORT" "Destructive signature detected in final sync"
                echo "$(date -u +'%Y-%m-%dT%H:%M:%SZ') [SYNC_ABORT] Destructive sync signature detected — sync halted. See issue #27." > "${SYNC_HALT_MARKER}"
            fi
            BREAKER_RC=0
            check_deletion_circuit_breaker "Final" "${PRE_SYNC_COUNT}" || BREAKER_RC=$?
            if [ "${BREAKER_RC}" -eq 2 ]; then
                log "WARN" "Circuit breaker tripped during shutdown final sync — halt marker written (see ${SYNC_HALT_MARKER})"
            fi
        else
            log_sync "FAIL" "Final sync failed (exit code: ${SYNC_EXIT})"
        fi
        # Issue #29 (every sync is followed by a decrypt): the shutdown final
        # sync runs the decrypt pass too, regardless of its exit code or any
        # logged error patterns. The helper is gated on JOPLIN_MASTER_PASSWORD
        # internally and never halts; its bounded retry (4x5s) completes
        # before the container exits.
        # (Its log prefix says "Periodic" — historical naming of the shared routine.)
        run_periodic_e2ee_decrypt || true
    elif [ -f "${SYNC_HALT_MARKER}" ]; then
        _HALT_NOTE="$(halt_marker_issue_note)"
        log "WARN" "Skipping final sync — halt marker exists (see ${SYNC_HALT_MARKER}${_HALT_NOTE})"
    else
        log "WARN" "Skipping final sync — Data API is not running"
    fi

    log "INFO" "Shutdown complete"
}

# --- Liveness monitor -------------------------------------------------------
# Wait for EITHER child to exit.  If one dies, we log clearly, run cleanup
# for the survivor(s), and exit non-zero so the Docker restart policy kicks in.
trap 'cleanup SIGTERM' SIGTERM
trap 'cleanup SIGINT' SIGINT

EXIT_CODE=0
while true; do
    # wait -n -p (bash ≥5.1) returns when any one of the listed PIDs finishes
    # and stores the actual exited PID in WAIT_PID.
    # The entrypoint shebang is #!/bin/bash and the image ships bash 5.2.
    WAIT_PID=""
    WAIT_STATUS=""
    wait -n -p WAIT_PID "${MCP_PID}" "${JOPLIN_SERVER_PID}" 2>/dev/null || WAIT_STATUS=$?

    if [ "${WAIT_PID}" = "${MCP_PID}" ]; then
        log "ERROR" "MCP server (PID: ${MCP_PID}) exited unexpectedly (wait status: ${WAIT_STATUS:-?})"
        EXIT_CODE=1
        # Gracefully stop the surviving Data API
        if [ -n "${JOPLIN_SERVER_PID:-}" ] && kill -0 "${JOPLIN_SERVER_PID}" 2>/dev/null; then
            log "INFO" "Sending SIGTERM to surviving Data API (PID: ${JOPLIN_SERVER_PID})..."
            kill -TERM "${JOPLIN_SERVER_PID}" 2>/dev/null || true
            waited=0
            while [ "${waited}" -lt 5 ] && kill -0 "${JOPLIN_SERVER_PID}" 2>/dev/null; do
                sleep 1
                waited=$((waited + 1))
            done
            if kill -0 "${JOPLIN_SERVER_PID}" 2>/dev/null; then
                kill -9 "${JOPLIN_SERVER_PID}" 2>/dev/null || true
            fi
        fi
    elif [ "${WAIT_PID}" = "${JOPLIN_SERVER_PID}" ]; then
        log "ERROR" "Data API (PID: ${JOPLIN_SERVER_PID}) exited unexpectedly (wait status: ${WAIT_STATUS:-?})"
        EXIT_CODE=1
        # Gracefully stop the surviving MCP server
        if [ -n "${MCP_PID:-}" ] && kill -0 "${MCP_PID}" 2>/dev/null; then
            log "INFO" "Sending SIGTERM to surviving MCP server (PID: ${MCP_PID})..."
            kill -TERM "${MCP_PID}" 2>/dev/null || true
            waited=0
            while [ "${waited}" -lt 5 ] && kill -0 "${MCP_PID}" 2>/dev/null; do
                sleep 1
                waited=$((waited + 1))
            done
            if kill -0 "${MCP_PID}" 2>/dev/null; then
                kill -9 "${MCP_PID}" 2>/dev/null || true
            fi
        fi
    fi

    # Run cleanup for the sync loop, final sync, etc.
    cleanup "CHILD_EXIT"
    exit "${EXIT_CODE}"
done
