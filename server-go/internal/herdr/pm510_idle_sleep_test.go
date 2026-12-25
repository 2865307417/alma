package herdr

// Postmortem 510: idle chats that never went to sleep. agy's session was
// never handed to the sleep call, so the same few chats failed every minute
// and took all the turns; and Claude Code's git file watcher counted as work.

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/herdrtranscript"
	"github.com/yetone/alma/server-go/internal/jsonx"
)

func pidsOf(list []SleepProc) []float64 {
	out := []float64{}
	for _, p := range list {
		out = append(out, p.Pid)
	}
	return out
}

func TestSleepGitWatcherIsNotWork(t *testing.T) {
	ps := strings.Join([]string{
		"  100     50    02:00:05 claude --resume abc",
		`  105    100       10:00 /bin/sh -c exec 3<&0; "$@" & watcher=$!; (read -r _ <&3; kill 0) & wait $watcher sh /usr/bin/git -C /w fsmonitor--daemon run --ipc-threads=8`,
		"  106    105       10:00 /usr/bin/git -C /w fsmonitor--daemon run --ipc-threads=8",
		"  110    100       12:00 /bin/zsh -c pnpm dev",
	}, "\n")
	if got := pidsOf(BackgroundWork(ParseSleepPs(ps), []float64{100}, 30)); !slices.Equal(got, []float64{110}) {
		t.Fatalf("work %v, want the dev server alone", got)
	}
	if got := BackgroundWork(ParseSleepPs(strings.Replace(ps, "pnpm dev", "git fsmonitor--daemon run", 1)), []float64{100}, 30); len(got) != 0 {
		t.Fatalf("the watcher counts as work: %v", got)
	}
}

// Four chats that can't be put asleep take the four turns of one sweep, and
// no more: the next one gets to the chat behind them, and they are tried
// again ten minutes later.
func TestSweepStuckChatsDontTakeEveryTurn(t *testing.T) {
	const start = 1_000_000_000_000.0
	panes, last := []any{}, jsonx.NewObject()
	for i := 1; i <= 5; i++ {
		id := fmt.Sprintf("w1:p%d", i)
		panes = append(panes, obj("pane_id", id, "tab_id", fmt.Sprintf("w1:t%d", i), "workspace_id", "w1", "agent", "agy", "agent_status", "idle",
			"cwd", "/w", "agent_session", obj("agent", "agy", "kind", "id", "value", "s"+id)))
		last.Set(id, start-float64(100-i)*3_600_000)
	}
	c := obj(
		"snaps", []any{obj("workspaces", []any{obj("workspace_id", "w1", "label", "w")}, "panes", panes)},
		"env", obj("prefs", obj("sleep_enabled", true, "sleep_minutes", 30.0), "lastActive", last),
		"old", obj(),
		"steps", []any{
			obj("sweep", true), obj("now", start+60_000), obj("sweep", true),
			obj("now", start+120_000), obj("sweep", true),
			obj("now", start+660_000), obj("sweep", true),
		},
	)
	out := objOf(runSweepSleepCase(t, c, t.TempDir()))
	asked := func(step int) string {
		ids := []string{}
		for _, call := range asList(ccGet(asList(out.Val("steps"))[step], "calls")) {
			if l := asList(call); len(l) == 2 && l[0] == "waits" {
				ids = append(ids, strings.TrimPrefix(jsonx.ToString(l[1]), "w1:"))
			}
		}
		return strings.Join(ids, " ")
	}
	for i, want := range []string{"p1 p2 p3 p4", "p5", "", "p1 p2 p3 p4"} {
		if got := asked(i); got != want {
			t.Errorf("sweep %d tried %q, want %q\nlogs %s", i+1, got, want, jsonx.MarshalString(out.Val("logs")))
		}
	}
}

// The runtime tells the sleep call which conversation an agy holds, and only
// when the process itself named it.
func TestRuntimeSleepsAgyByTheConversationItHolds(t *testing.T) {
	home := t.TempDir()
	r := NewRuntime(RuntimeOptions{
		DataDir: t.TempDir(), Old: &rbOld{fakeBackend: snapsClient(obj("panes", []any{}))}, NoCore: true,
		Hub:    HerdrHubOptions{Present: func(string) bool { return false }, Home: home, Clock: newFakeClock()},
		Now:    func() float64 { return 1_800_000_000_000 },
		After:  (&runtimeTimers{}).after,
		Every:  (&runtimeTimers{}).everyMs,
		Getenv: func(string) string { return "" }, Home: home, Lsof: noLsof, ClaudeProcesses: noClaudes,
		ClaudeDirs: func() []string { return nil }, CodexHomes: func() []string { return nil },
		Finders: func(o SessionNamersOptions) SessionNamersOptions { return o },
	})
	if r.Calls.SessionOf == nil {
		t.Fatal("no SessionOf: an agy chat can never be put asleep")
	}
	if got := r.Calls.SessionOf("w1:p1"); got != "" {
		t.Fatalf("a session out of nowhere: %q", got)
	}
	const held, guessed = "aaaaaaaa-1111-4222-8333-444444444444", "bbbbbbbb-1111-4222-8333-444444444444"
	r.Sources.Agy = herdrtranscript.NewAgySessions(func() {}, herdrtranscript.AgySessionsOpts{
		Look: func() herdrtranscript.AgyLook {
			return herdrtranscript.AgyLook{Conversations: []herdrtranscript.AgyPair{{Key: "w1:p1", Value: held}}, Panes: []string{"w1:p1"}}
		},
		Recent: func() []herdrtranscript.AgyRecent {
			return []herdrtranscript.AgyRecent{{ID: guessed, Workspaces: []string{"/two"}, At: 1_800_000_000_000}}
		},
		Now:   func() float64 { return 1_800_000_000_000 },
		Spawn: func(f func()) { f() },
		After: func(time.Duration, func()) func() { return func() {} },
	})
	r.Sources.Agy.Panes([]herdrtranscript.AgyPane{{ID: "w1:p1", Cwd: "/one"}, {ID: "w1:p2", Cwd: "/two"}})
	if f, ok := r.Sources.Agy.Get("w1:p2"); !ok || f.Sure || f.ID != guessed {
		t.Fatalf("the second pane should have a guess: %+v %v", f, ok)
	}
	if got := r.Calls.SessionOf("w1:p1"); got != held {
		t.Fatalf("held conversation: %q", got)
	}
	if got := r.Calls.SessionOf("w1:p2"); got != "" {
		t.Fatalf("a guess was given as the pane's session: %q", got)
	}
}

// The kernel's list, cut down to one agent's processes, is what ps says.
func TestProcessesUnderIsWhatPsSays(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS asks the kernel")
	}
	script := filepath.Join(t.TempDir(), "tree.sh")
	if err := os.WriteFile(script, []byte("sleep 61 &\n(sleep 62 & sleep 63; :) &\nwait\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sh", script, "an argument with  spaces")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	root := []float64{float64(cmd.Process.Pid)}
	t.Cleanup(func() {
		for _, p := range (&SleepCalls{}).processesUnder(root) {
			if q, err := os.FindProcess(int(p.Pid)); err == nil {
				_ = q.Kill()
			}
		}
		_ = cmd.Wait()
	})
	line := func(p SleepProc) string { return fmt.Sprintf("%v %v %s", p.Pid, p.Ppid, p.Command) }
	var got, want []string
	for range 50 {
		got, want = nil, nil
		native := (&SleepCalls{}).processesUnder(root)
		out, err := exec.Command("ps", "-axo", "pid=,ppid=,etime=,command=").Output()
		if err != nil {
			t.Fatal(err)
		}
		all := ParseSleepPs(string(out))
		under := map[float64]bool{root[0]: true}
		for range 4 {
			for _, p := range all {
				if under[p.Ppid] {
					under[p.Pid] = true
				}
			}
		}
		ages := map[float64]float64{}
		for _, p := range all {
			if under[p.Pid] {
				want = append(want, line(p))
				ages[p.Pid] = p.Age
			}
		}
		for _, p := range native {
			got = append(got, line(p))
			if d := ages[p.Pid] - p.Age; d < -2 || d > 2 {
				t.Fatalf("age of %s: %v, ps %v", line(p), p.Age, ages[p.Pid])
			}
		}
		slices.Sort(got)
		slices.Sort(want)
		if len(want) == 5 && slices.Equal(got, want) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("native\n%s\nps\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
}
