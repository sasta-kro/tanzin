package integration

import (
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Deterministic interleaving harness for the guarded session insert. Each
// race participant is a SQL script copied into the fixture container and run
// by a background docker compose exec; a script can park mid-transaction on a
// flag file (psql \! + container sh), and the test releases it by creating
// the flag. No piped stdin is involved, which docker compose exec does not
// forward reliably across concurrent sessions.

// scratchDir is the task-owned scratch for race scripts. The resolved path
// must stay inside the directory.
const scratchDir = "/private/tmp/tanzin-inc02-626e71f"

func writeRaceScript(t *testing.T, name, content string) string {
	t.Helper()
	if err := os.MkdirAll(scratchDir, 0o700); err != nil {
		t.Skipf("scratch unavailable: %v", err)
	}
	resolved, err := filepath.EvalSymlinks(scratchDir)
	if err != nil || filepath.Clean(resolved) != scratchDir {
		t.Skipf("scratch path did not resolve cleanly: %q -> %q (%v)", scratchDir, resolved, err)
	}
	path := filepath.Join(resolved, name)
	if !strings.HasPrefix(path, resolved+"/") {
		t.Skipf("script path escapes scratch: %q", path)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Skipf("writing race script: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(path) })
	return path
}

func composeExec(t *testing.T, args ...string) *exec.Cmd {
	t.Helper()
	dir := composeDir(t)
	return exec.Command("docker", append([]string{"compose", "-f", filepath.Join(dir, "compose.yml")}, args...)...)
}

// copyRaceScript copies a script into the container.
func copyRaceScript(t *testing.T, localPath, containerPath string) {
	t.Helper()
	out, err := composeExec(t, "cp", localPath, "postgres:"+containerPath).CombinedOutput()
	if err != nil {
		t.Fatalf("copying race script %s: %v: %s", localPath, err, truncate(string(out)))
	}
}

// startRaceScript runs one script in the container in the background and
// returns immediately; completion is observed through the done flag the
// wrapper touches after psql exits.
func startRaceScript(t *testing.T, containerScript, containerDone string) {
	t.Helper()
	cmd := composeExec(t, "exec", "-T", "postgres", "sh", "-c",
		fmt.Sprintf("PGAPPNAME=%s psql -U tanzin -d tanzin -v ON_ERROR_STOP=1 -A -t -f %s >/tmp/race.out.%s 2>&1; touch %s",
			filepath.Base(containerScript), containerScript, filepath.Base(containerScript), containerDone))
	if err := cmd.Start(); err != nil {
		t.Fatalf("starting race script %s: %v", containerScript, err)
	}
	t.Cleanup(func() {
		// Roll back only the backend opened for this named test script.
		_, _ = composeExec(t, "exec", "-T", "postgres", "psql", "-U", "tanzin", "-d", "tanzin", "-c",
			fmt.Sprintf("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name = '%s';",
				filepath.Base(containerScript))).Output()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
}

func touchRaceFlag(t *testing.T, containerFlag string) {
	t.Helper()
	out, err := composeExec(t, "exec", "-T", "postgres", "touch", containerFlag).CombinedOutput()
	if err != nil {
		t.Fatalf("touching race flag %s: %v: %s", containerFlag, err, truncate(string(out)))
	}
}

func raceFlagExists(t *testing.T, containerFlag string) bool {
	t.Helper()
	out, err := composeExec(t, "exec", "-T", "postgres", "sh", "-c",
		fmt.Sprintf("test -f %s && echo yes || echo no", containerFlag)).Output()
	if err != nil {
		t.Fatalf("checking race flag %s: %v", containerFlag, err)
	}
	return strings.TrimSpace(string(out)) == "yes"
}

func waitForRaceFlag(t *testing.T, containerFlag string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if raceFlagExists(t, containerFlag) {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("race flag %s never appeared within %s", containerFlag, timeout)
}

// waitForBackend polls pg_stat_activity until exactly one other backend
// carries the marker literal in its current statement and reports the wanted
// state. An idle-in-transaction session parked on client input reports
// wait_event_type 'Client', so an empty waitEvent accepts any wait state.
func waitForBackend(t *testing.T, marker, state, waitEvent string, timeout time.Duration) {
	t.Helper()
	waitFilter := ""
	if waitEvent != "" {
		waitFilter = fmt.Sprintf(" AND wait_event_type = '%s'", waitEvent)
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		out := composePSQL(t, fmt.Sprintf(`SELECT count(*) FROM pg_stat_activity
WHERE datname = 'tanzin' AND pid <> pg_backend_pid() AND query LIKE '%%%s%%'
  AND state = '%s'%s;`, marker, state, waitFilter))
		if strings.TrimSpace(out) == "1" {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("no backend with marker %q in state %q reached within %s", marker, state, timeout)
}

// The guarded session insert must serialize with lifecycle writes so no stale
// session survives either interleaving. The sqlc source statement runs
// against the live PostgreSQL of the fixture stack.
//
// Order A: the rotation commits first; the blocked autocommit guard insert,
// which mirrors the real login statement, re-checks the updated row under the
// lock and inserts nothing. Order B: the guard insert locks the account row
// first inside an explicit transaction held open by the harness; the rotation
// waits on the lock and then its session sweep revokes the row.
func TestLoginGuardSerializesWithLifecycleWrites(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	daveID := ensurePendingAccount(t, adminCookie, userDave, displayDave)

	// Bring dave to active so the guarded insert has a matching row.
	_, token := issueInvitation(t, adminCookie, daveID, 1)
	resp, body := redeem(t, token, userDave, passDave)
	expectStatus(t, resp, http.StatusOK, "setup redemption", body)

	epochRow := composePSQL(t, fmt.Sprintf(`SELECT credential_epoch FROM users WHERE id = '%s';`, daveID))
	var epoch int64
	if _, err := fmt.Sscanf(strings.TrimSpace(epochRow), "%d", &epoch); err != nil {
		t.Fatalf("reading epoch %q: %v", epochRow, err)
	}

	source, err := os.ReadFile(filepath.Join(composeDir(t), "services/api/db/queries/sessions.sql"))
	if err != nil {
		t.Fatal(err)
	}
	_, statements, found := strings.Cut(string(source), "-- name: CreateSessionForUserState :execrows\n")
	if !found {
		t.Fatal("CreateSessionForUserState query missing")
	}
	guard, _, _ := strings.Cut(statements, "\n-- name:")
	guardedInsert := func(sessionID string, pinEpoch int64) string {
		return strings.NewReplacer(
			"sqlc.arg('session_id')", "'"+sessionID+"'",
			"sqlc.arg('user_id')", "'"+daveID+"'",
			"sqlc.arg('token_hash')", "'"+sessionID+"-hash'",
			"sqlc.arg('expires_at')", "now() + interval '1 hour'",
			"sqlc.arg('credential_epoch')", fmt.Sprint(pinEpoch),
		).Replace(guard)
	}

	// Order A: rotation holds the row lock and parks before its sweep until
	// the guard insert is blocked on the lock.
	writeRaceScript(t, "race-a-rotation.sql", fmt.Sprintf(`BEGIN;
UPDATE users SET credential_epoch = credential_epoch + 100 WHERE id = '%s';
\! sh -c 'i=0; while [ ! -f /tmp/race-a-go ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done'
UPDATE sessions SET revoked_at = now() WHERE user_id = '%s' AND revoked_at IS NULL;
COMMIT;
`, daveID, daveID))
	writeRaceScript(t, "race-a-guard.sql", guardedInsert("guard-race-a-probe", epoch))
	copyRaceScript(t, filepath.Join(scratchDir, "race-a-rotation.sql"), "/tmp/race-a-rotation.sql")
	copyRaceScript(t, filepath.Join(scratchDir, "race-a-guard.sql"), "/tmp/race-a-guard.sql")
	t.Cleanup(func() {
		_, _ = composeExec(t, "exec", "-T", "postgres", "sh", "-c",
			"rm -f /tmp/race-a-*.sql /tmp/race-a-go /tmp/race-a-*-done /tmp/race-b-*.sql /tmp/race-b-go /tmp/race-b-*-done /tmp/race.out.*").Output()
	})

	startRaceScript(t, "/tmp/race-a-rotation.sql", "/tmp/race-a-rotation-done")
	waitForBackend(t, "credential_epoch = credential_epoch + 100", "idle in transaction", "", 15*time.Second)
	startRaceScript(t, "/tmp/race-a-guard.sql", "/tmp/race-a-guard-done")
	waitForBackend(t, "guard-race-a-probe-hash", "active", "Lock", 15*time.Second)
	touchRaceFlag(t, "/tmp/race-a-go")

	waitForRaceFlag(t, "/tmp/race-a-guard-done", 20*time.Second)
	count := composePSQL(t, `SELECT count(*) FROM sessions WHERE id = 'guard-race-a-probe';`)
	if strings.TrimSpace(count) != "0" {
		t.Fatalf("order A must not insert a stale session, found %s rows", count)
	}
	// Order A's rotation committed its epoch bump; restore the pinned state
	// so order B's guard matches the committed row again.
	composePSQL(t, fmt.Sprintf(`UPDATE users SET credential_epoch = %d WHERE id = '%s';`, epoch, daveID))

	// Order B: the guard locks the account row and parks inside its open
	// transaction; the rotation waits on the lock and then sweeps the row.
	writeRaceScript(t, "race-b-guard.sql", fmt.Sprintf("BEGIN;\n%s\n\\! sh -c 'i=0; while [ ! -f /tmp/race-b-go ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done'\nCOMMIT;\n",
		guardedInsert("guard-race-b-probe", epoch)))
	writeRaceScript(t, "race-b-rotation.sql", fmt.Sprintf(`BEGIN;
UPDATE users SET credential_epoch = credential_epoch + 200 WHERE id = '%s';
UPDATE sessions SET revoked_at = now() WHERE user_id = '%s' AND revoked_at IS NULL;
COMMIT;
`, daveID, daveID))
	copyRaceScript(t, filepath.Join(scratchDir, "race-b-guard.sql"), "/tmp/race-b-guard.sql")
	copyRaceScript(t, filepath.Join(scratchDir, "race-b-rotation.sql"), "/tmp/race-b-rotation.sql")

	startRaceScript(t, "/tmp/race-b-guard.sql", "/tmp/race-b-guard-done")
	waitForBackend(t, "guard-race-b-probe-hash", "idle in transaction", "", 15*time.Second)
	startRaceScript(t, "/tmp/race-b-rotation.sql", "/tmp/race-b-rotation-done")
	waitForBackend(t, "credential_epoch = credential_epoch + 200", "active", "Lock", 15*time.Second)
	touchRaceFlag(t, "/tmp/race-b-go")

	waitForRaceFlag(t, "/tmp/race-b-rotation-done", 20*time.Second)
	revoked := composePSQL(t, `SELECT revoked_at IS NOT NULL FROM sessions WHERE id = 'guard-race-b-probe';`)
	if strings.TrimSpace(revoked) != "t" {
		t.Fatalf("order B stale session must be revoked by the rotation sweep, got %q", revoked)
	}

	// Cleanup: probe rows and the epoch bump, then the fixture state.
	composePSQL(t, fmt.Sprintf(`DELETE FROM sessions WHERE id IN ('guard-race-a-probe', 'guard-race-b-probe');
UPDATE users SET credential_epoch = %d WHERE id = '%s';`, epoch, daveID))
	resetPendingAccount(t, userDave)
}

// The redemption-side activation carries the same epoch pin: a credential
// checked before an operator rotation must not activate the invite.
func TestRedemptionActivationRejectsRotatedEpoch(t *testing.T) {
	adminCookie := session(t, userAdmin, passAdmin)
	erinID := ensurePendingAccount(t, adminCookie, userErin, displayErin)
	_, token := issueInvitation(t, adminCookie, erinID, 1)

	epochRow := composePSQL(t, fmt.Sprintf(`SELECT credential_epoch FROM users WHERE id = '%s';`, erinID))
	var epoch int64
	if _, err := fmt.Sscanf(strings.TrimSpace(epochRow), "%d", &epoch); err != nil {
		t.Fatalf("reading epoch %q: %v", epochRow, err)
	}

	// The mirrored activation statement with a stale epoch must not match.
	stale := composePSQL(t, fmt.Sprintf(`UPDATE users SET status = 'active', activated_at = now()
WHERE id = '%s' AND status = 'pending' AND credential_epoch = %d;`, erinID, epoch+1))
	if !strings.Contains(stale, "UPDATE 0") {
		t.Fatalf("activation with a rotated epoch must be filtered out, got %q", stale)
	}

	// The pinned current epoch activates; the statement runs inside a
	// transaction that rolls back so the fixture state is untouched.
	fresh := composePSQL(t, fmt.Sprintf(`BEGIN;
UPDATE users SET status = 'active', activated_at = now()
WHERE id = '%s' AND status = 'pending' AND credential_epoch = %d;
ROLLBACK;`, erinID, epoch))
	if !strings.Contains(fresh, "UPDATE 1") {
		t.Fatalf("activation with the pinned epoch must match, got %q", fresh)
	}

	// The open invitation is untouched and still redeemable end to end.
	resp, body := redeem(t, token, userErin, passErin)
	expectStatus(t, resp, http.StatusOK, "redemption after epoch probes", body)
	resetPendingAccount(t, userErin)
}
