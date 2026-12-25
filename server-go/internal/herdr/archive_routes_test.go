package herdr

import (
	"errors"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/herdrtranscript"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/router"
	"github.com/yetone/alma/server-go/internal/routetest"
)

func TestCoreFirstAndHomeWorkspace(t *testing.T) {
	raw, _ := jsonx.Parse([]byte(`{"workspaces":[{"workspace_id":"w2","label":"alma","worktree":{"checkout_path":"/u/alma"}},
		{"workspace_id":"w5","label":"blog"},{"workspace_id":"hc:spA","label":"alma","worktree":{"checkout_path":"/u/alma"}}]}`))
	snap, ok := parseSnap(raw)
	if !ok {
		t.Fatal("snapshot")
	}
	var ids []string
	for _, w := range coreFirst(listWorkspaces(snap)) {
		ids = append(ids, w.id)
	}
	if strings.Join(ids, " ") != "hc:spA w2 w5" {
		t.Fatal(ids)
	}
	for _, c := range []struct{ id, folder, want string }{
		{"w2", "", "hc:spA"},
		{"hc:spA", "", "hc:spA"},
		{"w5", "", "w5"},
		{"gone", "/u/alma", "hc:spA"},
		{"", "/elsewhere", ""},
		{"", "", ""},
	} {
		ws, ok := homeWorkspace(snap, c.id, c.folder)
		got := ""
		if ws != nil {
			got = ws.id
		}
		if !ok || got != c.want {
			t.Errorf("homeWorkspace(%q, %q) = %q, %v; want %q", c.id, c.folder, got, ok, c.want)
		}
	}
}

func TestCommandLine(t *testing.T) {
	if got := commandLine("claude", []string{"--resume", "a-1", "it's", "two words", "x=y@z:1/2."}); got != `claude --resume a-1 'it'\''s' 'two words' x=y@z:1/2.` {
		t.Fatal(got)
	}
	if got := commandLine("codex", nil); got != "codex" {
		t.Fatal(got)
	}
}

func TestArchiveRoutesNeedARuntime(t *testing.T) {
	reg := router.New("")
	(&Service{DataDir: t.TempDir(), Hub: newHub().hub}).Register(reg)
	if reg.Lookup(httptest.NewRequest("GET", "/api/herdr/archive", nil)) != nil {
		t.Fatal("archive routes without a Go runtime")
	}
}

func TestArchiveRoutes(t *testing.T) {
	defer func(h func(string) string) { hostDir = h }(hostDir)
	hostDir = func(string) string { return "" }
	dir, home, code := t.TempDir(), t.TempDir(), t.TempDir()
	q := jsonx.MarshalString(code)
	snap := jobj(t, `{"workspaces":[{"workspace_id":"w1","label":"app"}],
		"tabs":[{"tab_id":"w1:t1","workspace_id":"w1","label":"Fix"},{"tab_id":"w1:t2","workspace_id":"w1"}],
		"panes":[{"pane_id":"w1:p1","tab_id":"w1:t1","workspace_id":"w1","agent":"claude","cwd":`+q+`,"turn_title":"Fix it",
			"agent_session":{"agent":"claude","kind":"id","value":"sess-1"}},
		{"pane_id":"w1:p2","tab_id":"w1:t2","workspace_id":"w1","agent":null,"cwd":`+q+`},
		{"pane_id":"w1:p3","tab_id":"w1:t2","workspace_id":"w1","agent":"claude","agent_status":"working","cwd":`+q+`}]}`)
	clock := newFakeClock()
	timers := &runtimeTimers{}
	b := &archiveBackend{fakeBackend: snapsClient(snap), answer: func(m string) (any, error) {
		if m == "pane.process_info" {
			return nil, errors.New("no such process")
		}
		return obj(), nil
	}}
	r := NewRuntime(RuntimeOptions{
		DataDir:         dir,
		Old:             b,
		NoCore:          true,
		Hub:             HerdrHubOptions{Present: func(s string) bool { return s == hereSock }, Home: home, Clock: clock},
		Now:             func() float64 { return 1_800_000_000_000 },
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
	r.Calls.Pause = func(int) {}
	r.Calls.Ps = func() string { return "" }
	r.Calls.Kill = func(float64, string) {}
	r.Start()
	defer r.Stop()
	clock.Advance(2 * time.Second)
	r.Listener.Wait()
	b.calls()

	// The new chats open through the Service's hub: a project in both
	// herdrs comes back in Herdr Core's.
	f := newHub()
	hubSnap := func(extra string) {
		v, _ := jsonx.Parse([]byte(`{"workspaces":[{"workspace_id":"w1","label":"app","worktree":{"checkout_path":` + q + `}},
			{"workspace_id":"hc:spA","label":"app","worktree":{"checkout_path":` + q + `}}],"tabs":[],"panes":[` + extra + `]}`))
		f.snap = v
	}
	hubSnap("")
	var started string
	f.calls["tab.create"] = func(*jsonx.Object) (any, *jsonx.Object) {
		hubSnap(`{"pane_id":"hc:spA:p9","tab_id":"hc:spA:t9","workspace_id":"hc:spA","agent":null,"cwd":` + q + `}`)
		return map[string]any{"tab": map[string]any{"tab_id": "hc:spA:t9"}, "root_pane": map[string]any{"pane_id": "hc:spA:p9"}}, nil
	}
	f.calls["agent.start"] = func(p *jsonx.Object) (any, *jsonx.Object) { started = js(p); return map[string]any{}, nil }
	f.calls["tab.rename"] = func(*jsonx.Object) (any, *jsonx.Object) { return map[string]any{}, nil }
	reg := router.New("")
	swept := make(chan struct{}, 1)
	s := &Service{DataDir: dir, Hub: f.hub, Runtime: r, SweepSleep: func() { swept <- struct{}{} }}
	s.sleep = func(int) {}
	s.randName = func() string { return "1a2b3c4d" }
	s.kill = func(float64, string) {}
	s.Register(reg)

	wantJSON(t, routetest.Obj(t, reg, "GET", "/api/herdr/archive", "", 200),
		`{"settings":{"sleep_enabled":true,"sleep_minutes":30,"reap_enabled":true,"reap_minutes":10,"enabled":false},"chats":[]}`)
	// Only the four switches, of their own types; then a sweep.
	wantJSON(t, routetest.Obj(t, reg, "PUT", "/api/herdr/archive/settings", `{"sleep_minutes":45,"reap_enabled":"no","sleep_enabled":false,"enabled":true,"max_tabs":3}`, 200),
		`{"settings":{"sleep_enabled":false,"sleep_minutes":45,"reap_enabled":true,"reap_minutes":45,"enabled":false}}`)
	select {
	case <-swept:
	case <-time.After(5 * time.Second):
		t.Fatal("no sweep after the settings changed")
	}
	// sleep_minutes alone is task chats' time too (Discord: ylorn); reap_minutes given with it wins.
	wantJSON(t, routetest.Obj(t, reg, "PUT", "/api/herdr/archive/settings", `{"sleep_minutes":120,"reap_minutes":15}`, 200),
		`{"settings":{"sleep_enabled":false,"sleep_minutes":120,"reap_enabled":true,"reap_minutes":15,"enabled":false}}`)
	<-swept

	wantJSON(t, routetest.Obj(t, reg, "POST", "/api/herdr/archive", `{"pane":"  "}`, 400), `{"error":{"code":"bad_request","message":"expected {pane}"}}`)
	wantJSON(t, routetest.Obj(t, reg, "POST", "/api/herdr/archive", `{"pane":"w1:p2"}`, 200),
		`{"error":{"code":"unsupported_agent","message":"a shell can't be opened again later, so it can't be archived"}}`)
	got := routetest.Obj(t, reg, "POST", "/api/herdr/archive", `{"pane":"w1:p1"}`, 200)
	chat, _ := jsonx.AsObject(got.Val("chat"))
	if chat == nil || chat.Val("agent") != "claude" || chat.Val("cwd") != code {
		t.Fatal(js(got))
	}
	id := jsonx.ToString(chat.Val("id"))
	list := routetest.Obj(t, reg, "GET", "/api/herdr/archive", "", 200)
	if l := asAnyList(list.Val("chats")); len(l) != 1 || !jsSame(objOf(l[0]).Val("id"), id) {
		t.Fatal(js(list))
	}

	// Reopening.
	wantJSON(t, routetest.Obj(t, reg, "POST", "/api/herdr/archive/reopen", `{"id":"nope"}`, 404), `{"error":{"code":"not_found","message":"no such archived chat"}}`)
	wantJSON(t, routetest.Obj(t, reg, "POST", "/api/herdr/archive/reopen", `{"id":7}`, 404), `{"error":{"code":"not_found","message":"no such archived chat"}}`)
	shell := r.Archive.Add(obj("agent", "bash", "session", "x"))
	wantJSON(t, routetest.Obj(t, reg, "POST", "/api/herdr/archive/reopen", `{"id":`+js(shell.Val("id"))+`}`, 200),
		`{"error":{"code":"unsupported_agent","message":"bash can't be opened again"}}`)
	got = routetest.Obj(t, reg, "POST", "/api/herdr/archive/reopen", `{"id":`+js(id)+`}`, 200)
	wantJSON(t, got, `{"ok":true,"id":`+js(id)+`,"pane_id":"hc:spA:p9","tab_id":"hc:spA:t9","workspace_id":"hc:spA","workspace":"app"}`)
	if want := `{"name":"claude-1a2b3c4d","kind":"claude","pane_id":"hc:spA:p9","args":["--resume","sess-1"]}`; started != want {
		t.Fatalf("agent.start %s\nwant %s", started, want)
	}
	if c := js(f.argsOf("call tab.create")); !strings.Contains(c, `"workspace_id":"hc:spA"`) {
		t.Fatal(c)
	}
	if c := js(f.argsOf("call tab.rename")); !strings.Contains(c, `"label":"Fix"`) {
		t.Fatal(c)
	}
	if r.Archive.Get(id) != nil || r.Use.LastUsed("hc:spA:p9") == 0 {
		t.Fatal("after reopening: still archived, or not used")
	}

	// Forgetting.
	wantJSON(t, routetest.Obj(t, reg, "DELETE", "/api/herdr/archive/"+jsonx.ToString(shell.Val("id")), "", 200), `{"ok":true}`)
	wantJSON(t, routetest.Obj(t, reg, "DELETE", "/api/herdr/archive/"+jsonx.ToString(shell.Val("id")), "", 200), `{"ok":false}`)

	// Sleeping chats.
	r.Sleep.Add(obj("pane_id", "w9:p1", "asleep", true, "agent", "claude", "agent_session", obj("agent", "claude", "kind", "id", "value", "s9")))
	r.Sleep.Add(obj("pane_id", "w9:p2", "asleep", false, "agent", "claude", "agent_session", obj("agent", "claude", "kind", "id", "value", "s8")))
	if l := asAnyList(routetest.Obj(t, reg, "GET", "/api/herdr/sleeping", "", 200).Val("panes")); len(l) != 1 || objOf(l[0]).Val("pane_id") != "w9:p1" {
		t.Fatal(js(l))
	}
	for _, path := range []string{"/api/herdr/sleep", "/api/herdr/wake"} {
		wantJSON(t, routetest.Obj(t, reg, "POST", path, `{}`, 400), `{"error":{"code":"bad_request","message":"expected {pane}"}}`)
	}
	wantJSON(t, routetest.Obj(t, reg, "POST", "/api/herdr/sleep", `{"pane":"gone"}`, 200), `{"error":{"code":"not_found","message":"no herdr chat gone"}}`)
	wantJSON(t, routetest.Obj(t, reg, "POST", "/api/herdr/sleep", `{"pane":" w1:p3 "}`, 200), `{"error":{"code":"busy","message":"the chat is in use"}}`)
	// Asleep already, or awake: nothing to do.
	wantJSON(t, routetest.Obj(t, reg, "POST", "/api/herdr/sleep", `{"pane":"w9:p1"}`, 200), `{"ok":true}`)
	wantJSON(t, routetest.Obj(t, reg, "POST", "/api/herdr/wake", `{"pane":"w1:p1"}`, 200), `{"ok":true}`)
}

func TestArchiveRoutesMirrorNode(t *testing.T) {
	src := readNodeSource(t, "index.ts")
	for _, line := range []string{
		"const e = err instanceof HerdrRpcError ? err : new HerdrRpcError('herdr_unavailable', String(err));\n        res.status(e.code === 'herdr_unavailable' ? 502 : 200).json({ error: { code: e.code, message: e.message } });",
		"res.json({ settings: { ...svc.archive.settings(), enabled: false }, chats: [...svc.archive.list(), ...svc.pastChats()] });",
		"app.get('/api/herdr/archive/chat', (req: Request, res: Response) => {",
		"app.get('/api/herdr/archive/subagent', (req: Request, res: Response) => {",
		"if (typeof b.sleep_enabled === 'boolean') change.sleep_enabled = b.sleep_enabled;",
		"if (typeof b.reap_minutes === 'number') change.reap_minutes = b.reap_minutes;",
		"else if (typeof b.sleep_minutes === 'number') change.reap_minutes = b.sleep_minutes;",
		"void svc.sweepSleep();",
		"if (!pane) return res.status(400).json({ error: { code: 'bad_request', message: 'expected {pane}' } });",
		"const chat = id ? (svc.archive.get(id) ?? (isPastId(id) ? svc.pastChats().find(c => c.id === id) : undefined)) : undefined;",
		"if (!isResumable(chat.agent)) return res.json({ error: { code: 'unsupported_agent', message: `${chat.agent} can't be opened again` } });",
		"const where = chat.cwd || chat.folder || undefined;\n            const ws = homeWorkspace(svc.hub.currentSnapshot(), chat.workspace_id, where);",
		"workspace: ws?.workspace_id ?? (chat.workspace || undefined),",
		"args: resumeArgs(chat.agent, chat.args, chat.session),",
		"newWorkspace: true,",
		"if (isPastId(chat.id)) svc.notePastReopened(chat);\n            else svc.archive.remove(chat.id);\n            svc.archiveChanged();\n            svc.used(result.pane_id);",
		"res.json({ ok: true, id: chat.id, pane_id: result.pane_id, tab_id: result.tab_id, workspace_id: result.workspace_id, workspace: result.workspace });",
		"res.json({ panes: svc.sleep.list().filter(p => p.asleep) });",
		"await svc.sleepPane(pane);\n            res.json({ ok: true });",
		"await svc.wakePane(pane);\n            res.json({ ok: true });",
	} {
		if !strings.Contains(src, line) {
			t.Errorf("index.ts no longer has %q", line)
		}
	}
	task := readNodeSource(t, "task.ts")
	for _, line := range []string{
		"const found = own && !isCoreId(own.workspace_id) ? findWorkspace(all, own.label) : own;",
		"const all = coreFirst(listWorkspaces(currentSnap));",
		"...(args?.length ? { args } : {})",
		"/^[\\w./:=@-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\\\''`)}'`",
	} {
		if !strings.Contains(task, line) {
			t.Errorf("task.ts no longer has %q", line)
		}
	}
}

func TestArchiveChatPreviewRoutes(t *testing.T) {
	dir, home, code := t.TempDir(), t.TempDir(), t.TempDir()
	// Write a Claude Code session transcript with user prompt, tool call,
	// tool result, assistant reply, and a sidechain subagent file.
	claudeSID := "11111111-1111-4111-8111-111111111111"
	claudeDir := filepath.Join(home, ".claude", "projects", herdrtranscript.ClaudeProjectDir(code))
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	claudeFile := filepath.Join(claudeDir, claudeSID+".jsonl")
	claudeLines := strings.Join([]string{
		`{"type":"user","uuid":"u1","timestamp":"2026-12-01T10:00:00Z","cwd":` + js(code) + `,"message":{"role":"user","content":"Review the auth middleware changes"}}`,
		`{"type":"assistant","uuid":"a1","timestamp":"2026-12-01T10:00:05Z","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"git diff auth.go"}}]}}`,
		`{"type":"user","uuid":"u2","timestamp":"2026-12-01T10:00:06Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"diff --git a/auth.go b/auth.go\n+checkToken()"}]}}`,
		`{"type":"assistant","uuid":"a2","timestamp":"2026-12-01T10:00:10Z","message":{"role":"assistant","content":[{"type":"text","text":"Review conclusion: token expiry check looks solid."}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(claudeFile, []byte(claudeLines), 0o644); err != nil {
		t.Fatal(err)
	}
	subDir := filepath.Join(claudeDir, claudeSID, "subagents")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "agent-sub1.meta.json"), []byte(`{"toolUseId":"toolu_sub","agentType":"Explore","description":"Scan routes","finished":true}`), 0o644); err != nil {
		t.Fatal(err)
	}
	subLines := `{"type":"user","uuid":"su1","isSidechain":true,"timestamp":"2026-12-01T10:00:02Z","message":{"role":"user","content":"Find route handlers"}}` + "\n" +
		`{"type":"assistant","uuid":"sa1","isSidechain":true,"timestamp":"2026-12-01T10:00:04Z","message":{"role":"assistant","content":[{"type":"text","text":"Found 3 handlers."}]}}` + "\n"
	if err := os.WriteFile(filepath.Join(subDir, "agent-sub1.jsonl"), []byte(subLines), 0o644); err != nil {
		t.Fatal(err)
	}

	// Write a pi session transcript under ~/.pi/agent/sessions.
	piSID := "22222222-2222-4222-8222-222222222222"
	piDir := filepath.Join(home, ".pi", "agent", "sessions", "proj")
	if err := os.MkdirAll(piDir, 0o755); err != nil {
		t.Fatal(err)
	}
	piFile := filepath.Join(piDir, "2026-12-01T10-00-00-000Z_"+piSID+".jsonl")
	piLines := strings.Join([]string{
		`{"type":"session","id":` + js(piSID) + `,"cwd":` + js(code) + `,"timestamp":"2026-12-01T10:00:00Z"}`,
		`{"type":"message","id":"m1","timestamp":"2026-12-01T10:00:01Z","message":{"role":"user","content":[{"type":"text","text":"Check pi cache"}]}}`,
		`{"type":"message","id":"m2","timestamp":"2026-12-01T10:00:02Z","message":{"role":"assistant","content":[{"type":"text","text":"Pi cache looks clean."}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(piFile, []byte(piLines), 0o644); err != nil {
		t.Fatal(err)
	}

	// Write an unarchived past Claude session for the workspace folder.
	pastSID := "33333333-3333-4333-8333-333333333333"
	pastFile := filepath.Join(claudeDir, pastSID+".jsonl")
	if err := os.WriteFile(pastFile, []byte(`{"type":"user","uuid":"pu1","timestamp":"2026-12-01T11:00:00Z","cwd":`+js(code)+`,"message":{"role":"user","content":"Audit SQLite indexes"}}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Keep hub offline first to prove read-only preview never needs herdr
	// online and never invokes any RPC.
	snap := jobj(t, `{"workspaces":[{"workspace_id":"w1","label":"app","worktree":{"checkout_path":`+js(code)+`}}],"tabs":[],"panes":[]}`)
	b := &archiveBackend{fakeBackend: snapsClient(snap)}
	clock := newFakeClock()
	timers := &runtimeTimers{}
	online := false
	nowMs := float64(time.Now().UnixMilli())
	r := NewRuntime(RuntimeOptions{
		DataDir:         dir,
		Old:             b,
		NoCore:          true,
		Hub:             HerdrHubOptions{Present: func(s string) bool { return online && s == hereSock }, Home: home, Clock: clock},
		Now:             func() float64 { return nowMs },
		After:           timers.after,
		Every:           timers.everyMs,
		Getenv:          func(string) string { return "" },
		Home:            home,
		Lsof:            noLsof,
		ClaudeProcesses: noClaudes,
		ClaudeDirs:      func() []string { return []string{filepath.Join(home, ".claude")} },
		CodexHomes:      func() []string { return nil },
		Finders:         func(o SessionNamersOptions) SessionNamersOptions { return o },
	})

	claudeEntry := r.Archive.Add(obj("agent", "claude", "session", claudeSID, "cwd", code, "workspace_id", "w1", "workspace", "app", "title", "Auth review"))
	piEntry := r.Archive.Add(obj("agent", "pi", "session", piFile, "cwd", code, "workspace_id", "w1", "workspace", "app", "title", "Pi check"))
	missingEntry := r.Archive.Add(obj("agent", "claude", "session", "99999999-9999-4999-8999-999999999999", "cwd", code))
	shellEntry := r.Archive.Add(obj("agent", "bash", "session", "x"))

	reg := router.New("")
	s := &Service{DataDir: dir, Hub: newHub().hub, Runtime: r}
	s.Register(reg)

	// Missing or unknown archived chat ID -> 404.
	wantJSON(t, routetest.Obj(t, reg, "GET", "/api/herdr/archive/chat", "", 404), `{"error":{"code":"not_found","message":"no such archived chat"}}`)
	wantJSON(t, routetest.Obj(t, reg, "GET", "/api/herdr/archive/chat?id=nope", "", 404), `{"error":{"code":"not_found","message":"no such archived chat"}}`)

	// Archived Claude chat: reads all messages without touching archive state or RPC.
	claudeID := jsonx.ToString(claudeEntry.Val("id"))
	got := routetest.Obj(t, reg, "GET", "/api/herdr/archive/chat?id="+url.QueryEscape(claudeID)+"&limit=60", "", 200)
	if got.Val("session_id") != claudeSID {
		t.Fatalf("session_id = %v, want %s", got.Val("session_id"), claudeSID)
	}
	page := objOf(got.Val("page"))
	items := asAnyList(page.Val("items"))
	if len(items) != 3 { // user, tool (with merged result), assistant
		t.Fatalf("got %d items: %s", len(items), js(items))
	}
	if got.Val("home") != home {
		t.Fatalf("home = %v, want %s", got.Val("home"), home)
	}

	// Pagination with before=<byteOffset> reads only messages before cut.
	cut := strings.Index(claudeLines, "\n") + 1
	p1 := routetest.Obj(t, reg, "GET", "/api/herdr/archive/chat?id="+url.QueryEscape(claudeID)+"&before="+strconv.Itoa(cut)+"&limit=60", "", 200)
	p1Page := objOf(p1.Val("page"))
	if len(asAnyList(p1Page.Val("items"))) != 1 {
		t.Fatalf("expected 1 earlier item before offset %d, got %s", cut, js(p1Page))
	}

	// Pi archived chat (stored by absolute session file path).
	piID := jsonx.ToString(piEntry.Val("id"))
	piGot := routetest.Obj(t, reg, "GET", "/api/herdr/archive/chat?id="+url.QueryEscape(piID), "", 200)
	if len(asAnyList(objOf(piGot.Val("page")).Val("items"))) != 2 {
		t.Fatalf("pi preview items = %s", js(piGot))
	}

	// Missing transcript file on disk and unsupported agent.
	wantJSON(t, routetest.Obj(t, reg, "GET", "/api/herdr/archive/chat?id="+url.QueryEscape(jsonx.ToString(missingEntry.Val("id"))), "", 200),
		`{"error":{"code":"transcript_not_found","message":"no chat transcript for this archived chat"}}`)
	wantJSON(t, routetest.Obj(t, reg, "GET", "/api/herdr/archive/chat?id="+url.QueryEscape(jsonx.ToString(shellEntry.Val("id"))), "", 200),
		`{"error":{"code":"unsupported_agent","message":"no chat transcript for this archived chat"}}`)

	// Subagent transcript inside an archived chat.
	subGot := routetest.Obj(t, reg, "GET", "/api/herdr/archive/subagent?id="+url.QueryEscape(claudeID)+"&tool=toolu_sub", "", 200)
	if objOf(subGot.Val("agent")).Val("description") != "Scan routes" || len(asAnyList(objOf(subGot.Val("page")).Val("items"))) != 2 {
		t.Fatalf("subagent preview = %s", js(subGot))
	}
	wantJSON(t, routetest.Obj(t, reg, "GET", "/api/herdr/archive/subagent?id="+url.QueryEscape(claudeID)+"&tool=nope", "", 200),
		`{"error":{"code":"subagent_not_found","message":"no transcript for this subagent"}}`)

	// Past session row (past:claude:<sid>) once the snapshot knows its workspace.
	online = true
	r.Start()
	defer r.Stop()
	clock.Advance(2 * time.Second)
	r.Listener.Wait()
	b.calls() // drain initial snapshot poll
	r.ArchiveChanged()
	pastGot := routetest.Obj(t, reg, "GET", "/api/herdr/archive/chat?id="+url.QueryEscape(PastID("claude", pastSID)), "", 200)
	if len(asAnyList(objOf(pastGot.Val("page")).Val("items"))) != 1 {
		t.Fatalf("past session preview = %s", js(pastGot))
	}

	// Searching what was said (archive_search.go): the agent's words and
	// the user's, not a command's or its output's, in the order of the list.
	search := func(body, want string) {
		t.Helper()
		wantJSON(t, routetest.Obj(t, reg, "POST", "/api/herdr/archive/search", body, 200), want)
	}
	search(`{"q":"EXPIRY token"}`, `{"hits":[{"id":`+js(claudeID)+`,"snippet":"Review conclusion: token expiry check looks solid."}],"cut":false}`)
	search(`{"q":"checkToken"}`, `{"hits":[],"cut":false}`)
	search(`{"q":"sqlite"}`, `{"hits":[{"id":`+js(PastID("claude", pastSID))+`,"snippet":"Audit SQLite indexes"}],"cut":false}`)
	both := routetest.Obj(t, reg, "POST", "/api/herdr/archive/search", `{"q":"looks"}`, 200)
	if l := asAnyList(both.Val("hits")); len(l) != 2 {
		t.Fatal(js(both))
	}
	search(`{"q":"looks","ids":[`+js(piID)+`,"gone",7]}`, `{"hits":[{"id":`+js(piID)+`,"snippet":"Pi cache looks clean."}],"cut":false}`)
	search(`{"q":"looks","ids":[]}`, `{"hits":[],"cut":false}`)
	search(`{"q":" l "}`, `{"hits":[],"cut":false}`)
	search(``, `{"hits":[],"cut":false}`)

	// Invariants: archived chats remain archived and zero herdr RPCs fired.
	if r.Archive.Get(claudeID) == nil || r.Archive.Get(piID) == nil {
		t.Fatal("preview mutated archived list")
	}
	if calls := b.calls(); len(calls) != 0 {
		t.Fatalf("preview triggered herdr RPC calls: %v", calls)
	}
}
