package herdr

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

// restoreRig is a runtime on a herdr whose panes the test holds: tab.create
// adds one, and each wait of sendTask lets the hub read them again.
type restoreRig struct {
	r     *Runtime
	old   *rbOld
	mu    sync.Mutex
	panes []string
	next  int
	at    atomic.Int64 // the runtime's clock, in ms
}

func (g *restoreRig) snap() *jsonx.Object {
	g.mu.Lock()
	defer g.mu.Unlock()
	tabs, panes := []string{}, []string{}
	for _, p := range g.panes {
		panes = append(panes, p)
		o, _ := jsonx.Parse([]byte(p))
		tabs = append(tabs, `{"tab_id":`+jsonx.MarshalString(objOf(o).Val("tab_id"))+`,"workspace_id":"w1"}`)
	}
	o, _ := jsonx.Parse([]byte(`{"workspaces":[{"workspace_id":"w1","label":"alma","cwd":"/code/alma"}],"tabs":[` + strings.Join(tabs, ",") + `],"panes":[` + strings.Join(panes, ",") + `]}`))
	return objOf(o)
}

func newRestoreRig(t *testing.T, archived string, panes ...string) *restoreRig {
	t.Helper()
	dir, home := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "archived-tabs.json"), []byte(archived), 0o644); err != nil {
		t.Fatal(err)
	}
	g := &restoreRig{panes: panes, next: 10}
	g.at.Store(1_800_000_000_000)
	g.old = &rbOld{fakeBackend: &fakeBackend{socket: hereSock, sockets: []string{hereSock}, snap: func(*fakeBackend) (*jsonx.Object, error) { return g.snap(), nil }}}
	g.old.answer = func(method string, params any) (any, error) {
		if method != "tab.create" {
			return obj(), nil
		}
		g.mu.Lock()
		n := jsonx.ToString(float64(g.next))
		g.next++
		g.panes = append(g.panes, `{"pane_id":"w1:p`+n+`","tab_id":"w1:t`+n+`","workspace_id":"w1","agent":null,"agent_status":null}`)
		g.mu.Unlock()
		return obj("tab", obj("tab_id", "w1:t"+n), "root_pane", obj("pane_id", "w1:p"+n)), nil
	}
	clock := newFakeClock()
	timers := &runtimeTimers{}
	g.r = NewRuntime(RuntimeOptions{
		DataDir:         dir,
		Old:             g.old,
		NoCore:          true,
		Hub:             HerdrHubOptions{Present: func(s string) bool { return s == hereSock }, Home: home, Clock: clock},
		Now:             func() float64 { return float64(g.at.Load()) },
		After:           timers.after,
		Every:           timers.everyMs,
		Getenv:          func(string) string { return "" },
		Home:            home,
		Lsof:            noLsof,
		ClaudeProcesses: noClaudes,
		ClaudeDirs:      func() []string { return nil },
		CodexHomes:      func() []string { return nil },
		Finders:         func(o SessionNamersOptions) SessionNamersOptions { return o },
	})
	g.r.Calls.Pause = func(int) {
		clock.Advance(time.Second)
		g.r.Listener.Wait()
	}
	g.r.Calls.Ps = func() string { return "" }
	g.r.Calls.Kill = func(float64, string) { t.Error("killed") }
	g.r.Start()
	t.Cleanup(g.r.Stop)
	clock.Advance(2e9)
	g.r.Listener.Wait()
	return g
}

func archivedEntry(id, reason, session, title, tab string) string {
	return `{"id":"` + id + `","archived_at":1700000000000,"reason":"` + reason + `","workspace_id":"w1","workspace":"alma","folder":"/code/alma","tab":"` + tab + `","title":"` + title + `","agent":"claude","session":"` + session + `","cwd":"/code/alma","args":["--model","opus"],"last_active_at":1700000000000}`
}

// no-auto-archive.service.test.ts: the chats the old sweep archived open
// again, asleep, with no agent started.
func TestRuntimeRestoreAutoArchived(t *testing.T) {
	const open = "cccccccc-0000-4000-8000-000000000001"
	g := newRestoreRig(t, `{"chats":[`+strings.Join([]string{
		archivedEntry("a1", "auto", "aaaaaaaa-0000-4000-8000-000000000001", "iOS 端同步 omp 运行状态", "herdr"),
		// Only numbered by herdr: the new tab takes a new number.
		archivedEntry("a2", "auto", "aaaaaaaa-0000-4000-8000-000000000002", "彻底根修终端无光标问题", "9"),
		// Reopened by hand since: its list entry went with the first snapshot.
		archivedEntry("a3", "auto", open, "already open", ""),
		archivedEntry("m1", "manual", "bbbbbbbb-0000-4000-8000-000000000001", "archived by hand", ""),
	}, ",")+`]}`,
		`{"pane_id":"w1:p1","tab_id":"w1:t1","workspace_id":"w1","agent":"claude","agent_status":"idle","agent_session":{"agent":"claude","kind":"id","value":"`+open+`"}}`)
	r := g.r
	heard := 0
	_, leave := r.Hub.Join(func(m *jsonx.Object) {
		if m.Val("type") == "archived" {
			heard++
		}
	})
	defer leave()
	before := len(g.old.calls())

	if n := r.RestoreAutoArchived(); n != 2 {
		t.Fatal(n)
	}
	calls := g.old.calls()[before:]
	want := []string{
		`tab.create {"workspace_id":"w1","focus":false,"cwd":"/code/alma"}`,
		`tab.rename {"tab_id":"w1:t10","label":"herdr"}`,
		`tab.create {"workspace_id":"w1","focus":false,"cwd":"/code/alma"}`,
	}
	if strings.Join(calls, "\n") != strings.Join(want, "\n") {
		t.Fatalf("calls:\n%s", strings.Join(calls, "\n"))
	}
	// Asleep on their sessions: the clients show them as the chats they were.
	var got []string
	for _, e := range r.Sleep.List() {
		got = append(got, jsonx.MarshalString([]any{e.Val("pane_id"), ccGet(e.Val("agent_session"), "value"), e.Val("terminal_title"), e.Val("asleep"), e.Val("args")}))
	}
	if strings.Join(got, "\n") != `["w1:p10","aaaaaaaa-0000-4000-8000-000000000001","iOS 端同步 omp 运行状态",true,["--model","opus"]]`+"\n"+
		`["w1:p11","aaaaaaaa-0000-4000-8000-000000000002","彻底根修终端无光标问题",true,["--model","opus"]]` {
		t.Fatalf("asleep:\n%s", strings.Join(got, "\n"))
	}
	ov, _ := r.Sleep.Overlay("w1:p10", obj("agent", nil))
	if ov == nil || ov.Val("agent") != "claude" || ov.Val("sleeping") != true || ov.Val("terminal_title_stripped") != "iOS 端同步 omp 运行状态" {
		t.Fatal(ov)
	}
	// What the user archived by hand stays archived; the clients hear the count.
	if l := r.Archive.List(); len(l) != 1 || l[0].Val("id") != "m1" {
		t.Fatal(l)
	}
	if heard == 0 {
		t.Fatal("no archived count sent")
	}
	// Done once: nothing more to open.
	if n := r.RestoreAutoArchived(); n != 0 || len(g.old.calls()) != before+3 {
		t.Fatal(n, g.old.calls()[before:])
	}
}

// herdr's panes first, so no workspace is opened twice; one that fails
// stays archived and isn't tried again this run.
func TestRuntimeRestoreWaits(t *testing.T) {
	g := newRestoreRig(t, `{"chats":[{"id":"a1","archived_at":1,"reason":"auto","workspace_id":"w1","workspace":"alma","agent":"claude","session":"s1","cwd":"/code/alma","args":[]}]}`)
	before := len(g.old.calls())
	if n := g.r.RestoreAutoArchived(); n != 0 || g.r.Archive.Count() != 1 || len(g.old.calls()) != before {
		t.Fatal(n, g.old.calls()[before:])
	}

	g = newRestoreRig(t, `{"chats":[{"id":"a1","archived_at":1,"reason":"auto","workspace_id":"w9","workspace":"gone","agent":"claude","session":"s1","cwd":"/code/gone","args":[]}]}`,
		`{"pane_id":"w1:p1","tab_id":"w1:t1","workspace_id":"w1","agent":null}`)
	g.old.answer = func(method string, _ any) (any, error) {
		return nil, &RPCError{Code: "spawn_failed", Message: `cannot start "/bin/zsh": No such file or directory`}
	}
	before = len(g.old.calls())
	if n := g.r.RestoreAutoArchived(); n != 0 || g.r.Archive.Count() != 1 {
		t.Fatal(n)
	}
	if c := g.old.calls()[before:]; len(c) != 1 || !strings.HasPrefix(c[0], `workspace.create {"label":"gone","cwd":"/code/gone"`) {
		t.Fatal(c)
	}
	if n := g.r.RestoreAutoArchived(); n != 0 || len(g.old.calls()) != before+1 {
		t.Fatal("tried again", g.old.calls()[before:])
	}
}

func TestRuntimeRestoreNodeSource(t *testing.T) {
	src := readNodeSource(t, "index.ts")
	for _, line := range []string{
		"if (!session) setInterval(() => void this.restoreAutoArchived(), 60_000).unref();",
		"const todo = this.archive.list().filter(c => c.reason === 'auto' && !this.restoreTried.has(c.id));",
		"if (!todo.length || this.restoring || !this.hub.isOnline() || !this.maySweep()) return 0;",
		"if (!snap?.panes?.length) return 0;",
		"const open = panes.some(p => p.agent_session?.value === chat.session) || this.sleep.list().some(e => e.agent_session.value === chat.session);",
		"const where = chat.cwd || chat.folder || undefined;",
		"const ws = homeWorkspace(this.hub.currentSnapshot(), chat.workspace_id, where);",
		"call: (m, p, t) => this.callDirect(m, p, t),",
		"{ text: '', workspace: ws?.workspace_id ?? (chat.workspace || undefined), cwd: where, title: chat.tab && !/^\\d+$/.test(chat.tab.trim()) ? chat.tab : undefined, noAgent: true, newWorkspace: true }",
		"if (!result.tab_id) throw new HerdrRpcError('open_failed', 'the new tab never showed up');",
		"agent_session: { agent: chat.agent, kind: chat.session.startsWith('/') ? 'path' : 'id', value: chat.session },",
		"terminal_title: chat.title || null,",
		"this.archive.remove(chat.id);",
	} {
		if !strings.Contains(src, line) {
			t.Errorf("index.ts no longer has %q", line)
		}
	}
	task := readNodeSource(t, "task.ts")
	for _, line := range []string{
		"const name = req.noAgent ? null : await startAgent(deps, pane, agent, req.args);",
		"if (text && !req.noAgent) {",
		"if (req.cwd && deps.isDir && !deps.isDir(here(req.cwd))) throw",
	} {
		if !strings.Contains(task, line) {
			t.Errorf("task.ts no longer has %q", line)
		}
	}
}
