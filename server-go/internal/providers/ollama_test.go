package providers

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeOllama keeps to what a real one was measured to do (0.40.26): a load
// without a size gets def, /v1 loads that size again and drops what doesn't
// fit without a word, /api/chat takes num_ctx and refuses with
// truncate:false.
type fakeOllama struct {
	*httptest.Server
	mu       sync.Mutex
	def, max int
	loaded   int
	loads    []int
	tokens   int // the prompt's real size
	noSize   bool
	noMemory int
	log      []string
	last     map[string]any
	stream   string
	cloud    bool
	refuse   int
}

func newFakeOllama(t *testing.T, def, maxCtx, tokens int) *fakeOllama {
	f := &fakeOllama{def: def, max: maxCtx, tokens: tokens}
	f.Server = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeOllama) load(n int) {
	if n != f.loaded {
		f.loaded = n
		f.loads = append(f.loads, n)
	}
}

func (f *fakeOllama) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	raw, _ := io.ReadAll(r.Body)
	var body map[string]any
	_ = json.Unmarshal(raw, &body)
	if r.URL.Path != "/" && r.URL.Path != "/api/ps" && r.URL.Path != "/api/show" {
		f.log = append(f.log, r.URL.Path)
	}
	say := func(status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	switch r.URL.Path {
	case "/":
		fmt.Fprint(w, "Ollama is running")
	case "/api/show":
		v := map[string]any{"model_info": map[string]any{"general.architecture": "qwen3", "qwen3.context_length": f.max}}
		if f.cloud {
			v["remote_model"] = "big"
		}
		say(200, v)
	case "/api/ps":
		models := []any{}
		if f.loaded > 0 {
			m := map[string]any{"name": "qwen3:latest", "model": "qwen3:latest"}
			if !f.noSize {
				m["context_length"] = f.loaded
			}
			models = append(models, m)
		}
		say(200, map[string]any{"models": models})
	case "/api/generate":
		f.load(f.def)
		say(200, map[string]any{"done": true, "done_reason": "load"})
	case "/v1/chat/completions":
		f.load(f.def)
		f.last = body
		say(200, map[string]any{"object": "chat.completion", "via": "v1", "dropped": f.tokens > f.loaded})
	case "/api/chat":
		f.last = body
		if f.refuse != 0 {
			say(f.refuse, map[string]any{"error": "no such thing"})
			return
		}
		n := int(body["options"].(map[string]any)["num_ctx"].(float64))
		if f.noMemory > 0 && n >= f.noMemory {
			say(500, map[string]any{"error": "model requires more system memory (9.0 GiB) than is available (4.0 GiB)"})
			return
		}
		f.load(min(n, f.max))
		if f.tokens > f.loaded {
			say(400, map[string]any{"error": fmt.Sprintf("request (%d tokens) exceeds the available context size (%d tokens), try increasing it", f.tokens, f.loaded)})
			return
		}
		if body["stream"] == true {
			w.Header().Set("Content-Type", "application/x-ndjson")
			fmt.Fprint(w, f.stream)
			return
		}
		say(200, map[string]any{"message": map[string]any{"role": "assistant", "content": "PELICAN", "thinking": "hm"}, "done": true, "done_reason": "stop", "prompt_eval_count": f.tokens, "eval_count": 3})
	default:
		w.WriteHeader(404)
	}
}

func (f *fakeOllama) ask(t *testing.T, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest("POST", f.URL+"/v1/chat/completions", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := LocalModelFetch(http.DefaultClient.Do)(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return res.StatusCode, string(b)
}

func (f *fakeOllama) paths() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	s := strings.Join(f.log, " ")
	f.log = nil
	return s
}

func ollamaBody(words int, extra string) string {
	b, _ := json.Marshal(strings.Repeat("word ", words))
	return `{"model":"qwen3","messages":[{"role":"system","content":` + string(b) + `},{"role":"user","content":"hi"}]` + extra + `}`
}

// The report: a turn of 17,545 tokens to a server that loads 4,096.
func TestOllamaGetsAContextThatHoldsTheRequest(t *testing.T) {
	f := newFakeOllama(t, 4096, 40960, 17545)
	status, got := f.ask(t, ollamaBody(12000, ""))
	if status != 200 || !strings.Contains(got, "PELICAN") || !strings.Contains(got, `"reasoning":"hm"`) || !strings.Contains(got, `"prompt_tokens":17545`) {
		t.Fatalf("%d %s", status, got)
	}
	if p := f.paths(); p != "/api/generate /api/chat" {
		t.Fatalf("asked %s", p)
	}
	if f.last["truncate"] != false {
		t.Fatal("the oldest messages may be dropped again")
	}
	if fmt.Sprint(f.loads) != "[4096 32768]" {
		t.Fatalf("loaded %v", f.loads)
	}
	// The thread's title is a small request to the same model: it must not
	// load the small context back.
	f.tokens = 200
	if _, got := f.ask(t, ollamaBody(100, `,"max_tokens":60`)); !strings.Contains(got, "PELICAN") {
		t.Fatal(got)
	}
	if fmt.Sprint(f.loads) != "[4096 32768]" {
		t.Fatalf("loaded %v", f.loads)
	}
}

func TestOllamaIsLeftAloneWhenTheRequestFits(t *testing.T) {
	// Nothing loaded and a small request: any load holds it.
	f := newFakeOllama(t, 4096, 40960, 200)
	if _, got := f.ask(t, ollamaBody(100, `,"max_tokens":60`)); !strings.Contains(got, `"via":"v1"`) {
		t.Fatal(got)
	}
	// A computer whose own size is large: one load, no size of ours.
	f = newFakeOllama(t, 262144, 262144, 17545)
	for range 2 {
		if _, got := f.ask(t, ollamaBody(12000, "")); !strings.Contains(got, `"via":"v1"`) || !strings.Contains(got, `"dropped":false`) {
			t.Fatal(got)
		}
	}
	if fmt.Sprint(f.loads) != "[262144]" {
		t.Fatalf("loaded %v", f.loads)
	}
	// Loaded by someone else with a size that does: that one is kept.
	f = newFakeOllama(t, 4096, 262144, 17545)
	f.loaded = 65536
	if _, got := f.ask(t, ollamaBody(12000, "")); !strings.Contains(got, "PELICAN") || len(f.loads) != 0 {
		t.Fatal(got, f.loads)
	}
	// A cloud model has sizes of its own.
	f = newFakeOllama(t, 4096, 262144, 17545)
	f.cloud = true
	if f.ask(t, ollamaBody(12000, "")); f.paths() != "/v1/chat/completions" {
		t.Fatal("a cloud model was asked for a size")
	}
}

// The estimate was low: the refusal names the real size.
func TestOllamaGrowsToTheRealSize(t *testing.T) {
	f := newFakeOllama(t, 4096, 262144, 30000)
	if _, got := f.ask(t, ollamaBody(2000, "")); !strings.Contains(got, "PELICAN") {
		t.Fatal(got)
	}
	if fmt.Sprint(f.loads) != "[4096 8192 65536]" {
		t.Fatalf("loaded %v", f.loads)
	}
}

// Past the model's own limit nothing may be dropped quietly either: the
// refusal is in the words the turn compacts on.
func TestOllamaRequestPastTheModelsLimit(t *testing.T) {
	f := newFakeOllama(t, 4096, 40960, 50000)
	status, got := f.ask(t, ollamaBody(40000, ""))
	if status != 400 || !strings.Contains(got, "maximum context length is 40960 tokens. However, you requested 50000 tokens") || !strings.Contains(got, "context_length_exceeded") {
		t.Fatalf("%d %s", status, got)
	}
	if p := f.paths(); strings.Contains(p, "/v1/") {
		t.Fatal(p)
	}
}

func TestOllamaFallsBackToTheRequestAsItIs(t *testing.T) {
	// No memory for the size: what the computer can load has to do, and the
	// size isn't tried again for a while.
	f := newFakeOllama(t, 4096, 40960, 17545)
	f.noMemory = 16384
	for i, want := range []string{"/api/generate /api/chat /v1/chat/completions", "/v1/chat/completions"} {
		if _, got := f.ask(t, ollamaBody(12000, "")); !strings.Contains(got, `"via":"v1"`) {
			t.Fatal(got)
		}
		if p := f.paths(); p != want {
			t.Fatalf("%d: asked %s", i, p)
		}
	}
	// Refused there for another reason.
	f = newFakeOllama(t, 4096, 40960, 17545)
	f.refuse = 400
	if _, got := f.ask(t, ollamaBody(12000, "")); !strings.Contains(got, `"via":"v1"`) {
		t.Fatal(got)
	}
	// A picture by address can't be told to /api/chat.
	f = newFakeOllama(t, 4096, 40960, 17545)
	if f.ask(t, `{"model":"qwen3","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://example.com/a.png"}}]}]}`); f.paths() != "/v1/chat/completions" {
		t.Fatal("not sent as it is")
	}
}

// A version that doesn't tell its size: ours is remembered.
func TestOllamaThatDoesNotTellItsSize(t *testing.T) {
	f := newFakeOllama(t, 2048, 40960, 9000)
	f.noSize = true
	for range 2 {
		if _, got := f.ask(t, ollamaBody(6000, "")); !strings.Contains(got, "PELICAN") {
			t.Fatal(got)
		}
	}
	if fmt.Sprint(f.loads) != "[2048 32768]" {
		t.Fatalf("loaded %v", f.loads)
	}
}

func TestOllamaStream(t *testing.T) {
	f := newFakeOllama(t, 4096, 40960, 9000)
	f.stream = `{"message":{"role":"assistant","content":"","thinking":"let me"},"done":false}
{"message":{"role":"assistant","content":"Looking"},"done":false}
{"message":{"role":"assistant","content":"","tool_calls":[{"id":"call_a","function":{"index":0,"name":"Read","arguments":{"path":"/a","n":1}}}]},"done":false}
{"message":{"role":"assistant","content":"","tool_calls":[{"function":{"index":0,"name":"Read","arguments":{}}}]},"done":false}
{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":9000,"eval_count":12,"prompt_eval_cached_count":8000}
`
	status, got := f.ask(t, ollamaBody(6000, `,"stream":true,"stream_options":{"include_usage":true}`))
	if status != 200 {
		t.Fatal(status, got)
	}
	var kinds []string
	var ids []string
	for _, l := range strings.Split(strings.TrimSpace(got), "\n\n") {
		p, ok := strings.CutPrefix(l, "data: ")
		if !ok {
			t.Fatalf("not an event: %q", l)
		}
		if p == "[DONE]" {
			kinds = append(kinds, p)
			continue
		}
		var c struct {
			Choices []struct {
				Delta struct {
					Role, Content, Reasoning string
					ToolCalls                []struct {
						Index    int
						ID       string
						Function struct{ Name, Arguments string }
					} `json:"tool_calls"`
				}
				Finish *string `json:"finish_reason"`
			}
			Usage *struct {
				Prompt  int `json:"prompt_tokens"`
				Total   int `json:"total_tokens"`
				Details struct {
					Cached int `json:"cached_tokens"`
				} `json:"prompt_tokens_details"`
			}
		}
		if err := json.Unmarshal([]byte(p), &c); err != nil {
			t.Fatal(err, p)
		}
		if c.Usage != nil {
			kinds = append(kinds, fmt.Sprintf("usage %d %d %d", c.Usage.Prompt, c.Usage.Total, c.Usage.Details.Cached))
			continue
		}
		d := c.Choices[0].Delta
		k := d.Role + "|" + d.Reasoning + "|" + d.Content
		for _, tc := range d.ToolCalls {
			k += fmt.Sprintf("|%d %s %s", tc.Index, tc.Function.Name, tc.Function.Arguments)
			ids = append(ids, tc.ID)
		}
		if c.Choices[0].Finish != nil {
			k += "|finish " + *c.Choices[0].Finish
		}
		kinds = append(kinds, k)
	}
	want := []string{"assistant|let me|", "||Looking", `|||0 Read {"path":"/a","n":1}`, "|||1 Read {}", "|||finish tool_calls", "usage 9000 9012 8000", "[DONE]"}
	if strings.Join(kinds, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got\n%s\nwant\n%s", strings.Join(kinds, "\n"), strings.Join(want, "\n"))
	}
	if len(ids) != 2 || ids[0] != "call_a" || ids[1] == "" || ids[1] == ids[0] {
		t.Fatalf("ids %v", ids)
	}
}

func TestOllamaStreamThatBreaks(t *testing.T) {
	read := func(lines string) (string, error) {
		c := &ollamaChatRequest{Model: "m", Stream: true}
		res := c.answer(&http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(lines))})
		b, err := io.ReadAll(res.Body)
		return string(b), err
	}
	got, err := read(`{"message":{"content":"a"},"done":false}` + "\n" + `{"error":"the model runner has stopped"}` + "\n")
	if err != nil || !strings.Contains(got, `"message":"the model runner has stopped"`) {
		t.Fatal(got, err)
	}
	if _, err = read(`{"message":{"content":"a"},"done":false}` + "\n"); err == nil {
		t.Fatal("an answer cut short passed for a whole one")
	}
}

func TestReadOllamaChat(t *testing.T) {
	c, ok := readOllamaChat([]byte(`{"model":"m","temperature":0.2,"max_tokens":100,"max_completion_tokens":50,"stop":"X","seed":7,"reasoning_effort":"none","keep_alive":"1h",
"response_format":{"type":"json_schema","json_schema":{"name":"n","schema":{"type":"object"}}},"tools":[{"type":"function","function":{"name":"Read"}}],"tool_choice":"auto",
"messages":[{"role":"system","content":"s"},
{"role":"user","content":[{"type":"text","text":"see"},{"type":"image_url","image_url":{"url":"data:image/png;base64,QUJD"}}]},
{"role":"assistant","content":null,"reasoning":"r","tool_calls":[{"id":"c1","type":"function","function":{"name":"Read","arguments":"{\"a\":1}"}},{"id":"c2","type":"function","function":{"name":"Ls","arguments":""}}]},
{"role":"tool","tool_call_id":"c2","content":[{"type":"text","text":"x"},{"type":"text","text":"y"}]}]}`))
	if !ok {
		t.Fatal("not read")
	}
	want := `{"model":"m","messages":[{"role":"system","content":"s"},{"role":"user","content":"see"},{"role":"user","content":"","images":["QUJD"]},` +
		`{"role":"assistant","content":"","thinking":"r","tool_calls":[{"id":"c1","function":{"name":"Read","arguments":{"a":1}}},{"id":"c2","function":{"name":"Ls","arguments":{}}}]},` +
		`{"role":"tool","content":"xy","tool_name":"Ls","tool_call_id":"c2"}],"tools":[{"type":"function","function":{"name":"Read"}}],"format":{"type":"object"},"think":false,"keep_alive":"1h",` +
		`"options":{"num_ctx":8192,"num_predict":50,"seed":7,"stop":["X"],"temperature":0.2},"stream":false,"truncate":false}`
	if got := string(c.native(8192)); got != want {
		t.Fatalf("got\n%s\nwant\n%s", got, want)
	}
	for _, bad := range []string{`{`, `{"model":"m"}`, `{"model":"m","messages":[{"role":"user","content":[{"type":"input_audio"}]}]}`,
		`{"model":"m","messages":[{"role":"assistant","content":"","tool_calls":[{"id":"1","function":{"name":"a","arguments":"{oops"}}]}]}`} {
		if _, ok := readOllamaChat([]byte(bad)); ok {
			t.Errorf("read %s", bad)
		}
	}
}

func TestMayBeLocalModelServer(t *testing.T) {
	for addr, want := range map[string]bool{
		"http://127.0.0.1:8080/v1": true, "http://localhost:1234/v1": true, "http://192.168.1.4:11434/v1": true, "http://[::1]:8080/v1": true,
		"http://gpu-box:8000/v1": true, "http://100.100.1.2:8000": true, "http://box.local:8000": true, "http://my.example.com:11434/v1": true,
		"https://api.openai.com/v1": false, "http://100.1.2.3:8000": false, "http://8.8.8.8/v1": false, "ftp://localhost": false,
	} {
		u, err := url.Parse(addr)
		if err != nil {
			t.Fatal(err)
		}
		if got := mayBeLocalModelServer(u); got != want {
			t.Errorf("%s: %v", addr, got)
		}
	}
}

func TestLocalServerKinds(t *testing.T) {
	for want, pages := range map[string]map[string]string{
		localOllama:   {"/": "Ollama is running"},
		localLlamaCpp: {"/": "<html>", "/v1/models": `{"data":[{"id":"a.gguf","owned_by":"llamacpp"}]}`},
		localVLLM:     {"/v1/models": `{"data":[{"id":"a","owned_by":"vllm"}]}`},
		localLMStudio: {"/v1/models": `{"data":[{"id":"a","owned_by":"organization_owner"}]}`, "/api/v0/models": `{"data":[{"id":"a","type":"llm","arch":"qwen3","state":"loaded"}]}`},
		"":            {"/": `{"name":"a gateway"}`, "/v1/models": `{"data":[{"id":"a","owned_by":"openai"},{"id":"b","owned_by":"vllm"}]}`},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p, ok := pages[r.URL.Path]
			if !ok {
				w.WriteHeader(404)
			}
			fmt.Fprint(w, p)
		}))
		u, _ := url.Parse(srv.URL + "/v1/chat/completions")
		if got := new(localProbes).kind(context.Background(), u, ""); got != want {
			t.Errorf("got %q want %q", got, want)
		}
		srv.Close()
	}
}

func TestLocalModelServerGetsTime(t *testing.T) {
	f := newFakeOllama(t, 4096, 40960, 100)
	ask := func(addr string) (told int, ms, own float64) {
		ctx := WithLocalModelNotice(context.Background(), func() { told++ })
		req, _ := http.NewRequestWithContext(ctx, "POST", addr, strings.NewReader(ollamaBody(10, "")))
		_, _ = LocalModelFetch(func(r *http.Request) (*http.Response, error) {
			ms, own = localHeaderLimit(r.Context(), defaultLLMTimeoutMs), localHeaderLimit(r.Context(), 90_000)
			return nil, io.EOF
		})(req)
		return
	}
	if told, ms, own := ask(f.URL + "/v1/chat/completions"); told != 1 || ms != maxLLMTimerMs || own != 90_000 {
		t.Fatal("local:", told, ms, own)
	}
	if told, ms, _ := ask("https://api.example.com/v1/chat/completions"); told != 0 || ms != defaultLLMTimeoutMs {
		t.Fatal("cloud:", told, ms)
	}
	// The setting's own default, through the fetch turns use.
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "Ollama is running") }))
	defer slow.Close()
	start := time.Now()
	req, _ := http.NewRequest("POST", slow.URL+"/v1/embeddings", strings.NewReader("{}"))
	if _, err := LLMFetch(LLMFetchOptions{})(req); err != nil || time.Since(start) > 10*time.Second {
		t.Fatal(err)
	}
}
