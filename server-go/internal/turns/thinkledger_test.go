package turns

import (
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

func TestThinkingLedger(t *testing.T) {
	l := newThinkingLedger()
	l.record("a", "h1")
	if l.isStale("a", "h1") || !l.isStale("a", "h2") || l.isStale("b", "h1") {
		t.Fatal("record/isStale")
	}
	l.invalidate([]string{"b"})
	if !l.isStale("b", "h1") {
		t.Fatal("invalidate")
	}
	if got := jsonx.MarshalString(l.entries([]string{"a", "b", "c"})); got != `{"invalid":["b"],"recorded":{"a":"h1"}}` {
		t.Fatalf("entries = %s", got)
	}
	if got := jsonx.MarshalString(l.entries(nil)); got != `{"invalid":[],"recorded":{}}` {
		t.Fatalf("empty entries = %s", got)
	}
	// LRU: re-recording moves a key last; the oldest goes past the limit.
	l = newThinkingLedger()
	for i := 0; i < thinkingLedgerLimit; i++ {
		l.record(strconv.Itoa(i), "h")
	}
	l.record("0", "h") // 0 is now newest
	l.record("x", "h")
	if _, ok := l.recorded["1"]; ok {
		t.Fatal("oldest not evicted")
	}
	if _, ok := l.recorded["0"]; !ok || len(l.recorded) != thinkingLedgerLimit || len(l.order) != thinkingLedgerLimit {
		t.Fatal("re-record did not refresh")
	}
}

func TestServeThinkingLedger(t *testing.T) {
	goThinkingLedger.record("sig-serve", "hh")
	w := httptest.NewRecorder()
	ServeThinkingLedger(w, httptest.NewRequest("POST", ThinkingLedgerPath, strings.NewReader(`{"signatures":["sig-serve","nope",1]}`)))
	if got := w.Body.String(); got != `{"invalid":[],"recorded":{"sig-serve":"hh"}}` {
		t.Fatalf("got %s", got)
	}
}

func TestStreamRejection(t *testing.T) {
	for _, c := range []struct {
		msg  string
		want float64
	}{
		{"prompt is too long: 50000 tokens > 40000 maximum", 50000},
		{"This model's maximum context length is 8192 tokens. However, you requested 12,345 tokens", 12345},
		{"input 1,101,392 tokens exceeds the context window", 1101392},
		{"Your input exceeds the context window of this model (200000)", 200000},
		{"request (17545 tokens) exceeds the available context size (4096 tokens), try increasing it", 17545},
		{"context window exceeded", 0},
		{"rate limited: 50000 tokens > 40000", 0},
		{"Prompt Is Too Long: 999 tokens > 1", 0},
	} {
		if got := streamRejection(c.msg); got != c.want {
			t.Errorf("%q: got %v want %v", c.msg, got, c.want)
		}
	}
}

func TestThinkingLedgerChildEnv(t *testing.T) {
	env := ThinkingLedgerChildEnv([]string{"A=1", ThinkingLedgerEnv + "=old"}, true, "http://x")
	if strings.Join(env, ",") != "A=1,"+ThinkingLedgerEnv+"=http://x" {
		t.Fatalf("on: %v", env)
	}
	t.Setenv("ALMA_NODE_GEN_TRACE", "1")
	if env := ThinkingLedgerChildEnv([]string{"A=1"}, true, "http://x"); strings.Join(env, ",") != "A=1" {
		t.Fatalf("kill switch: %v", env)
	}
	t.Setenv("ALMA_NODE_GEN_TRACE", "")
	if env := ThinkingLedgerChildEnv([]string{"A=1"}, false, "http://x"); strings.Join(env, ",") != "A=1" {
		t.Fatalf("no go turns: %v", env)
	}
}
