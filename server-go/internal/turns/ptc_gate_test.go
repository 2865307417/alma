package turns

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/yetone/alma/server-go/internal/nodebridge"
	"github.com/yetone/alma/server-go/internal/ptchost"
)

func ptcTool(name, kind string) nodebridge.TurnTool {
	d := nodebridge.TurnTool{Name: name, Type: "function", Description: name + " of the turn", InputSchema: []byte(`{"type":"object"}`)}
	if kind != "" {
		d.Native = &nodebridge.TurnNativeTool{Kind: kind}
	}
	return d
}

func ptcTurn(t *testing.T, g *gateHook, tools ...nodebridge.TurnTool) (tr *turn, root string, ev *ptcEvents, invoke func(body string) (string, string, bool)) {
	t.Helper()
	root = t.TempDir()
	ev = &ptcEvents{}
	tr = &turn{r: &Runner{Threads: ev}, p: &nodebridge.TurnPrepareResponse{ThreadID: "th", TurnID: "tu", Tools: tools,
		NativeTools: &nodebridge.TurnNativeTools{Root: root, TurnMCPDirect: nodebridge.TurnMCPDirect{TimeoutMs: 60000, LongTimeoutMs: 600000, MaxTimeoutMs: 600000}}}}
	if g != nil {
		src := "cron"
		tr.r.PersonalGate = g.gate
		tr.p.PersonalGate = &nodebridge.TurnPersonalGate{Source: &src}
	}
	native := tr.ptcNative(ptchost.Context{ThreadID: "th", MessageID: "m", Source: "ptc-sandbox", ParentToolCallID: "tc", TurnID: "tu"})
	return tr, root, ev, func(body string) (string, string, bool) {
		ctx, cancel := context.WithCancel(context.Background()) // a request's
		defer cancel()
		ans, rec, ok := native(ctx, []byte(body))
		return string(ans), string(rec), ok
	}
}

// PM-501: every call of a personal agent's script is held to the agent's
// rules with the turn's own source, whoever runs it.
func TestPtcGate(t *testing.T) {
	g := &gateHook{block: "not allowed in the background"}
	_, root, ev, invoke := ptcTurn(t, g, ptcTool("Read", "Read"), ptcTool("Edit", "Edit"), ptcTool("Bash", "Bash"))
	file := filepath.Join(root, "a.txt")
	os.WriteFile(file, []byte("hello\n"), 0o644)

	for _, body := range []string{
		`{"name":"Edit","args":{"file_path":"a.txt","old_string":"hello","new_string":"bye"}}`,
		`{"name":"Bash","args":{"command":"ls"}}`,       // Node's to run
		`{"name":"Lookup","args":{"q":"a"}}`,            // not a tool of the turn
		`{"name":"Bash","args":"{\"command\":\"ls\"}"}`, // args Go leaves to Node
	} {
		ans, rec, ok := invoke(body)
		if !ok || ans != `{"result":"not allowed in the background"}` || !strings.Contains(rec, `"ok":true`) {
			t.Errorf("%s: ok=%v answer=%s record=%s", body, ok, ans, rec)
		}
	}
	if b, _ := os.ReadFile(file); string(b) != "hello\n" {
		t.Errorf("a blocked Edit wrote %q", b)
	}
	if len(g.calls) != 4 || len(ev.got) != 8 {
		t.Fatalf("calls %+v, %d events", g.calls, len(ev.got))
	}
	for _, c := range g.calls {
		if c.source != "cron" || c.thread != "th" || c.userMsg != "" {
			t.Errorf("gated as %+v", c)
		}
	}
	if g.calls[1].tool != "Bash" || g.calls[1].input != `{"command":"ls"}` {
		t.Errorf("Bash gated as %+v", g.calls[1])
	}

	// Allowed, or no agent to ask: as without a gate.
	for _, none := range []bool{false, true} {
		g.block, g.none, g.calls = "", none, nil
		if _, _, ok := invoke(`{"name":"Bash","args":{"command":"ls"}}`); ok {
			t.Error("Bash answered in Go")
		}
		if ans, _, ok := invoke(`{"name":"Read","args":{"file_path":"a.txt"}}`); !ok || !strings.Contains(ans, "hello") {
			t.Errorf("Read: %v %s", ok, ans)
		}
		if len(g.calls) != 2 {
			t.Errorf("calls %+v", g.calls)
		}
	}
}

func TestPtcNoGate(t *testing.T) {
	g := &gateHook{block: "x"}
	tr, root, _, invoke := ptcTurn(t, g, ptcTool("Read", "Read"))
	os.WriteFile(filepath.Join(root, "a.txt"), []byte("hello\n"), 0o644)
	tr.p.PersonalGate = nil // an ordinary turn
	if ans, _, ok := invoke(`{"name":"Read","args":{"file_path":"a.txt"}}`); !ok || !strings.Contains(ans, "hello") || len(g.calls) != 0 {
		t.Errorf("%v %s %+v", ok, ans, g.calls)
	}
}

const ptcSecret = "ghp_16C7e42F292c6912E7710c838347Ae178B4a"

// A credential in a file a script reads is masked, as Node's
// redactToolResult does for an inner call.
func TestPtcMasksSecrets(t *testing.T) {
	_, root, ev, invoke := ptcTurn(t, nil, ptcTool("Read", "Read"), ptcTool("Grep", "Grep"))
	os.WriteFile(filepath.Join(root, "env.txt"), []byte("GITHUB_TOKEN="+ptcSecret+"\n"), 0o644)
	for _, body := range []string{`{"name":"Read","args":{"file_path":"env.txt"}}`, `{"name":"Grep","args":{"pattern":"GITHUB_TOKEN","output_mode":"content"}}`} {
		ans, rec, ok := invoke(body)
		if ok && (strings.Contains(ans, ptcSecret) || strings.Contains(rec, ptcSecret) || strings.Contains(strings.Join(ev.got, ""), ptcSecret)) {
			t.Errorf("%s: the credential went out: %s", body, ans)
		}
		if !ok {
			t.Errorf("%s: left to Node", body)
		}
	}
}

func TestPtcEdits(t *testing.T) {
	_, root, _, invoke := ptcTurn(t, nil, ptcTool("Edit", "Edit"), ptcTool("Write", "Write"))
	file := filepath.Join(root, "a.txt")
	if ans, _, ok := invoke(`{"name":"Write","args":{"file_path":"a.txt","content":"one two\n"}}`); !ok || !strings.HasPrefix(ans, `{"result":`) {
		t.Fatalf("Write: %v %s", ok, ans)
	}
	ans, rec, ok := invoke(`{"name":"Edit","args":{"file_path":"a.txt","old_string":"two","new_string":"three"}}`)
	if b, _ := os.ReadFile(file); !ok || string(b) != "one three\n" || !strings.HasPrefix(ans, `{"result":`) || !strings.Contains(rec, `"args":"{\"file_path\":\"a.txt\"`) {
		t.Fatalf("Edit: %v %s %s; file %q", ok, ans, rec, b)
	}
	// Nothing to replace: the tool's own answer, not a second run in Node.
	if ans, _, ok := invoke(`{"name":"Edit","args":{"file_path":"a.txt","old_string":"absent","new_string":"x"}}`); !ok || !strings.Contains(ans, `"replacements":0`) {
		t.Fatalf("missing text: %v %s", ok, ans)
	}
	// An edit whose result holds a secret is masked, and done once.
	os.WriteFile(file, []byte("k="+ptcSecret+"\nx\n"), 0o644)
	ans, _, ok = invoke(`{"name":"Edit","args":{"file_path":"a.txt","old_string":"\nx","new_string":"\nxx"}}`)
	if b, _ := os.ReadFile(file); !ok || strings.Contains(ans, ptcSecret) || string(b) != "k="+ptcSecret+"\nxx\n" {
		t.Fatalf("secret: %v %s; file %q", ok, ans, b)
	}
	// The sandbox is gone: nothing is written.
	tr, root2, _, _ := ptcTurn(t, nil, ptcTool("Write", "Write"))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, ok := tr.ptcNative(ptchost.Context{})(ctx, []byte(`{"name":"Write","args":{"file_path":"b.txt","content":"x"}}`)); !ok {
		t.Error("a dead call was left to Node")
	}
	if _, err := os.Stat(filepath.Join(root2, "b.txt")); err == nil {
		t.Error("a dead call wrote its file")
	}
}

func TestPtcList(t *testing.T) {
	provider := ptcTool("web_search", "")
	provider.Type = "provider"
	tr, _, _, _ := ptcTurn(t, nil, ptcTool("Read", "Read"), ptcTool("Same", ""), ptcTool("Task", "Task"), ptcTool("Mine", ""), provider)
	asked, live := "", `{"tools":[{"name":"Read","description":"live","inputSchema":{}},{"name":"ToolSearch","description":"d","inputSchema":{}},{"name":"Same","description":"Same of the turn","inputSchema":{"live":true}},{"name":"Bash","description":"b","inputSchema":{"b":1}}]}`
	if _, ok := tr.ptcList(context.Background(), "th"); ok {
		t.Fatal("no ToolsList: Node's")
	}
	have := true
	tr.r.ToolsList = func(_ context.Context, thread string) ([]byte, bool) { asked = thread; return []byte(live), have }
	c := ptchost.Context{List: func(ctx context.Context) ([]byte, bool) { return tr.ptcList(ctx, "th") }}
	b, ok := c.List(context.Background())
	want := `{"tools":[{"name":"Read","description":"Read of the turn","inputSchema":{"type":"object"}},{"name":"Same","description":"Same of the turn","inputSchema":{"live":true}},{"name":"Bash","description":"b","inputSchema":{"b":1}},{"name":"Mine","description":"Mine of the turn","inputSchema":{"type":"object"}}]}`
	if !ok || string(b) != want || asked != "th" {
		t.Errorf("list = %v %s\nwant %s", ok, b, want)
	}
	have = false
	if _, ok := c.List(context.Background()); ok {
		t.Error("Node's list was answered in Go")
	}
}
