package providers

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// fakeKeyFetch answers each try from answers by the key it carries, and
// records the keys and bodies in order.
type fakeKeyFetch struct {
	header  string
	answers map[string]struct {
		status int
		body   string
	}
	keys   []string
	bodies []string
}

func (f *fakeKeyFetch) do(req *http.Request) (*http.Response, error) {
	k := req.Header.Get(f.header)
	f.keys = append(f.keys, k)
	if req.Body != nil {
		b, _ := io.ReadAll(req.Body)
		f.bodies = append(f.bodies, string(b))
	}
	a, ok := f.answers[k]
	if !ok {
		a.status, a.body = 200, "ok"
	}
	return &http.Response{StatusCode: a.status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(a.body))}, nil
}

func freshKeyHits(t *testing.T) {
	old := keyHits
	keyHits = &multiKeyHits{}
	t.Cleanup(func() { keyHits = old })
}

func keyReq(t *testing.T, header, value, body string) *http.Request {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, "https://llm.example.invalid/v1/chat/completions", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set(header, value)
	req.Header.Set("Content-Type", "application/json")
	return req
}

func answer(status int, body string) struct {
	status int
	body   string
} {
	return struct {
		status int
		body   string
	}{status, body}
}

func TestG399RotatesAndRemembers(t *testing.T) {
	freshKeyHits(t)
	f := &fakeKeyFetch{header: "Authorization", answers: map[string]struct {
		status int
		body   string
	}{"Bearer sk-a": answer(401, "nope")}}
	fetch := WithMultiKeyRotation(f.do)
	body := `{"model":"m1","messages":[]}`
	res, err := fetch(keyReq(t, "Authorization", "Bearer sk-a, sk-b", body))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("res %v err %v", res, err)
	}
	if strings.Join(f.keys, "|") != "Bearer sk-a|Bearer sk-b" {
		t.Fatalf("keys %q", f.keys)
	}
	if len(f.bodies) != 2 || f.bodies[0] != body || f.bodies[1] != body {
		t.Fatalf("bodies %q", f.bodies)
	}
	// The hit goes first next time, for the same model.
	f.keys = nil
	if _, err := fetch(keyReq(t, "Authorization", "Bearer sk-a,sk-b", body)); err != nil {
		t.Fatal(err)
	}
	if strings.Join(f.keys, "|") != "Bearer sk-b" {
		t.Fatalf("second keys %q", f.keys)
	}
	// Another model has no hit yet.
	f.keys = nil
	if _, err := fetch(keyReq(t, "Authorization", "Bearer sk-a,sk-b", `{"model":"m2"}`)); err != nil {
		t.Fatal(err)
	}
	if strings.Join(f.keys, "|") != "Bearer sk-a|Bearer sk-b" {
		t.Fatalf("other model keys %q", f.keys)
	}
}

func TestG399ForgetsAFailedHit(t *testing.T) {
	freshKeyHits(t)
	f := &fakeKeyFetch{header: "X-Api-Key", answers: map[string]struct {
		status int
		body   string
	}{"sk-a": answer(403, "")}}
	fetch := WithMultiKeyRotation(f.do)
	fetch(keyReq(t, "x-api-key", "sk-a,sk-b", `{"model":"m"}`))
	f.answers = map[string]struct {
		status int
		body   string
	}{"sk-b": answer(429, "")}
	f.keys = nil
	res, _ := fetch(keyReq(t, "x-api-key", "sk-a,sk-b", `{"model":"m"}`))
	if res.StatusCode != 200 || strings.Join(f.keys, "|") != "sk-b|sk-a" {
		t.Fatalf("status %d keys %q", res.StatusCode, f.keys)
	}
	f.answers = nil
	f.keys = nil
	fetch(keyReq(t, "x-api-key", "sk-a,sk-b", `{"model":"m"}`))
	if strings.Join(f.keys, "|") != "sk-a" {
		t.Fatalf("hit after forget %q", f.keys)
	}
}

func TestG399KeyProblemBodies(t *testing.T) {
	freshKeyHits(t)
	f := &fakeKeyFetch{header: "Authorization", answers: map[string]struct {
		status int
		body   string
	}{
		"Bearer sk-a": answer(400, `{"error":{"message":"bad request: messages is required"}}`),
	}}
	fetch := WithMultiKeyRotation(f.do)
	res, _ := fetch(keyReq(t, "Authorization", "Bearer sk-a,sk-b", `{"model":"m"}`))
	b, _ := io.ReadAll(res.Body)
	if res.StatusCode != 400 || !strings.Contains(string(b), "messages is required") || len(f.keys) != 1 {
		t.Fatalf("plain 400: %d %q %q", res.StatusCode, b, f.keys)
	}
	for _, msg := range []string{"no available channel for model m", "当前分组上游负载已饱和", "The model `m` does not exist or you do not have access to it."} {
		freshKeyHits(t)
		f.answers = map[string]struct {
			status int
			body   string
		}{"Bearer sk-a": answer(503, msg), "Bearer sk-b": answer(503, "last: "+msg)}
		f.keys = nil
		res, _ := fetch(keyReq(t, "Authorization", "Bearer sk-a,sk-b", `{"model":"m"}`))
		b, _ := io.ReadAll(res.Body)
		if len(f.keys) != 2 || res.StatusCode != 503 || string(b) != "last: "+msg {
			t.Fatalf("%q: keys %q status %d body %q", msg, f.keys, res.StatusCode, b)
		}
	}
	// 408 is never the key's fault.
	freshKeyHits(t)
	f.answers = map[string]struct {
		status int
		body   string
	}{"Bearer sk-a": answer(408, "rate limit")}
	f.keys = nil
	fetch(keyReq(t, "Authorization", "Bearer sk-a,sk-b", `{"model":"m"}`))
	if len(f.keys) != 1 {
		t.Fatalf("408 keys %q", f.keys)
	}
}

func TestG399Slots(t *testing.T) {
	cases := []struct {
		header, value string
		want          string
	}{
		{"x-goog-api-key", "g1\ng2", "g1|g2"},
		{"api-key", " z1 ,\r\n z2 ", "z1|z2"},
		{"Authorization", "bearer  a1,a2", "bearer  a1|bearer  a2"},
	}
	for _, c := range cases {
		freshKeyHits(t)
		f := &fakeKeyFetch{header: c.header, answers: map[string]struct {
			status int
			body   string
		}{}}
		first := strings.Split(c.want, "|")[0]
		f.answers[first] = answer(401, "")
		WithMultiKeyRotation(f.do)(keyReq(t, c.header, c.value, `{}`))
		if strings.Join(f.keys, "|") != c.want {
			t.Fatalf("%s %q: keys %q", c.header, c.value, f.keys)
		}
	}
	// Not a list, or not a Bearer authorization: sent as it is, once.
	for _, c := range [][2]string{{"Authorization", "Basic a,b"}, {"Authorization", "Bearer sk-a"}, {"x-api-key", "sk-a,"}} {
		f := &fakeKeyFetch{header: c[0]}
		WithMultiKeyRotation(f.do)(keyReq(t, c[0], c[1], `{}`))
		if len(f.keys) != 1 || f.keys[0] != c[1] {
			t.Fatalf("%q: keys %q", c, f.keys)
		}
	}
}

func TestG399FingerprintMatchesNode(t *testing.T) {
	// node: fingerprint(['sk-a','sk-b']), fingerprint(['k1','k2','密钥😀'])
	if g := multiKeyFingerprint([]string{"sk-a", "sk-b"}); g != "2:165yv70" {
		t.Fatalf("got %s", g)
	}
	if g := multiKeyFingerprint([]string{"k1", "k2", "密钥😀"}); g != "3:10zipax" {
		t.Fatalf("got %s", g)
	}
	if clipUTF16("a😀b", 2) != "a" || clipUTF16("a😀b", 3) != "a😀" || clipUTF16("ab", 9) != "ab" {
		t.Fatal("clipUTF16")
	}
}

func TestG399HitsTTLAndCap(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	h := &multiKeyHits{now: func() time.Time { return now }, size: 2}
	h.remember("a", 1)
	if i, ok := h.get("a", 2); !ok || i != 1 {
		t.Fatal("fresh hit")
	}
	if _, ok := h.get("a", 1); ok {
		t.Fatal("an index past the list is dropped")
	}
	h.remember("a", 1)
	now = now.Add(multiKeyHitTTL + time.Second)
	if _, ok := h.get("a", 2); ok {
		t.Fatal("a stale hit is dropped")
	}
	h.remember("x", 0)
	h.remember("y", 0)
	h.remember("z", 0)
	if _, ok := h.get("x", 2); ok {
		t.Fatal("the oldest hit goes past the cap")
	}
	if _, ok := h.get("z", 2); !ok {
		t.Fatal("newest kept")
	}
}

// LLMFetch (the Go turn's fetch) rotates against a real local upstream.
func TestG399LLMFetchRotates(t *testing.T) {
	freshKeyHits(t)
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet { // what kind of model server is this?
			w.WriteHeader(404)
			return
		}
		b, _ := io.ReadAll(r.Body)
		seen = append(seen, r.Header.Get("Authorization")+" "+string(b))
		if r.Header.Get("Authorization") != "Bearer sk-b" {
			w.WriteHeader(401)
			io.WriteString(w, `{"error":"invalid api key"}`)
			return
		}
		io.WriteString(w, `{"ok":true}`)
	}))
	defer srv.Close()
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"m"}`))
	req.Header.Set("Authorization", "Bearer sk-a,sk-b")
	res, err := LLMFetch(LLMFetchOptions{})(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 || string(b) != `{"ok":true}` {
		t.Fatalf("%d %s", res.StatusCode, b)
	}
	if strings.Join(seen, "|") != `Bearer sk-a {"model":"m"}|Bearer sk-b {"model":"m"}` {
		t.Fatalf("seen %q", seen)
	}
}
