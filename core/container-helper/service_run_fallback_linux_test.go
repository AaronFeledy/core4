package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestServiceRunFallsBackToTheProcessGroupWithoutProc(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "proc")
	if err := os.MkdirAll(filepath.Join(root, "self"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "self", "status"), []byte("NStgid:\t74\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "self", "stat"), []byte(statLine(73, "self", 0)), 0o644); err != nil {
		t.Fatal(err)
	}
	ready, marker := filepath.Join(dir, "ready"), filepath.Join(dir, "term")
	groupFile := filepath.Join(dir, "group")
	leaf := serviceScript(t, dir, "leaf.sh", `
trap 'echo TERM > `+marker+`; exit 0' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	manager := serviceScript(t, dir, "manager.sh", `
echo $$ > `+groupFile+`
sh `+leaf+` &
while [ ! -s `+ready+` ]; do sleep 0.01; done
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(
		t,
		[]string{"LANDO_TEST_SERVICE_PROC_ROOT=" + root},
		"--stop-signal", "15", "--stop-timeout", "2", "--", manager,
	)
	execTestWaitFile(t, ready)
	group, err := strconv.Atoi(strings.TrimSpace(serviceRead(t, groupFile)))
	if err != nil || group <= 1 {
		t.Fatalf("invalid fixture process group %d: %v", group, err)
	}
	serviceRunStop(t, fixture, syscall.SIGTERM)
	serviceWaitFile(t, marker, 3*time.Second)
	// The TERM handler exits 0. The shell or another group member may exit
	// on TERM, and the supervisor reports whichever status it reaps last.
	switch code := serviceRunWait(t, fixture, 4*time.Second).ExitCode(); code {
	case 0, 128 + int(syscall.SIGTERM):
	default:
		t.Fatalf("exit=%d stderr=%q", code, fixture.stderr.String())
	}
	if err := syscall.Kill(-group, 0); err != syscall.ESRCH {
		t.Fatalf("process group %d survived helper exit: probe=%v", group, err)
	}
	if got := strings.Count(fixture.stderr.String(), "cannot read /proc"); got != 1 {
		t.Fatalf("stderr=%q", fixture.stderr.String())
	}
}

func TestServiceRunExitsAtTheDeadlineWithAnUnreachableOrphan(t *testing.T) {
	setsid, err := exec.LookPath("setsid")
	if err != nil {
		t.Skip("setsid unavailable")
	}
	dir := t.TempDir()
	root := filepath.Join(dir, "proc")
	if err := os.MkdirAll(filepath.Join(root, "self"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "self", "status"), []byte("NStgid:\t74\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "self", "stat"), []byte(statLine(73, "self", 0)), 0o644); err != nil {
		t.Fatal(err)
	}
	pidFile := filepath.Join(dir, "pid")
	orphan := serviceScript(t, dir, "orphan.sh", `
trap '' TERM
echo $$ > `+pidFile+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(
		t,
		[]string{"LANDO_TEST_SERVICE_PROC_ROOT=" + root},
		"--stop-signal", "15", "--stop-timeout", "2", "--", "/bin/sh", "-c",
		setsid+" "+orphan+" >/dev/null 2>&1 & trap '' TERM; while :; do sleep 0.02; done",
	)
	execTestWaitFile(t, pidFile)
	pid, err := strconv.Atoi(strings.TrimSpace(serviceRead(t, pidFile)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
	at := serviceRunStop(t, fixture, syscall.SIGTERM)
	state := serviceRunWait(t, fixture, 4*time.Second)
	if state.ExitCode() != 137 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	if elapsed := time.Since(at); elapsed > 2800*time.Millisecond {
		t.Fatalf("exit after %s, want the 2s budget", elapsed)
	}
	if got := strings.Count(fixture.stderr.String(), "cannot read /proc"); got != 1 {
		t.Fatalf("stderr=%q", fixture.stderr.String())
	}
}
