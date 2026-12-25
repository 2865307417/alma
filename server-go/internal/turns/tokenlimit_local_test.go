package turns

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/yetone/alma/server-go/ai/provider"
	"github.com/yetone/alma/server-go/internal/nodebridge"
)

func TestG281TokenLimitNarrow(t *testing.T) {
	for _, tc := range []struct {
		e    *nodebridge.TurnError
		want bool
	}{
		{&nodebridge.TurnError{Message: "prompt is too long: 250000 tokens > 200000 maximum"}, true},
		{&nodebridge.TurnError{Message: "Bad Request", ResponseBody: `{"error":{"code":"context_length_exceeded"}}`}, true},
		{&nodebridge.TurnError{Message: "retry failed", LastError: &nodebridge.TurnError{Message: "Request too large for model"}}, true},
		{&nodebridge.TurnError{Message: "outer", Cause: &nodebridge.TurnError{Message: "x", Cause: &nodebridge.TurnError{Message: "input_too_long"}}}, true},
		{&nodebridge.TurnError{Value: json.RawMessage(`{"type":"error","error":{"message":"maximum context length is 8192"}}`)}, true},
		{&nodebridge.TurnError{Message: "Prompt exceeds max length · HTTP 400 · 1261", StatusCode: 400}, true},
		{&nodebridge.TurnError{Message: "Bad Request", StatusCode: 400, ResponseBody: `{"error":{"code":"1261","message":"Prompt exceeds max length"}}`}, true},
		{&nodebridge.TurnError{Message: "request exceeds the maximum context length"}, true},
		{&nodebridge.TurnError{Message: "request (17545 tokens) exceeds the available context size (4096 tokens), try increasing it", StatusCode: 400}, true},
		{&nodebridge.TurnError{Message: "invalid api key", StatusCode: 401}, false},
		// Only the error's own text: the original error is not read.
		{&nodebridge.TurnError{Message: "boom", OriginalError: &nodebridge.TurnError{Message: "token limit"}}, false},
	} {
		if got := isTokenLimitNarrow(tc.e); got != tc.want {
			t.Errorf("%+v: %v", tc.e, got)
		}
	}
}

func TestTokenLimitErrDetection(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want bool
	}{
		{"plain message", fmt.Errorf("Prompt exceeds max length · HTTP 400 · 1261"), true},
		{"api response body", &provider.APICallError{StatusCode: 400, Message: "Bad Request", ResponseBody: `{"error":{"code":"1261","message":"Prompt exceeds max length"}}`}, true},
		{"wrapped api error", fmt.Errorf("summary failed: %w", &provider.APICallError{StatusCode: 400, Message: "Bad Request", ResponseBody: `{"error":{"code":"context_length_exceeded"}}`}), true},
		{"summary error from node", &nodebridge.SummaryError{IsError: true, Message: "prompt exceeds the max length"}, true},
		{"timeout error", fmt.Errorf("context deadline exceeded"), false},
		{"http 500", &provider.APICallError{StatusCode: 500, IsRetryable: true, Message: "Internal Server Error"}, false},
	} {
		if got := isTokenLimitErr(tc.err); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestG281OpaqueRejection(t *testing.T) {
	for _, tc := range []struct {
		e    *nodebridge.TurnError
		want bool
	}{
		{&nodebridge.TurnError{Message: "Bad Request", StatusCode: 400}, true},
		{&nodebridge.TurnError{Message: "", StatusCode: 400}, true},
		{&nodebridge.TurnError{Message: "400 Bad Request.", StatusCode: 400}, true},
		{&nodebridge.TurnError{Message: "Bad Request", StatusCode: 400, ResponseBody: `{"error":"bad tool"}`}, false},
		{&nodebridge.TurnError{Message: "anything", StatusCode: 413}, true},
		{&nodebridge.TurnError{Message: "Payload Too Large"}, true},
		{&nodebridge.TurnError{Message: "wrapped", LastError: &nodebridge.TurnError{Message: "Bad Request", StatusCode: 400}}, true},
		{&nodebridge.TurnError{Message: "wrapped", OriginalError: &nodebridge.TurnError{StatusCode: 413}}, true},
		{&nodebridge.TurnError{Message: "Bad Request", StatusCode: 401}, false},
		{&nodebridge.TurnError{Value: json.RawMessage(`{"statusCode":413}`)}, true},
	} {
		if got := isOpaqueRejection(tc.e); got != tc.want {
			t.Errorf("%+v: %v", tc.e, got)
		}
	}
}

func TestG281Describe(t *testing.T) {
	off := false
	got := describeContextOverflow(u16("prompt is too long"), "anthropic:claude-x", 250000, nil, false).String()
	want := "Your message is too large for claude-x's context window (about 250,000 tokens). Automatic compaction could not shrink it enough." +
		" Shorten or split the pasted content, start a new thread, or switch to a model with a larger context window.\n\nDetails: prompt is too long"
	if got != want {
		t.Fatalf("%q", got)
	}
	got = describeContextOverflow(u16("  "), "", 0, &off, true).String()
	want = "The provider refused the request without giving a reason; at that size it is most likely too large for the model's context window." +
		" Automatic context compaction is turned off. Shorten or split the pasted content, start a new thread, or switch to a model with a larger context window."
	if got != want {
		t.Fatalf("%q", got)
	}
}

// g281Messages: an old turn far larger than the four recent ones.
func g281Messages() json.RawMessage {
	pad := strings.Repeat(" filler", 3000)
	msgs := []string{
		`{"id":"u0","role":"user","parts":[{"type":"text","text":"q0` + pad + `"}]}`,
		`{"id":"a0","role":"assistant","parts":[{"type":"text","text":"r0` + pad + `"}]}`,
	}
	for i := 1; i <= 4; i++ {
		msgs = append(msgs,
			fmt.Sprintf(`{"id":"u%d","role":"user","parts":[{"type":"text","text":"q%d"}]}`, i, i),
			fmt.Sprintf(`{"id":"a%d","role":"assistant","parts":[{"type":"text","text":"r%d"}]}`, i, i))
	}
	return json.RawMessage("[" + strings.Join(msgs, ",") + "]")
}

type g281Rig struct {
	*localRetryRig
	persisted []string
	summaries int
}

// g281Turn is a Node-less turn ready for the recovery: a temp DB with the
// thread's active path, a fake summary call and fake persistence.
func g281Turn(t *testing.T, settings string) *g281Rig {
	t.Helper()
	rig := &g281Rig{localRetryRig: localRetryTurn(t)}
	tr := rig.tr
	db := tr.r.DB()
	mustExec := func(db *sql.DB, q string, args ...any) {
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	mustExec(db, `CREATE TABLE chat_threads (id TEXT PRIMARY KEY, metadata TEXT)`)
	mustExec(db, `INSERT INTO chat_threads (id, metadata) VALUES ('th', ?)`,
		`{"activePath":["th--u0","th--a0","th--u1","th--a1","th--u2","th--a2","th--u3","th--a3","th--u4","th--a4"]}`)
	cw := 20000.0
	tr.p.ContextWindow = &cw
	tr.p.AutoCompactSettings = json.RawMessage(settings)
	tr.p.UIMessagesForCompaction = g281Messages()
	tr.summaryModel = &TurnStartSummaryModel{ProviderID: "p", ModelID: "sum", Node: "s1"}
	tr.tokenRecovery = &recoveryPrep{system: "sys", overhead: 100}
	tr.r.NodeSummary = func(context.Context, string, string, string, string, string) (string, error) {
		rig.summaries++
		return "## summary", nil
	}
	tr.r.PersistCompaction = func(_ context.Context, _ *sql.DB, body []byte) ([]string, error) {
		rig.persisted = append(rig.persisted, string(body))
		return nil, nil
	}
	tr.r.PresendPersisted = func(context.Context, string, string, []string, []string) {}
	t.Setenv("ALMA_NODE_COMPACT", "")
	t.Setenv("ALMA_NODE_COMPACT_CALLBACK", "")
	return rig
}

// TestG281Compacts: a token-limit error compacts the turn's messages once
// (persisted, broadcast) and retries after 500 ms with the attempt marked.
func TestG281Compacts(t *testing.T) {
	rig := g281Turn(t, `{"enabled":true,"keepRecentMessages":4}`)
	buf := captureLog(t)
	resp := rig.finish(&nodebridge.TurnError{Name: "Error", Message: "prompt is too long: 250000 tokens > 200000 maximum", StatusCode: 400})
	if resp.EndState != "" || len(resp.GenerationError) > 0 {
		t.Fatal("a retry ends nothing", resp, buf.String())
	}
	plan := rig.tr.localRetry
	if plan == nil || !plan.next.TokenLimitTried || plan.wait != tokenLimitRetryDelay || plan.next.Attempt != 0 {
		t.Fatalf("plan %+v\n%s", plan, buf.String())
	}
	if rig.summaries == 0 || len(rig.persisted) != 1 || !strings.Contains(rig.persisted[0], `isCompactionIndicator`) || !strings.Contains(rig.persisted[0], `"id":"th--u0"`) {
		t.Fatal(rig.summaries, rig.persisted)
	}
	if got := rig.th.types(); !strings.HasSuffix(got, "context_compaction_started,context_compacted,context_usage_update") {
		t.Fatal(got)
	}
	for _, want := range []string{"[TokenLimit] Detected token limit error, throwing for retry with compaction",
		"[TokenLimit] Attempting automatic compaction before retry...", "[TokenLimit] Compaction successful, retrying with"} {
		if !strings.Contains(buf.String(), want) {
			t.Fatal(want, buf.String())
		}
	}

	// A second overflow in the same send: the plain error, no compaction.
	rig2 := g281Turn(t, `{"enabled":true}`)
	rig2.tr.retryState = nodebridge.TurnRetryState{TokenLimitTried: true}
	rig2.tr.p.GoEntered = &nodebridge.TurnEnteredFacts{Model: "p:m", Source: "cron", HasSource: true}
	resp = rig2.finish(&nodebridge.TurnError{Name: "Error", Message: "prompt is too long: 250000 tokens > 200000 maximum", StatusCode: 400})
	if rig2.tr.localRetry != nil || resp.EndState != "local:tu" || rig2.summaries != 0 || !rig2.tr.localNoticeLate || rig2.tr.localNotice == nil {
		t.Fatal("ended", resp)
	}
	g := string(resp.GenerationError)
	if !strings.HasPrefix(g, `{"threadId":"th","model":"p:m","error":"Your message is too large for m's context window (about 250,000 tokens). Automatic compaction could not shrink it enough.`) ||
		!strings.Contains(g, `"source":"cron"`) || strings.Contains(g, "providerId") {
		t.Fatal(g)
	}
}

// TestG281NotRecovered: compaction off ends with its plain error; the kill
// switch and a non-token-limit error end as before.
func TestG281NotRecovered(t *testing.T) {
	rig := g281Turn(t, `{"enabled":false}`)
	resp := rig.finish(&nodebridge.TurnError{Name: "Error", Message: "context_length_exceeded", StatusCode: 400})
	if rig.tr.localRetry != nil || resp.EndState != "local:tu" || !strings.Contains(string(resp.GenerationError), "Automatic context compaction is turned off.") {
		t.Fatal(string(resp.GenerationError))
	}
	if strings.Contains(rig.th.types(), "context_compact") {
		t.Fatal(rig.th.types())
	}

	rig2 := g281Turn(t, `{"enabled":true}`)
	resp = rig2.finish(&nodebridge.TurnError{Name: "Error", Message: "invalid api key", StatusCode: 401})
	if rig2.summaries != 0 || strings.Contains(string(resp.GenerationError), "too large") {
		t.Fatal(string(resp.GenerationError))
	}

	t.Setenv("ALMA_NODE_LOCAL_TOKEN_LIMIT", "1")
	rig3 := g281Turn(t, `{"enabled":true}`)
	resp = rig3.finish(&nodebridge.TurnError{Name: "Error", Message: "context_length_exceeded", StatusCode: 400})
	if rig3.tr.localRetry != nil || rig3.summaries != 0 || strings.Contains(string(resp.GenerationError), "too large") {
		t.Fatal("kill switch", string(resp.GenerationError))
	}
}

// TestG281Opaque: an empty-body 400 of a large request is the context
// limit: recorded in context-limits.json before the compaction.
func TestG281Opaque(t *testing.T) {
	rig := g281Turn(t, `{"enabled":true}`)
	big := strings.Repeat(" filler", 60000)
	rig.tr.p.UIMessagesForCompaction = json.RawMessage(`[{"id":"u0","role":"user","parts":[{"type":"text","text":"` + big + `"}]},` +
		`{"id":"a0","role":"assistant","parts":[{"type":"text","text":"` + big + `"}]},` +
		`{"id":"u1","role":"user","parts":[{"type":"text","text":"q1"}]}]`)
	if n := rig.tr.opaqueOversizeTokens(&nodebridge.TurnError{Message: "Bad Request", StatusCode: 400}); n < opaqueRejectionMinTokens {
		t.Fatal(n)
	}
	small := g281Turn(t, `{"enabled":true}`)
	if small.tr.isTokenLimit(&nodebridge.TurnError{Message: "Bad Request", StatusCode: 400}) {
		t.Fatal("a small request's bare 400 is not the context limit")
	}
	buf := captureLog(t)
	rig.finish(&nodebridge.TurnError{Name: "Error", Message: "Bad Request", StatusCode: 400})
	if !strings.Contains(buf.String(), "refused a ~") || !strings.Contains(buf.String(), "treating it as the context limit") {
		t.Fatal(buf.String())
	}
}
