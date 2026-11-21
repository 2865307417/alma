//go:build e2e

package app

// A finished turn lists the files it changed; a file here opens in the
// editor at the first line the turn changed.

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func hdcChangedFixture(fx *hdcFixture) {
	edit := func(id, path, o, n string) map[string]any {
		return map[string]any{"id": id, "kind": "tool", "time": "2026-11-02T09:00:30Z", "tool": map[string]any{
			"id": id, "name": "Edit", "summary": path, "done": true, "result": "ok",
			"input": map[string]any{"file_path": path, "old_string": o, "new_string": n}}}
	}
	items := []any{
		map[string]any{"id": "u1", "kind": "user", "text": "Add a test for the reset broadcast.", "time": "2026-11-02T09:00:00Z"},
		edit("t1", "/Users/me/alma/src/pages/Chat.tsx", "a\nb\nc", "a\nB\nc\nd"),
		map[string]any{"id": "t2", "kind": "tool", "time": "2026-11-02T09:00:40Z", "tool": map[string]any{
			"id": "t2", "name": "Write", "summary": "Chat.test.tsx", "done": true, "result": "ok",
			"input": map[string]any{"file_path": "/Users/me/alma/src/pages/Chat.test.tsx", "content": strings.Repeat("x\n", 42)}}},
		edit("t3", "/Users/me/alma/src/lib/threadStateLedger.ts", "x\ny\nz", "x\nz"),
		map[string]any{"id": "a1", "kind": "assistant", "text": "Added `isTurnTransition` coverage in `Chat.test.tsx`. All 14 tests pass.", "time": "2026-11-02T09:01:00Z"},
	}
	var chat map[string]any
	json.Unmarshal(fx.Chats["p2"], &chat)
	chat["page"] = map[string]any{"start": 0, "end": len(items), "items": items}
	fx.Chats["p2"], _ = json.Marshal(chat)
}

func TestE2EHdcChangedFiles(t *testing.T) {
	for _, dark := range []bool{false, true} {
		scheme := "light"
		if dark {
			scheme = "dark"
		}
		t.Run(scheme, func(t *testing.T) {
			old, oldOpen := hdcIsFile, edOpenAt
			hdcIsFile = func(p string) bool { return strings.HasPrefix(p, "/Users/me/alma/src/") }
			type call struct {
				path string
				line int
			}
			var opened []call
			edOpenAt = func(id, path string, line, col int) error {
				opened = append(opened, call{path, line})
				return nil
			}
			hdcE2EFixture = hdcChangedFixture
			t.Cleanup(func() { hdcIsFile, edOpenAt, hdcE2EFixture = old, oldOpen, nil })
			e := hdcE2ESetup(t, dark)
			tt := e.tt
			e.cur = "p2"
			tt.Frame()
			// The footer says how much the turn changed; the files wait for a click.
			e.until(t, "footer stat", func() bool { return tt.HasText("Worked for 1m 00s") && tt.HasText("+44") })
			if tt.HasText("threadStateLedger.ts") {
				t.Errorf("the files show before the stat is clicked")
			}
			tt.Move(640, 5)
			e.idle(300 * time.Millisecond)
			shot(t, tt, "hdc-changed-0-footer-"+scheme)
			r := e.find(t, "+44")
			tt.ClickAt(r.X+r.W/2, r.Y+r.H/2)
			e.until(t, "changed files", func() bool { return tt.HasText("threadStateLedger.ts") })
			for _, s := range []string{"+42", "+2", "−1", "src/pages"} {
				if !tt.HasText(s) {
					t.Errorf("no %q in the card", s)
				}
			}
			// Three files: their diffs show at once.
			for _, s := range []string{"B", "y"} {
				if _, ok := tt.Find(s); !ok {
					t.Errorf("no diff line %q: %s", s, strings.Join(tt.Texts(), " | "))
				}
			}
			tt.Move(640, 5)
			e.idle(300 * time.Millisecond)
			shot(t, tt, "hdc-changed-"+scheme)
			// The totals break down by kind: Chat.test.tsx is tests, the rest code.
			r = e.find(t, "+44")
			tt.Move(r.X+r.W/2, r.Y+r.H/2)
			e.idle(300 * time.Millisecond)
			for _, s := range []string{"Code", "Tests", "Total", "+42", "−0"} {
				if !tt.HasText(s) {
					t.Errorf("no %q in the breakdown: %s", s, strings.Join(tt.Texts(), " | "))
				}
			}
			shot(t, tt, "hdc-changed-kinds-"+scheme)
			tt.Move(2, 2)
			e.idle(300 * time.Millisecond)
			// A file's name folds its diff; its button opens it in the editor.
			r = e.find(t, "Chat.tsx")
			tt.ClickAt(r.X+r.W/2, r.Y+r.H/2)
			e.idle(300 * time.Millisecond)
			if _, ok := tt.Find("B"); ok {
				t.Errorf("Chat.tsx's diff stayed open")
			}
			r = e.find(t, "Open in editor")
			tt.ClickAt(r.X+r.W/2, r.Y+r.H/2)
			e.idle(300 * time.Millisecond)
			if len(opened) != 1 || opened[0] != (call{"/Users/me/alma/src/pages/Chat.tsx", 2}) {
				t.Fatalf("opened %v; want Chat.tsx at line 2", opened)
			}
			// The stat hides the files again.
			r = e.find(t, "+44")
			tt.ClickAt(r.X+r.W/2, r.Y+r.H/2)
			e.idle(300 * time.Millisecond)
			if tt.HasText("threadStateLedger.ts") {
				t.Fatal("the files stayed shown")
			}
		})
	}
}
