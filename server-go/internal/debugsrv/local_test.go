package debugsrv

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/router"
)

func ask(t *testing.T, path, peer string, head map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	r := router.New("")
	Register(r, func(q *http.Request) bool { return q.Header.Get("X-Phone") != "" })
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.RemoteAddr = peer
	for k, v := range head {
		req.Header.Set(k, v)
	}
	rt := r.Lookup(req)
	if rt == nil {
		t.Fatalf("no route for %s", path)
	}
	w := httptest.NewRecorder()
	if err := rt.Handler(w, req, nil, false); err != nil {
		t.Fatal(err)
	}
	return w
}

func TestLocalRoutes(t *testing.T) {
	const me = "127.0.0.1:5555"
	if w := ask(t, "/api/debug/mem", me, nil); w.Code != 200 || !strings.Contains(w.Body.String(), "/gc/heap/live:bytes") {
		t.Fatalf("mem = %d %s", w.Code, w.Body)
	}
	for _, p := range []string{"/api/debug/heap?gc=1", "/api/debug/cpu?seconds=1"} {
		start := time.Now()
		w := ask(t, p, me, nil)
		z, err := gzip.NewReader(bytes.NewReader(w.Body.Bytes()))
		if w.Code != 200 || err != nil {
			t.Fatalf("%s = %d %v", p, w.Code, err)
		}
		if b, err := io.ReadAll(z); err != nil || len(b) == 0 {
			t.Fatalf("%s: %d bytes, %v", p, len(b), err)
		}
		if d := time.Since(start); d > 20*time.Second {
			t.Fatalf("%s took %v", p, d)
		}
	}
}

func TestOnlyThisComputer(t *testing.T) {
	for _, c := range []struct {
		peer string
		head map[string]string
	}{
		{"192.168.1.9:5555", nil},
		{"", nil},
		{"127.0.0.1:5555", map[string]string{"X-Phone": "1"}},
		{"127.0.0.1:5555", map[string]string{"X-Forwarded-For": "203.0.113.7"}},
	} {
		for _, p := range []string{"/api/debug/mem", "/api/debug/heap", "/api/debug/cpu?seconds=1"} {
			if w := ask(t, p, c.peer, c.head); w.Code != http.StatusNotFound {
				t.Errorf("%s from %q %v = %d, want 404", p, c.peer, c.head, w.Code)
			}
		}
	}
}
