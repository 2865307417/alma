package toolgen

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/ai"
	"github.com/yetone/alma/server-go/internal/providers"
	"github.com/yetone/alma/server-go/internal/routetest"
)

const schema = `CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, models TEXT NOT NULL DEFAULT '[]', available_models TEXT NOT NULL DEFAULT '[]', api_key TEXT NOT NULL, base_url TEXT, api_version TEXT, is_response_api INTEGER, use_max_completion_tokens INTEGER, custom_headers TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE app_settings (id TEXT PRIMARY KEY, settings_data TEXT NOT NULL);
CREATE TABLE aux_usage_records (id TEXT PRIMARY KEY, purpose TEXT NOT NULL, model TEXT, provider_id TEXT, thread_id TEXT, date TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_write_input_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, timestamp TEXT NOT NULL, created_at TEXT NOT NULL);`

type seen struct {
	path, body, ua, auth, xkey, beta, custom, session string
}

func upstream(t *testing.T, answer func(path, body string) (ctype, out string, status int)) (*httptest.Server, *seen) {
	t.Helper()
	s := &seen{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet { // what kind of model server is this?
			w.WriteHeader(404)
			return
		}
		b, _ := io.ReadAll(r.Body)
		*s = seen{r.URL.Path, string(b), r.Header.Get("User-Agent"), r.Header.Get("Authorization"), r.Header.Get("X-Api-Key"), r.Header.Get("Anthropic-Beta"), r.Header.Get("X-Custom"), r.Header.Get("X-Session-Id")}
		ct, out, st := answer(r.URL.Path, string(b))
		w.Header().Set("Content-Type", ct)
		w.WriteHeader(st)
		_, _ = io.WriteString(w, out)
	}))
	t.Cleanup(srv.Close)
	return srv, s
}

func newService(t *testing.T) (*Service, *sql.DB) {
	db := routetest.DB(t, schema)
	dbf := func() *sql.DB { return db }
	return &Service{
		DB:       dbf,
		Net:      &providers.Streamer{DB: dbf},
		Now:      func() time.Time { return time.UnixMilli(1767225600000) },
		Internal: ai.Internal{RetrySleep: func(context.Context, time.Duration) error { return nil }},
	}, db
}

func add(t *testing.T, db *sql.DB, id, typ, key string, base, headers any, extra string) {
	t.Helper()
	q := `INSERT INTO providers (id, name, type, api_key, base_url, custom_headers, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'c', 'u')`
	if _, err := db.Exec(q, id, "Name-"+id, typ, key, base, headers); err != nil {
		t.Fatal(err)
	}
	if extra != "" {
		if _, err := db.Exec(`UPDATE providers SET `+extra+` WHERE id = ?`, id); err != nil {
			t.Fatal(err)
		}
	}
}

const chatOK = `{"id":"c1","object":"chat.completion","created":1,"model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"  rewritten  "},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10,"prompt_tokens_details":{"cached_tokens":2}}}`

func auxRows(t *testing.T, db *sql.DB) []string {
	t.Helper()
	rows, err := db.Query(`SELECT purpose || '|' || model || '|' || ifnull(provider_id,'∅') || '|' || ifnull(thread_id,'∅') || '|' || date || '|' || input_tokens || '|' || output_tokens || '|' || cached_input_tokens || '|' || total_tokens || '|' || timestamp, id FROM aux_usage_records ORDER BY rowid`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s, id string
		_ = rows.Scan(&s, &id)
		if !strings.HasPrefix(id, "aux_mjuohs00_") || len(id) != len("aux_mjuohs00_")+8 {
			t.Fatal("id", id)
		}
		out = append(out, s)
	}
	return out
}

func TestCustomText(t *testing.T) {
	srv, got := upstream(t, func(string, string) (string, string, int) { return "application/json", chatOK, 200 })
	s, db := newService(t)
	add(t, db, "c", "custom", "sk", srv.URL+"/v1", `{"X-Custom":"yes","User-Agent":"MyUA/1"}`, "use_max_completion_tokens = 1")
	text, ok, err := s.Text(context.Background(), "c", "m", "SYS", "find cats", Usage{})
	if err != nil || !ok || text != "  rewritten  " {
		t.Fatal(text, ok, err)
	}
	if got.path != "/v1/chat/completions" || got.auth != "Bearer sk" || got.custom != "yes" || got.ua != "MyUA/1" {
		t.Fatalf("%+v", got)
	}
	if got.body != `{"model":"m","messages":[{"role":"system","content":"SYS"},{"role":"user","content":"find cats"}]}` {
		t.Fatal(got.body)
	}
	if r := auxRows(t, db); len(r) != 1 || r[0] != "tool|c:m|c|∅|2026-01-01|7|3|2|10|2026-01-01T00:00:00.000Z" {
		t.Fatal(r)
	}
	thread := "th1"
	if _, _, err := s.Text(context.Background(), "c", "m", "SYS", "x", Usage{Purpose: "vision", ThreadID: &thread}); err != nil {
		t.Fatal(err)
	}
	if r := auxRows(t, db); len(r) != 2 || !strings.HasPrefix(r[1], "vision|c:m|c|th1|") {
		t.Fatal(r)
	}
	if _, _, err := s.Text(context.Background(), "c", "m", "SYS", "x", Usage{Off: true}); err != nil {
		t.Fatal(err)
	}
	if r := auxRows(t, db); len(r) != 2 {
		t.Fatal(r)
	}
}

// usage-tracking's makeTransformParams: the caller's threadId, else the
// context's session (runInLlmSession), names the call's chat; a caller's own
// x-session-id stays; a call with neither sends none.
func TestSessionHeader(t *testing.T) {
	srv, got := upstream(t, func(string, string) (string, string, int) { return "application/json", chatOK, 200 })
	s, db := newService(t)
	add(t, db, "c", "custom", "sk", srv.URL+"/v1", nil, "")
	if _, _, err := s.Text(WithSession(context.Background(), "thread-9"), "c", "m", "", "x", Usage{}); err != nil || got.session != "thread-9" {
		t.Fatal(got.session, err)
	}
	own := "thread-own"
	if _, _, err := s.Text(WithSession(context.Background(), "thread-9"), "c", "m", "", "x", Usage{ThreadID: &own}); err != nil || got.session != "thread-own" {
		t.Fatal(got.session, err)
	}
	if _, _, err := s.TextHeaders(WithSession(context.Background(), "thread-9"), "c", "m", "", "x", map[string]string{"X-Session-ID": "mine"}, Usage{}); err != nil || got.session != "mine" {
		t.Fatal(got.session, err)
	}
	if _, _, err := s.Text(context.Background(), "c", "m", "", "x", Usage{}); err != nil || got.session != "" {
		t.Fatal(got.session, err)
	}
}

func TestNullAndNode(t *testing.T) {
	s, db := newService(t)
	ctx := context.Background()
	if _, ok, err := s.Text(ctx, "none", "m", "", "q", Usage{}); ok || err != nil {
		t.Fatal(ok, err)
	}
	add(t, db, "off", "openai", "k", nil, nil, "enabled = 0")
	if _, ok, err := s.Text(ctx, "off", "m", "", "q", Usage{}); ok || err != nil {
		t.Fatal(ok, err)
	}
	add(t, db, "g", "odd-type", "k", nil, nil, "")
	add(t, db, "nb", "custom", "k", nil, nil, "")
	add(t, db, "hd", "custom", "k", "http://127.0.0.1:1/v1", `{"bad name":"x"}`, "")
	add(t, db, "arr", "custom", "k", "http://127.0.0.1:1/v1", `["x"]`, "")
	add(t, db, "pm", "custom", "k", "http://127.0.0.1:1/v1", nil, `available_models = '[{"id":"m","extraBody":"{\"a\":1}"}]'`)
	add(t, db, "badjson", "custom", "k", "http://127.0.0.1:1/v1", nil, `available_models = 'nope'`)
	add(t, db, "url", "openai", "k", "ftp://x", nil, "")
	for _, id := range []string{"plugin:x", "g", "nb", "hd", "arr", "pm", "badjson", "url"} {
		if _, _, err := s.Text(ctx, id, "m", "", "q", Usage{}); !errors.Is(err, ErrNode) {
			t.Fatal(id, err)
		}
	}
	if r := auxRows(t, db); len(r) != 0 {
		t.Fatal(r)
	}
	// Another model's override does not matter.
	srv, _ := upstream(t, func(string, string) (string, string, int) { return "application/json", chatOK, 200 })
	add(t, db, "pm2", "custom", "k", srv.URL, `not json`, `available_models = '[{"id":"other","extraBody":"{}"},5]'`)
	if text, ok, err := s.Text(ctx, "pm2", "m", "", "q", Usage{}); err != nil || !ok || text != "  rewritten  " {
		t.Fatal(text, ok, err)
	}
}

func TestOpenAIAnthropicCompat(t *testing.T) {
	srv, got := upstream(t, func(path, _ string) (string, string, int) {
		switch {
		case strings.HasSuffix(path, "/responses"):
			return "application/json", `{"id":"r","created_at":1,"model":"m","output":[{"type":"message","id":"msg","role":"assistant","content":[{"type":"output_text","text":"oa","annotations":[]}]}],"usage":{"input_tokens":4,"output_tokens":1}}`, 200
		case strings.HasSuffix(path, "/messages"):
			return "application/json", `{"id":"m1","type":"message","role":"assistant","model":"c","content":[{"type":"text","text":"an"}],"stop_reason":"end_turn","usage":{"input_tokens":5,"output_tokens":1}}`, 200
		}
		return "application/json", chatOK, 200
	})
	s, db := newService(t)
	ctx := context.Background()
	add(t, db, "oa", "openai", "sk", srv.URL+"/v1", nil, "")
	add(t, db, "an", "anthropic", "ak", srv.URL+"/v1", nil, "")
	add(t, db, "ki", "kimi-coding-plan", "kk", srv.URL+"/v1", nil, "")
	add(t, db, "ol", "ollama", "", srv.URL+"/v1", nil, "")
	if text, _, err := s.Text(ctx, "oa", "gpt-x", "S", "q", Usage{}); err != nil || text != "oa" || got.path != "/v1/responses" || got.auth != "Bearer sk" {
		t.Fatalf("%v %q %+v", err, text, got)
	}
	if text, _, err := s.Text(ctx, "an", "claude", "S", "q", Usage{}); err != nil || text != "an" || got.xkey != "ak" || got.beta != "" {
		t.Fatalf("%v %q %+v", err, text, got)
	}
	if text, _, err := s.Text(ctx, "ki", "k2", "S", "q", Usage{}); err != nil || text != "an" || got.beta != kimiBeta {
		t.Fatalf("%v %q %+v", err, text, got)
	}
	if _, _, err := s.Text(ctx, "ol", "llama", "S", "q", Usage{}); err != nil || got.auth != "Bearer ollama" || got.path != "/v1/chat/completions" {
		t.Fatalf("%v %+v", err, got)
	}
	if r := auxRows(t, db); len(r) != 4 || !strings.HasPrefix(r[0], "tool|oa:gpt-x|oa|∅|2026-01-01|4|1|") {
		t.Fatal(r)
	}
}

func TestStreamingFallback(t *testing.T) {
	sse := "data: {\"id\":\"x\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"he\"}}]}\n\n" +
		"data: null\n\n" +
		"data: {\"id\":\"x\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"llo\"},\"finish_reason\":\"stop\"}]}\n\n" +
		"data: {\"id\":\"x\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"m\",\"usage\":{\"prompt_tokens\":9,\"completion_tokens\":2,\"total_tokens\":11}}\n\n" +
		"data: [DONE]\n\n"
	var bodies []string
	srv, _ := upstream(t, func(_, body string) (string, string, int) {
		bodies = append(bodies, body)
		if strings.Contains(body, `"stream_options"`) && len(bodies) == 2 {
			return "application/json", `{"error":{"message":"Unknown field stream_options"}}`, 400
		}
		return "text/event-stream", sse, 200
	})
	s, db := newService(t)
	add(t, db, "c", "custom", "k", srv.URL, nil, "")
	text, ok, err := s.Text(context.Background(), "c", "m", "S", "q", Usage{})
	if err != nil || !ok || text != "hello" {
		t.Fatal(text, ok, err)
	}
	// generate (SSE answer), stream with stream_options (rejected), stream without.
	if len(bodies) != 3 || strings.Contains(bodies[0], `"stream"`) || !strings.Contains(bodies[1], `"stream_options":{"include_usage":true}`) || strings.Contains(bodies[2], "stream_options") {
		t.Fatal(bodies)
	}
	if r := auxRows(t, db); len(r) != 1 || !strings.HasPrefix(r[0], "tool|c:m|c|∅|2026-01-01|9|2|0|11|") {
		t.Fatal(r)
	}
}

func TestErrorsAreErrors(t *testing.T) {
	srv, _ := upstream(t, func(string, string) (string, string, int) {
		return "application/json", `{"error":{"message":"bad key"}}`, 401
	})
	s, db := newService(t)
	add(t, db, "c", "custom", "k", srv.URL, nil, "")
	if _, ok, err := s.Text(context.Background(), "c", "m", "S", "q", Usage{}); err == nil || !ok || errors.Is(err, ErrNode) {
		t.Fatal(ok, err)
	}
	// Zero usage: no row.
	srv2, _ := upstream(t, func(string, string) (string, string, int) {
		return "application/json", `{"id":"c1","object":"chat.completion","created":1,"model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"x"},"finish_reason":"stop"}]}`, 200
	})
	add(t, db, "z", "custom", "k", srv2.URL, nil, "")
	if text, _, err := s.Text(context.Background(), "z", "m", "S", "q", Usage{}); err != nil || text != "x" {
		t.Fatal(text, err)
	}
	if r := auxRows(t, db); len(r) != 0 {
		t.Fatal(r)
	}
}

// usage-tracking.ts makeTransformParams over the wire: x-session-id is the
// caller's threadId, else the turn's session; a header of that name is
// kept; an untracked model (Usage.Off) sends none.
func TestSessionHeaderWire(t *testing.T) {
	var sid []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet { // what kind of model server is this?
			w.WriteHeader(404)
			return
		}
		sid = append(sid, r.Header.Get("X-Session-Id"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, chatOK)
	}))
	t.Cleanup(srv.Close)
	s, db := newService(t)
	add(t, db, "c", "custom", "sk", srv.URL+"/v1", nil, "")
	bg := context.Background()
	thread := "th1"
	calls := []func() error{
		func() error { _, _, err := s.Text(bg, "c", "m", "S", "x", Usage{}); return err },
		func() error { _, _, err := s.Text(WithSession(bg, "turn-1"), "c", "m", "S", "x", Usage{}); return err },
		func() error {
			_, _, err := s.Text(WithSession(bg, "turn-1"), "c", "m", "S", "x", Usage{ThreadID: &thread})
			return err
		},
		func() error {
			_, _, err := s.TextHeaders(WithSession(bg, "turn-1"), "c", "m", "S", "x", map[string]string{"X-Session-ID": "mine"}, Usage{})
			return err
		},
		func() error {
			_, _, err := s.Text(WithSession(bg, "turn-1"), "c", "m", "S", "x", Usage{Off: true})
			return err
		},
	}
	for i, c := range calls {
		if err := c(); err != nil {
			t.Fatal(i, err)
		}
	}
	if got := strings.Join(sid, ","); got != ",turn-1,th1,mine," {
		t.Fatal(got)
	}
}
