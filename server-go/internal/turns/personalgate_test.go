package turns

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/yetone/alma/server-go/ai"
	"github.com/yetone/alma/server-go/ai/jsjson"
	"github.com/yetone/alma/server-go/internal/nodebridge"
	"github.com/yetone/alma/server-go/internal/ptchost"
)

type gateCall struct{ tool, input, thread, source, userMsg string }

// gateHook is a fake Runner.PersonalGate answering block.
type gateHook struct {
	mu    sync.Mutex
	calls []gateCall
	block string
	none  bool // ok=false: no agent
}

func (g *gateHook) gate(_ context.Context, tool string, input json.RawMessage, thread, source, userMsg string) (string, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.calls = append(g.calls, gateCall{tool, string(input), thread, source, userMsg})
	return g.block, !g.none
}

func gatedMCPTurn(t *testing.T, g *gateHook, direct map[string]any, pg any, toolName, meta, args string) (*fakeBridge, *fakeMCP, *llm, nodebridge.TurnFinishRequest) {
	t.Helper()
	b := newFakeBridge()
	h := &fakeMCP{result: `{"content":[{"type":"text","text":"hello from mcp"}]}`, view: mcpView(t)}
	b.mcp = h
	b.setup = func(r *Runner) { r.PersonalGate = g.gate }
	argsJSON, _ := json.Marshal(args)
	l := &llm{script: []func(http.ResponseWriter, http.Flusher){
		sse(chunk(`{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"`+toolName+`","arguments":`+string(argsJSON)+`}}]}`, ""),
			chunk(`{}`, "tool_calls")),
		sse(chunk(`{"role":"assistant","content":"done"}`, ""), chunk(`{}`, "stop")),
	}}
	_, fin := startTurn(t, l, b, &fakeThreads{}, func(p map[string]any) {
		var m any
		_ = json.Unmarshal([]byte(meta), &m)
		p["tools"] = []any{map[string]any{"name": toolName, "type": "function", "mcp": m, "inputSchema": map[string]any{
			"type": "object", "properties": map[string]any{"text": map[string]any{"type": "string"}}}}}
		if direct != nil {
			p["mcpDirect"] = direct
		}
		if pg != nil {
			p["personalGate"] = pg
		}
		p["savedUserMessageId"] = "u1"
	})
	if fin.Outcome == nil {
		t.Fatalf("finish = %+v", fin)
	}
	return b, h, l, fin
}

func TestG178PersonalGateBlocksMCP(t *testing.T) {
	g := &gateHook{block: "[Blocked by the user's rules] no"}
	b, h, l, fin := gatedMCPTurn(t, g, defaultDirect, map[string]any{"source": "cron"}, "srv__echo", `{"server":"srv","tool":"echo","safetyMode":"compact"}`, `{"text":"hi"}`)
	if len(g.calls) != 1 || g.calls[0] != (gateCall{"srv__echo", `{"text":"hi"}`, "t1", "cron", "u1"}) {
		t.Fatalf("gate calls = %+v", g.calls)
	}
	if len(h.calls) != 0 || len(b.tools) != 0 {
		t.Fatalf("a blocked call ran: mcp %v node %+v", h.calls, b.tools)
	}
	// mcpModelOutput of a string: its JSON text, as Node's MCP toModelOutput.
	if !strings.Contains(l.bodies[1], `\"[Blocked by the user's rules] no\"`) {
		t.Fatalf("second request = %s", l.bodies[1])
	}
	if len(fin.Rearview) != 1 || fin.Rearview[0].Mark != rearviewFail {
		t.Fatalf("rearview = %+v", fin.Rearview)
	}
}

func TestG178PersonalGateLetsMCPRun(t *testing.T) {
	g := &gateHook{}
	b, h, l, _ := gatedMCPTurn(t, g, defaultDirect, map[string]any{}, "srv__echo", `{"server":"srv","tool":"echo","safetyMode":"compact"}`, `{"text":"hi"}`)
	if len(g.calls) != 1 || g.calls[0].source != "" || len(h.calls) != 1 || len(b.tools) != 0 || !strings.Contains(l.bodies[1], "hello from mcp") {
		t.Fatalf("gate %+v mcp %v node %+v", g.calls, h.calls, b.tools)
	}
}

func TestG178NodeCallSaysGated(t *testing.T) {
	// No mcpDirect: the MCP call goes through /turn/tool, which skips the hooks Go ran.
	g := &gateHook{}
	b, _, _, _ := gatedMCPTurn(t, g, nil, map[string]any{"source": "dispatch"}, "srv__echo", `{"server":"srv","tool":"echo"}`, `{"text":"hi"}`)
	if len(g.calls) != 1 || len(b.tools) != 1 || !b.tools[0].Gated {
		t.Fatalf("gate %+v node %+v", g.calls, b.tools)
	}
	// No agent (ok=false): Node's hooks run them.
	g = &gateHook{none: true}
	b, _, _, _ = gatedMCPTurn(t, g, nil, map[string]any{}, "srv__echo", `{"server":"srv","tool":"echo"}`, `{"text":"hi"}`)
	if len(g.calls) != 1 || len(b.tools) != 1 || b.tools[0].Gated {
		t.Fatalf("no agent: gate %+v node %+v", g.calls, b.tools)
	}
}

func TestG178NoPersonalGateNoHook(t *testing.T) {
	g := &gateHook{block: "x"}
	_, h, _, _ := gatedMCPTurn(t, g, defaultDirect, nil, "srv__echo", `{"server":"srv","tool":"echo","safetyMode":"compact"}`, `{"text":"hi"}`)
	if len(g.calls) != 0 || len(h.calls) != 1 {
		t.Fatalf("gate %+v mcp %v", g.calls, h.calls)
	}
}

func TestG178VisionBlockBeforeGate(t *testing.T) {
	// visionToolBlockReason stops the call before the personal hooks, in Node and in Go.
	g := &gateHook{block: "x"}
	_, h, l, _ := gatedMCPTurn(t, g, defaultDirect, map[string]any{}, "pw__browser_take_Screenshot", `{"server":"pw","tool":"browser_take_Screenshot","safetyMode":"passthrough"}`, `{}`)
	if len(g.calls) != 0 || len(h.calls) != 0 || !strings.Contains(l.bodies[1], "is not confirmed to support image input") {
		t.Fatalf("gate %+v mcp %v body %s", g.calls, h.calls, l.bodies[1])
	}
}

func TestG178PersonalVisionBlocks(t *testing.T) {
	yes := true
	for _, c := range []struct {
		name, input string
		vision      *bool
		want        bool
	}{
		{"Read", `{"file_path":"/x/a.PNG"}`, nil, true},
		{"read", `{"path":"/x/a.webp"}`, nil, true},
		{"Read", `{"file_path":"/x/a.png"}`, &yes, false},
		{"Read", `{"file_path":"/x/a.txt"}`, nil, false},
		{"Read", `{"file_path":7,"path":"/x/a.jpg"}`, nil, true},
		{"Grep", `{"path":"/x/a.png"}`, nil, false},
		{"BrowserScreenshot", `{}`, nil, true},
		{"BrowserScreenshot", `{}`, &yes, false},
	} {
		in, err := jsjson.DecodeString(c.input)
		if err != nil {
			t.Fatal(err)
		}
		if got := personalVisionBlocks(c.name, in, c.vision); got != c.want {
			t.Errorf("%s %s vision=%v: %v, want %v", c.name, c.input, c.vision, got, c.want)
		}
	}
}

func TestG178PreGateLeavesNodeToolsAndSecrets(t *testing.T) {
	g := &gateHook{block: "x"}
	src := "cron"
	tr := &turn{r: &Runner{PersonalGate: g.gate}, p: &nodebridge.TurnPrepareResponse{ThreadID: "t1", PersonalGate: &nodebridge.TurnPersonalGate{Source: &src}}, ctx: context.Background()}
	opts := ai.ToolExecutionOptions{ToolCallID: "c1"}
	// A tool only Node runs: its own hooks gate it.
	if _, blocked := tr.personalPreGate(nodebridge.TurnTool{Name: "Lookup"}, jsjson.Obj("q", "a"), opts); blocked || len(g.calls) != 0 {
		t.Fatalf("Node's tool was gated in Go: %+v", g.calls)
	}
	// A native call with a secret reference: Node restores it, then gates.
	bash := nodebridge.TurnTool{Name: "Bash", Native: &nodebridge.TurnNativeTool{Kind: "Bash"}}
	if _, blocked := tr.personalPreGate(bash, jsjson.Obj("command", "echo {{alma-secret:fedcba9876}}"), opts); blocked || len(g.calls) != 0 { // an id Go did not issue
		t.Fatalf("secret call gated in Go: %+v", g.calls)
	}
	if out, blocked := tr.personalPreGate(bash, jsjson.Obj("command", "ls"), opts); !blocked || out != "x" || len(g.calls) != 1 || g.calls[0].source != "cron" {
		t.Fatalf("Bash: %q %v %+v", out, blocked, g.calls)
	}
	g.block = ""
	if _, blocked := tr.personalPreGate(bash, jsjson.Obj("command", "ls"), opts); blocked {
		t.Fatal("blocked")
	}
	if _, ok := tr.personalGated.Load("c1"); !ok {
		t.Fatal("the call is not marked gated")
	}
}

func TestG178HeldTaskStaysInNode(t *testing.T) {
	held := false
	var got []string
	src := "routed"
	tr := &turn{r: &Runner{PersonalHeld: func(_ context.Context, thread, source string) bool {
		got = append(got, thread+" "+source)
		return held
	}}, p: &nodebridge.TurnPrepareResponse{ThreadID: "t1", PersonalGate: &nodebridge.TurnPersonalGate{Source: &src}}, ctx: context.Background()}
	opts := ai.ToolExecutionOptions{ToolCallID: "c1"}
	task := nodebridge.TurnTool{Name: "Task", Native: &nodebridge.TurnNativeTool{Kind: "Task"}}
	script := nodebridge.TurnTool{Name: "run_script", Native: &nodebridge.TurnNativeTool{Kind: "run_script"}}
	read := nodebridge.TurnTool{Name: "Read", Native: &nodebridge.TurnNativeTool{Kind: "Read"}}
	if tr.personalKeepsInNode(task, opts) || len(got) != 1 || got[0] != "t1 routed" {
		t.Fatalf("not held: %v", got)
	}
	held = true
	if !tr.personalKeepsInNode(task, opts) || !tr.personalKeepsInNode(script, opts) || tr.personalKeepsInNode(read, opts) {
		t.Fatal("held: Task stays in Node, and so does run_script when Go has no session for it; Read does not")
	}
	// PM-502: with the session Go's, so is the script.
	tr.r.PTC = ptchost.New(func() string { return "" }, "s", nil)
	tr.p.NativeTools = &nodebridge.TurnNativeTools{RunScript: &nodebridge.TurnNativeRunScript{}}
	tr.r.PersonalGate = (&gateHook{}).gate
	if !tr.personalKeepsInNode(script, opts) {
		t.Fatal("held run_script without ptcPrepare's answer: the session is Node's, so is the call")
	}
	tr.p.NativeTools.RunScript.PTC = &nodebridge.TurnNativePTC{}
	if tr.personalKeepsInNode(script, opts) || !tr.personalKeepsInNode(task, opts) {
		t.Fatal("held run_script with Go's session: Go's; Task still Node's")
	}
	t.Setenv("ALMA_NODE_PERSONAL_RUN_SCRIPT", "1")
	if !tr.personalKeepsInNode(script, opts) {
		t.Fatal("the switch leaves it to Node")
	}
	tr.p.PersonalGate = nil
	if tr.personalKeepsInNode(task, opts) {
		t.Fatal("no personalGate: the old rules (nativeTools) decide")
	}
}
