package herdr

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestArchive(t *testing.T) {
	var mu sync.Mutex
	chats := []map[string]any{
		{"id": "b", "archived_at": 2000, "reason": "manual", "workspace": "app", "title": "fix login", "agent": "claude", "session": "s2"},
		{"id": "a/1", "archived_at": 1000, "reason": "auto", "workspace": "app", "tab": "build", "agent": "codex", "session": "s1"},
	}
	var calls []string
	msgs := make(chan any, 8)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/herdr/info", func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(`{"online":true}`)) })
	mux.HandleFunc("/api/herdr/archive", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method == http.MethodPost {
			var b map[string]any
			_ = json.NewDecoder(r.Body).Decode(&b)
			calls = append(calls, "archive "+b["pane"].(string))
			if b["pane"] == "busy" {
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "not_archivable", "message": "This chat is working."}})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"chat": map[string]any{"id": "c"}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"settings": map[string]any{"enabled": false}, "chats": chats})
	})
	mux.HandleFunc("/api/herdr/archive/reopen", func(w http.ResponseWriter, r *http.Request) {
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, "reopen "+b["id"].(string))
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "pane_id": "p9"})
	})
	mux.HandleFunc("/api/herdr/archive/", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, r.Method+" "+r.URL.EscapedPath())
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
	mux.HandleFunc("/ws/herdr", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = c.Write(r.Context(), websocket.MessageText, []byte(`{"type":"snapshot","snapshot":{"workspaces":[],"tabs":[],"panes":[]}}`))
		for {
			select {
			case v := <-msgs:
				b, _ := json.Marshal(v)
				_ = c.Write(r.Context(), websocket.MessageText, b)
			case <-r.Context().Done():
				return
			}
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	s := NewStore(BackendFor(LocalHostID, srv.URL, ""))
	s.Start()
	t.Cleanup(s.Stop)
	ctx := context.Background()

	// The count comes on the socket, and says the host can archive.
	msgs <- map[string]any{"type": "archived", "count": 2}
	for end := time.Now().Add(5 * time.Second); !s.State().CanArchive; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no archived count from the socket")
		}
	}
	if n := s.State().Archived; n != 2 {
		t.Fatalf("archived %d, want 2", n)
	}

	list, err := s.Archive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 2 || list[0].Name() != "fix login" || !list[0].Manual || list[1].Name() != "build" || list[1].Manual || list[1].Agent != "codex" {
		t.Fatalf("list %+v", list)
	}
	if list[0].ArchivedAt.UnixMilli() != 2000 {
		t.Fatalf("archived at %v", list[0].ArchivedAt)
	}

	if err := s.ArchivePane(ctx, "p1"); err != nil {
		t.Fatal(err)
	}
	if err := s.ArchivePane(ctx, "busy"); err == nil || err.Error() != "This chat is working." {
		t.Fatalf("archive busy: %v", err)
	}
	pane, err := s.ReopenArchived(ctx, "b")
	if err != nil || pane != "p9" {
		t.Fatalf("reopen %q, %v", pane, err)
	}
	if err := s.ForgetArchived(ctx, "a/1"); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	want := "archive p1|archive busy|reopen b|DELETE /api/herdr/archive/a%2F1"
	if g := strings.Join(calls, "|"); g != want {
		t.Fatalf("calls %q, want %q", g, want)
	}
	mu.Unlock()
}

// An older Alma has no archive: the list says to update it.
func TestArchiveOldHost(t *testing.T) {
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	s := NewStore(BackendFor(LocalHostID, srv.URL, ""))
	_, err := s.Archive(context.Background())
	if err == nil || !strings.Contains(err.Error(), "Update Alma") {
		t.Fatalf("err %v", err)
	}
	for _, a := range []AgentKind{"claude", "codex", "pi", "omp", "agy"} {
		if !Archivable(a) {
			t.Errorf("%s not archivable", a)
		}
	}
	if Archivable("gemini") || Archivable("") {
		t.Error("gemini archivable")
	}
}

func TestSearchArchive(t *testing.T) {
	var got map[string]any
	answer, status := `{"hits":[{"id":"b","snippet":"the redirect loops"},{"snippet":"no id"}],"cut":true}`, 200
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/herdr/archive/search" {
			t.Errorf("%s %s", r.Method, r.URL.Path)
		}
		got = nil
		_ = json.NewDecoder(r.Body).Decode(&got)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(answer))
	}))
	t.Cleanup(srv.Close)
	s := NewStore(BackendFor(LocalHostID, srv.URL, ""))
	ctx := context.Background()

	said, cut, err := s.SearchArchive(ctx, "redirect", []string{"a", "b"})
	if err != nil || !cut || len(said) != 1 || said["b"] != "the redirect loops" {
		t.Fatalf("said %v, cut %v, err %v", said, cut, err)
	}
	if ids, _ := got["ids"].([]any); got["q"] != "redirect" || len(ids) != 2 || ids[1] != "b" {
		t.Fatalf("asked %v", got)
	}

	// An Alma from before the search has no such route.
	answer, status = "Cannot POST /api/herdr/archive/search", 404
	if _, _, err := s.SearchArchive(ctx, "redirect", nil); !errors.Is(err, ErrNoArchiveSearch) {
		t.Fatalf("404: %v", err)
	}
	answer, status = `{"error":{"code":"busy","message":"Try again."}}`, 500
	if _, _, err := s.SearchArchive(ctx, "redirect", nil); err == nil || err.Error() != "Try again." {
		t.Fatalf("500: %v", err)
	}
}
