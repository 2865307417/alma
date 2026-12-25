package providers

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/ai"
	"github.com/yetone/alma/server-go/ai/openaicompat"
	"github.com/yetone/alma/server-go/ai/provider"
	"github.com/yetone/alma/server-go/internal/httpx"
)

// testRig is a rig whose TestModel calls the upstream as an
// OpenAI-compatible chat model and records what it was asked to build.
func testRig(t *testing.T) (*rig, *[]string) {
	t.Helper()
	r := newRig(t)
	var built []string
	r.svc.TestModel = func(providerID, modelID, typ, baseURL string) (provider.LanguageModel, error) {
		built = append(built, providerID+"|"+modelID+"|"+typ+"|"+baseURL)
		if modelID == "ct-unbuildable" {
			return nil, errors.New("no model")
		}
		return openaicompat.New(openaicompat.Settings{Name: "t", BaseURL: r.url + "/v1", APIKey: "k"}).ChatModel(modelID), nil
	}
	r.svc.TestInternal = ai.Internal{RetrySleep: func(context.Context, time.Duration) error { return nil }}
	tick := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	r.svc.Now = func() time.Time { tick = tick.Add(7 * time.Millisecond); return tick }
	return r, &built
}

func okCompletion(w http.ResponseWriter, req *http.Request) {
	io.ReadAll(req.Body)
	w.Header().Set("Content-Type", "application/json")
	w.Write([]byte(`{"id":"c1","object":"chat.completion","created":1,"model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"Hello!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}`))
}

func TestProviderTestRoute(t *testing.T) {
	r, built := testRig(t)
	var bodies []string
	r.up.handle = func(w http.ResponseWriter, req *http.Request) {
		b, _ := io.ReadAll(req.Body)
		bodies = append(bodies, string(b))
		if strings.Contains(string(b), `"model":"bad-model"`) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(400)
			w.Write([]byte(`{"error":{"message":"model not found","type":"invalid_request_error"}}`))
			return
		}
		okCompletion(w, req)
	}
	r.insert(t, map[string]any{"id": "c1", "type": "custom", "baseURL": r.url + "/v1", "models": `["first-model","second"]`})
	r.insert(t, map[string]any{"id": "nokey", "type": "custom", "baseURL": r.url, "apiKey": ""})
	r.insert(t, map[string]any{"id": "an", "type": "anthropic", "baseURL": nil})
	r.insert(t, map[string]any{"id": "oa", "type": "openai", "baseURL": ""})

	cases := []struct {
		id, body string
		code     int
		want     string
	}{
		{"missing", `{}`, 404, `{"error":"Provider not found"}`},
		{"nokey", `{}`, 400, `{"error":"API key is required"}`},
		{"c1", `{}`, 200, `{"success":true,"latencyMs":7,"modelId":"first-model"}`},
		{"c1", `{"modelId":"picked"}`, 200, `{"success":true,"latencyMs":7,"modelId":"picked"}`},
		{"c1", `{"modelId":""}`, 200, `{"success":true,"latencyMs":7,"modelId":"first-model"}`},
		{"c1", `{"modelId":"bad-model"}`, 200, `{"success":false,"error":"model not found","latencyMs":7,"modelId":"bad-model"}`},
		{"an", `{}`, 200, `{"success":true,"latencyMs":7,"modelId":"claude-3-5-haiku-latest"}`},
		{"oa", `{}`, 200, `{"success":true,"latencyMs":7,"modelId":"gpt-4o-mini"}`},
	}
	for _, c := range cases {
		w, err := r.do(t, "POST", "/api/providers/"+c.id+"/test", c.body)
		if err != nil {
			t.Fatalf("%s %s: %v", c.id, c.body, err)
		}
		if w.Code != c.code || strings.TrimSpace(w.Body.String()) != c.want {
			t.Errorf("%s %s: %d %s, want %d %s", c.id, c.body, w.Code, w.Body.String(), c.code, c.want)
		}
	}
	want := []string{"c1|first-model|custom|" + r.url + "/v1", "c1|picked|custom|" + r.url + "/v1", "c1|first-model|custom|" + r.url + "/v1",
		"c1|bad-model|custom|" + r.url + "/v1", "an|claude-3-5-haiku-latest|anthropic|", "oa|gpt-4o-mini|openai|"}
	if strings.Join(*built, "\n") != strings.Join(want, "\n") {
		t.Errorf("built:\n%s\nwant:\n%s", strings.Join(*built, "\n"), strings.Join(want, "\n"))
	}
	if len(bodies) == 0 || !strings.Contains(bodies[0], `"messages":[{"role":"user","content":"Hi"}]`) || !strings.Contains(bodies[0], `"max_tokens":16`) {
		t.Errorf("request body: %v", bodies)
	}
}

func TestProviderTestDefers(t *testing.T) {
	r, built := testRig(t)
	r.up.handle = okCompletion
	r.insert(t, map[string]any{"id": "acp", "type": "acp", "apiKey": ""})
	r.insert(t, map[string]any{"id": "cs", "type": "claude-subscription"})
	r.insert(t, map[string]any{"id": "nobase", "type": "custom", "baseURL": ""})
	r.insert(t, map[string]any{"id": "hdr", "type": "custom", "baseURL": r.url, "customHeaders": `{"X-A":"1","x-a":"2"}`})
	r.insert(t, map[string]any{"id": "hdr2", "type": "custom", "baseURL": r.url, "customHeaders": `["x"]`})
	r.insert(t, map[string]any{"id": "objmodel", "type": "custom", "baseURL": r.url, "models": `[{"id":"x"}]`})
	r.insert(t, map[string]any{"id": "ok", "type": "custom", "baseURL": r.url})

	cases := []struct{ id, body string }{
		{"plugin:x", `{}`},
		{"acp", `{}`},
		{"cs", `{}`},
		{"nobase", `{}`},
		{"hdr", `{}`},
		{"hdr2", `{}`},
		{"objmodel", `{}`},
		{"ok", `{"modelId":5}`},
		{"ok", `[]`},
		{"ok", ``},
		{"ok", `{"modelId":"ct-unbuildable"}`},
	}
	for _, c := range cases {
		w, err := r.do(t, "POST", "/api/providers/"+c.id+"/test", c.body)
		if !errors.Is(err, httpx.ErrDefer) {
			t.Errorf("%s %q: %v %d %s, want a defer", c.id, c.body, err, w.Code, w.Body.String())
		}
	}
	if len(*built) != 1 {
		t.Errorf("built %v, want only the unbuildable model", *built)
	}

	// A fractional proxy port: undici would reject it.
	if _, err := r.db.Exec(`insert into app_settings (id, settings_data) values ('default', '{"network":{"proxy":{"enabled":true,"host":"127.0.0.1","port":80.5}}}')`); err != nil {
		t.Fatal(err)
	}
	if _, err := r.do(t, "POST", "/api/providers/ok/test", `{}`); !errors.Is(err, httpx.ErrDefer) {
		t.Errorf("fractional proxy port: %v, want a defer", err)
	}
}

func TestCustomHeadersPortable(t *testing.T) {
	for raw, want := range map[any]bool{
		nil: true, "": true, "not json": true, "null": true, `{}`: true, `{"X-Key":"v"}`: true,
		`[]`: false, `"s"`: false, `{"X":1}`: false, `{"bad name":"v"}`: false, `{"X":"a\nb"}`: false,
		`{"__proto__":"v"}`: false, `{"A":"1","a":"2"}`: false, float64(3): false,
	} {
		if got := customHeadersPortable(raw); got != want {
			t.Errorf("%v: %v, want %v", raw, got, want)
		}
	}
}

// A request the fetch refuses to send (an unported URL, header or proxy
// setting) is Node's test, however the SDK wraps and retries it.
func TestProviderTestUnportedFetchDefers(t *testing.T) {
	r := newRig(t)
	r.svc.TestInternal = ai.Internal{RetrySleep: func(context.Context, time.Duration) error { return nil }}
	calls := 0
	r.svc.TestModel = func(providerID, modelID, typ, baseURL string) (provider.LanguageModel, error) {
		return openaicompat.New(openaicompat.Settings{Name: "t", BaseURL: r.url + "/v1", APIKey: "k",
			Fetch: func(*http.Request) (*http.Response, error) {
				calls++
				return nil, &errUnportedSDKFetch{errors.New("url")}
			}}).ChatModel(modelID), nil
	}
	r.insert(t, map[string]any{"id": "ok", "type": "custom", "baseURL": r.url})
	if _, err := r.do(t, "POST", "/api/providers/ok/test", `{}`); !errors.Is(err, httpx.ErrDefer) {
		t.Fatalf("%v, want a defer", err)
	}
	if calls == 0 {
		t.Fatal("fetch never called")
	}
}

// FetchFunc is a model call: no transport retries (the SDK has its own),
// so a 503 reaches the SDK after one request (X: @AnderLu29 — under
// networkFetch's 3 retries a slow model was asked four times a call).
func TestStreamerFetchFuncRetries(t *testing.T) {
	r := newRig(t)
	n := 0
	r.up.handle = func(w http.ResponseWriter, req *http.Request) {
		if req.Method == http.MethodGet { // what kind of model server is this?
			w.WriteHeader(404)
			return
		}
		io.ReadAll(req.Body)
		n++
		w.WriteHeader(503)
	}
	st := &Streamer{DB: func() *sql.DB { return r.db }, sleep: func(context.Context, time.Duration) {}}
	req, _ := http.NewRequest("POST", r.url+"/v1/x", strings.NewReader(`{}`))
	res, err := st.FetchFunc()(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 503 || n != 1 {
		t.Fatalf("status %d after %d requests, want 503 after 1", res.StatusCode, n)
	}
	get, _ := http.NewRequest("GET", r.url, nil)
	if _, err := st.FetchFunc()(get); !errors.Is(err, ErrUnportedFetch) {
		t.Fatalf("GET: %v, want unported", err)
	}
}
