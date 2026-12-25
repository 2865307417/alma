package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/ai/jsjson"
	"github.com/yetone/alma/server-go/internal/genreg"
	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/proxy"
	"github.com/yetone/alma/server-go/internal/router"
	"github.com/yetone/alma/server-go/internal/threads"
	"github.com/yetone/alma/server-go/internal/turns"
)

// goLiveRunner is a turn runner that streams one subagent of thread t1.
type goLiveRunner struct{ *turns.Runner }

func (goLiveRunner) HasLiveSubagents(id string) bool { return id == "t1" }
func (goLiveRunner) LiveSubagentSnapshots(id string) []any {
	if id != "t1" {
		return []any{}
	}
	return []any{jsjson.Obj("context", jsjson.Obj("threadId", "t1", "subagentMessageId", "go-1"), "lastSeq", 7.0, "message", jsjson.Obj("id", "go-1"))}
}

// TestSubagentsLiveWithNodeUp: with Node up, the list still has the runs Go
// streams. Node knows only its own, so a client that opened the chat midway
// was told that nothing ran (Discord: tangcuyu).
func TestSubagentsLiveWithNodeUp(t *testing.T) {
	goRun := `{"context":{"threadId":"t1","subagentMessageId":"go-1"},"lastSeq":7,"message":{"id":"go-1"}}`
	nodeRun := `{"context":{"threadId":"t1","subagentMessageId":"node-1"},"lastSeq":3,"message":{"id":"node-1"}}`
	stale := `{"context":{"threadId":"t1","subagentMessageId":"go-1"},"lastSeq":1,"message":{"id":"go-1"}}`
	answer, code := "[]", 200
	var asked []string
	node := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.URL.Path+" enc="+r.Header.Get("Accept-Encoding")+" auth="+r.Header.Get("Authorization"))
		w.WriteHeader(code)
		fmt.Fprint(w, answer)
	}))
	defer node.Close()

	s, _ := watchServer(t, t.TempDir())
	svc := threads.New(func() string { return "" }, "", nil, nil, nil)
	svc.EnableControls(&threads.Controls{Gen: &genreg.Registry{}})
	svc.Turns = goLiveRunner{&turns.Runner{}}
	s.Threads = svc
	s.Proxy = proxy.New(func() string { return strings.TrimPrefix(node.URL, "http://") }, nil)
	r := router.New("")
	r.Handle(http.MethodGet, "/api/threads/:threadId/subagents/live", "", false, s.subagentsLiveIdle)
	get := func(id string) string {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/threads/"+id+"/subagents/live", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		req.Header.Set("Authorization", "Bearer x")
		w := httptest.NewRecorder()
		if err := r.Lookup(req).Handler(w, req, nil, false); errors.Is(err, httpx.ErrDefer) {
			return "defer"
		} else if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(w.Body.String())
	}
	if got := get("t1"); got != "["+goRun+"]" || len(asked) != 0 {
		t.Fatalf("Node asleep: %s, asked %q", got, asked)
	}
	s.Child.Demand("test")
	if got := get("t2"); got != "defer" || len(asked) != 0 {
		t.Fatalf("no run of Go's: %s, asked %q", got, asked)
	}
	for _, c := range []struct {
		name, answer string
		code         int
		want         string
	}{
		{"Node has none", "[]", 200, "[" + goRun + "]"},
		{"Node has another", "[" + nodeRun + "]", 200, "[" + goRun + "," + nodeRun + "]"},
		{"Node lists the same run", "[" + stale + "," + nodeRun + "]", 200, "[" + goRun + "," + nodeRun + "]"},
		{"Node fails", `{"error":"x"}`, 500, "[" + goRun + "]"},
		{"not a list", `{"error":"x"}`, 200, "[" + goRun + "]"},
	} {
		answer, code = c.answer, c.code
		if got := get("t1"); got != c.want {
			t.Errorf("%s:\n got  %s\n want %s", c.name, got, c.want)
		}
	}
	if len(asked) != 5 || asked[0] != "/api/threads/t1/subagents/live enc= auth=Bearer x" {
		t.Errorf("asked %q", asked)
	}

	// A Node that is still starting does not hold up what Go knows.
	s.Proxy = proxy.New(func() string { return "" }, func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() })
	old := nodeLiveWait
	nodeLiveWait = 30 * time.Millisecond
	defer func() { nodeLiveWait = old }()
	if got := get("t1"); got != "["+goRun+"]" {
		t.Errorf("Node starting: %s", got)
	}
}
