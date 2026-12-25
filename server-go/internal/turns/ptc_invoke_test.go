package turns

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"

	"github.com/yetone/alma/server-go/ai/jsjson"
	"github.com/yetone/alma/server-go/internal/nodebridge"
	"github.com/yetone/alma/server-go/internal/ptchost"
)

type ptcEvents struct {
	mu  sync.Mutex
	got []string
}

func (p *ptcEvents) Broadcast(_ context.Context, typ string, data any, _ []string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.got = append(p.got, typ+" "+jsjson.MarshalString(data))
	return nil
}
func (p *ptcEvents) Fence(context.Context) error { return nil }

// G3c step 4b: invokePtcTool for an inner Read/Glob/Grep the turn runs
// natively — the answer, the record and the ptc_inner_call events as Node
// makes them; anything else is left to Node.
func TestPtcInvokeNative(t *testing.T) {
	root := t.TempDir()
	os.WriteFile(filepath.Join(root, "a.txt"), []byte("hello\n"), 0o644)
	ev := &ptcEvents{}
	schema := `{"type":"object","properties":{"file_path":{"type":"string"},"offset":{"type":"number"},"limit":{"type":"number"}},"required":["file_path"]}`
	tr := &turn{r: &Runner{Threads: ev}, p: &nodebridge.TurnPrepareResponse{ThreadID: "th", TurnID: "tu",
		NativeTools: &nodebridge.TurnNativeTools{Root: root, TurnMCPDirect: nodebridge.TurnMCPDirect{TimeoutMs: 60000, LongTimeoutMs: 600000, MaxTimeoutMs: 600000}},
		Tools: []nodebridge.TurnTool{
			{Name: "Read", Type: "function", InputSchema: []byte(schema), Native: &nodebridge.TurnNativeTool{Kind: "Read"}},
			{Name: "Bash", Type: "function", InputSchema: []byte(`{}`), Native: &nodebridge.TurnNativeTool{Kind: "Bash"}},
		}}}
	c := ptchost.Context{ThreadID: "th", MessageID: "m", Source: "ptc-sandbox", ParentToolCallID: "tc", TurnID: "tu"}
	invoke := tr.ptcNative(c)
	ctx := context.Background()

	norm := func(s string) string {
		s = regexp.MustCompile(`ptc-Read-\d+-[0-9a-z]{6}`).ReplaceAllString(s, "ptc-Read-<ms>-<rand>")
		s = regexp.MustCompile(`"startedAt":"[^"]+"`).ReplaceAllString(s, `"startedAt":"<t>"`)
		return regexp.MustCompile(`"durationMs":\d+`).ReplaceAllString(s, `"durationMs":<d>`)
	}

	// Works, with a stringified number healed.
	ans, rec, ok := invoke(ctx, []byte(`{"name":"Read","args":{"file_path":"a.txt","offset":"1"},"session":"s","token":"x"}`))
	if !ok {
		t.Fatal("Read: left to Node")
	}
	if !strings.HasPrefix(string(ans), `{"result":`) {
		t.Errorf("answer = %s", ans)
	}
	wantRec := `{"name":"Read","ok":true,"durationMs":<d>,"args":"{\"file_path\":\"a.txt\",\"offset\":1}","resultPreview":`
	if got := norm(string(rec)); !strings.HasPrefix(got, wantRec) || !strings.Contains(got, `"resultTokens":`) {
		t.Errorf("record = %s", got)
	}
	ev.mu.Lock()
	if len(ev.got) != 2 ||
		norm(ev.got[0]) != `ptc_inner_call {"threadId":"th","parentToolCallId":"tc","call":{"id":"ptc-Read-<ms>-<rand>","name":"Read","args":"{\"file_path\":\"a.txt\",\"offset\":1}","status":"running","startedAt":"<t>"}}` ||
		!strings.HasPrefix(norm(ev.got[1]), `ptc_inner_call {"threadId":"th","parentToolCallId":"tc","call":{"id":"ptc-Read-<ms>-<rand>","name":"Read","status":"completed","durationMs":<d>,"resultTokens":`) {
		t.Errorf("events = %q", ev.got)
	}
	ev.got = nil
	ev.mu.Unlock()

	// The tool's own error.
	ans, rec, ok = invoke(ctx, []byte(`{"name":"Read","args":{"file_path":"missing.txt"}}`))
	if !ok || string(ans) != `{"error":"File does not exist.","isError":true}` ||
		norm(string(rec)) != `{"name":"Read","ok":false,"durationMs":<d>,"error":"File does not exist.","args":"{\"file_path\":\"missing.txt\"}"}` {
		t.Errorf("missing: ok=%v answer=%s record=%s", ok, ans, rec)
	}
	ev.mu.Lock()
	if len(ev.got) != 2 || norm(ev.got[1]) != `ptc_inner_call {"threadId":"th","parentToolCallId":"tc","call":{"id":"ptc-Read-<ms>-<rand>","name":"Read","status":"error","durationMs":<d>,"error":"File does not exist."}}` {
		t.Errorf("error events = %q", ev.got)
	}
	ev.got = nil
	ev.mu.Unlock()

	// Node's: a tool Go does not answer here, an unknown one, an image,
	// args that are not an object.
	for _, body := range []string{
		`{"name":"Bash","args":{"command":"ls"}}`,
		`{"name":"Nope","args":{}}`,
		`{"name":"Read","args":{"file_path":"a.png"}}`,
		`{"name":"Read","args":"{\"file_path\":\"a.txt\"}"}`,
	} {
		if _, _, ok := invoke(ctx, []byte(body)); ok {
			t.Errorf("%s: answered in Go", body)
		}
	}
	if len(ev.got) != 0 {
		t.Errorf("events for calls left to Node: %q", ev.got)
	}

	// No events without a parent tool call.
	c.ParentToolCallID = ""
	if _, _, ok := tr.ptcNative(c)(ctx, []byte(`{"name":"Read","args":{"file_path":"a.txt"}}`)); !ok || len(ev.got) != 0 {
		t.Errorf("no parent: ok=%v events=%q", ok, ev.got)
	}
}

func TestUIPreview(t *testing.T) {
	for _, c := range []struct {
		v    any
		max  int
		want string
	}{
		{"abc", 2, "ab…"},
		{jsjson.Obj("a", 1.0), 600, `{"a":1}`},
		{"a😀b", 2, "a…"}, // never half a pair
		{"😀b", 2, "😀…"},
	} {
		if s := uiPreview(c.v, c.max); s != c.want {
			t.Errorf("uiPreview(%v, %d) = %q, want %q", c.v, c.max, s, c.want)
		}
	}
}
