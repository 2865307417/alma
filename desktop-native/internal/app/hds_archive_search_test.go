package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/herdr"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// The past-chats list finds chats by name at once and by what was said in
// them after a pause, and a chat found by its messages opens at the words,
// even when they are pages back (X: @nomad223001).
func TestHdsArchiveSearch(t *testing.T) {
	t.Setenv("ALMA_NATIVE_PREFS", filepath.Join(t.TempDir(), "ui-prefs.json"))
	var (
		mu     sync.Mutex
		asked  []map[string]any
		pages  []string
		status = 200
	)
	now := time.Now().UnixMilli()
	chat := func(i int, id, title string) any {
		return map[string]any{"id": id, "archived_at": now - int64(i)*3_600_000, "reason": "manual", "workspace_id": "w1",
			"workspace": "alma", "title": title, "agent": "claude", "session": "s-" + id, "cwd": "/tmp/alma"}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		var out any = map[string]any{}
		switch r.URL.Path {
		case "/api/herdr/archive":
			out = map[string]any{"settings": map[string]any{}, "chats": []any{
				chat(1, "login", "Fix the login redirect loop"),
				chat(2, "notes", "Release notes"),
				chat(3, "price", "Pricing page copy"),
				chat(4, "deep", "Weekly cleanup"),
			}}
		case "/api/herdr/archive/search":
			if status != 200 {
				w.WriteHeader(status)
				return
			}
			var b map[string]any
			_ = json.NewDecoder(r.Body).Decode(&b)
			asked = append(asked, b)
			hits := []any{}
			if b["q"] == "clock skew" {
				hits = append(hits, map[string]any{"id": "deep", "snippet": "…so the token check allows for clock skew of a minute"})
			}
			out = map[string]any{"hits": hits, "cut": b["q"] == "nowhere"}
		case "/api/herdr/archive/chat":
			before := r.URL.Query().Get("before")
			pages = append(pages, r.URL.Query().Get("id")+" "+before)
			start, text := 400, "Latest: tidied the imports."
			switch before {
			case "400":
				start, text = 200, "Middle: moved the tests."
			case "200":
				start, text = 0, "The token check allows for clock skew of a minute."
			}
			items := []any{}
			for i := range 30 {
				items = append(items, map[string]any{"id": fmt.Sprintf("u%d-%d", start, i), "kind": "user", "text": fmt.Sprintf("Question %d", start+i), "timestamp": "2026-12-01T10:00:00Z"})
			}
			items = append(items, map[string]any{"id": fmt.Sprintf("a%d", start), "kind": "assistant", "text": text, "timestamp": "2026-12-01T10:00:12Z"})
			out = map[string]any{"session_id": "s", "home": "/Users/me", "page": map[string]any{"start": start, "end": start + 200, "items": items}}
		}
		_ = json.NewEncoder(w).Encode(out)
	}))
	defer srv.Close()

	a := New()
	t.Cleanup(a.Close)
	updates := make(chan func(), 64)
	a.post = func(fn func()) { updates <- fn }
	reg := herdr.NewRegistry(srv.URL, nil, nil)
	reg.Refresh()
	t.Cleanup(reg.Close)
	a.hds.reg, a.hds.watched = reg, map[string]bool{}
	a.navigate("/agents")

	tt := ui.NewTester(func(c *ui.Context) {
		p := theme.Light()
		sel := a.hdsSelected()
		ui.Box(c).Fill().Background(p.Background).Children(func() {
			a.hdsPage(c, p)
			a.hdsArchiveDialog(c, p, sel)
		})
		a.hdcFindFrame()
	}, 1100, 760)
	step := func() {
		for len(updates) > 0 {
			(<-updates)()
		}
		tt.Advance(16 * time.Millisecond)
		tt.Frame()
	}
	settle := func() {
		for range 40 {
			step()
		}
	}
	waitFor := func(desc string, fn func() bool) {
		t.Helper()
		for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(3 * time.Millisecond) {
			if step(); fn() {
				return
			}
		}
		t.Fatalf("timed out waiting for %s; texts=%v", desc, tt.Texts())
	}
	has := tt.HasText
	f := &a.hds.arch.find

	a.hdsOpenArchive(a.hdsSelected())
	waitFor("the list", func() bool { return has("Weekly cleanup") })
	settle()

	// The field has the focus. Names are filtered at once, before the
	// computer is asked.
	tt.Type("release")
	step()
	if !has("Release notes") || has("Weekly cleanup") || has("Pricing page copy") {
		t.Fatalf("not filtered by name: %v", tt.Texts())
	}
	mu.Lock()
	if n := len(asked); n != 0 {
		t.Errorf("asked %d times before a pause", n)
	}
	mu.Unlock()
	waitFor("the answer", func() bool { return !f.busy })
	mu.Lock()
	if len(asked) != 1 || asked[0]["q"] != "release" || len(asked[0]["ids"].([]any)) != 4 {
		t.Errorf("asked %v", asked)
	}
	mu.Unlock()

	// Escape empties the field first; the next one closes the list.
	tt.Key(0, ui.KeyEscape)
	settle()
	if !a.hds.arch.open || f.q != "" || !has("Weekly cleanup") {
		t.Fatalf("Escape: open %v, q %q, %v", a.hds.arch.open, f.q, tt.Texts())
	}
	tt.Key(0, ui.KeyEscape)
	settle()
	if a.hds.arch.open {
		t.Errorf("Escape in the empty field doesn't close the list")
	}
	a.hdsOpenArchive(a.hdsSelected())
	settle()

	// Nothing anywhere, and not all was read.
	tt.Type("nowhere")
	step()
	if !has("Searching…") || has("No results found.") {
		t.Errorf("while asking: %v", tt.Texts())
	}
	waitFor("no results", func() bool { return has("No results found.") })
	if !has("Not everything was read, so some chats may be missing.") {
		t.Errorf("no word of the unread rest: %v", tt.Texts())
	}

	// An Alma from before this searches names only, and the list says so.
	mu.Lock()
	status = 404
	mu.Unlock()
	f.q = "pricing"
	waitFor("the old computer's answer", func() bool { return f.old && !f.busy })
	step()
	if !has("Pricing page copy") || !has("Only names were searched. Update Alma on that computer to search what was said.") {
		t.Errorf("an old computer: %v", tt.Texts())
	}
	mu.Lock()
	status = 200
	mu.Unlock()

	// Found by what was said: the words show under the name, and the chat
	// opens at them, two pages back.
	f.q = "clock skew"
	waitFor("the hit", func() bool { return has("Weekly cleanup") && f.said["deep"] != "" })
	settle()
	if has("Release notes") || !strings.Contains(strings.Join(tt.Texts(), " "), "clock skew") {
		t.Errorf("the hit's row: %v", tt.Texts())
	}
	if err := tt.Click("Weekly cleanup"); err != nil {
		t.Fatal(err)
	}
	waitFor("the words found in the chat", func() bool { return len(a.find.hits) == 1 })
	settle()
	if !a.find.open || a.find.query != "clock skew" {
		t.Errorf("find: open %v, %q", a.find.open, a.find.query)
	}
	mu.Lock()
	if got := strings.Join(pages, ","); got != "deep ,deep 400,deep 200" {
		t.Errorf("pages read: %q", got)
	}
	mu.Unlock()
	if r, ok := tt.Find("The token check allows for clock skew of a minute."); !ok || r.Y < 0 || r.Y > 760 {
		t.Errorf("the words aren't on screen: %v %v", r, ok)
	}

	// Back to the list, the search stands; from elsewhere it starts empty.
	a.findClose()
	a.hdsOpenArchive(a.hdsSelected())
	settle()
	if f.q != "clock skew" || !has("Weekly cleanup") || has("Release notes") {
		t.Errorf("back at the list: q %q, %v", f.q, tt.Texts())
	}
	a.hds.arch.open = false
	settle()
	a.navigate("/agents")
	a.hdsOpenArchive(a.hdsSelected())
	settle()
	if f.q != "" || !has("Release notes") {
		t.Errorf("opened anew: q %q, %v", f.q, tt.Texts())
	}
}
