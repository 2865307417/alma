//go:build e2e

package app

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
)

// TestE2EHdsArchiveSearch: a past chat is found by the words said in it, the
// words show under its name, and it opens at them.
func TestE2EHdsArchiveSearch(t *testing.T) {
	now := time.Now().UnixMilli()
	row := func(id, ws, name, title, agent string, ago int64) string {
		return fmt.Sprintf(`{"id":%q,"archived_at":%d,"reason":"auto","workspace_id":%q,"workspace":%q,"title":%q,"agent":%q,"session":"s-%s"}`,
			id, now-ago*60_000, ws, name, title, agent, id)
	}
	hdcFakeArchive = `{"chats":[` + strings.Join([]string{
		row("a", "w1", "alma", "Fix the login redirect loop", "claude", 40),
		row("b", "w1", "alma", "Release notes", "codex", 300),
		row("c", "w1", "alma", "Weekly cleanup", "claude", 900),
		row("d", "w9", "site", "Pricing page copy", "claude", 120),
		row("e", "w9", "site", "Clock widget on the landing page", "codex", 2000),
	}, ",") + `]}`
	hdcFakeArchiveSearch = func(body string) string {
		if !strings.Contains(body, `"q":"clock"`) {
			return `{"hits":[],"cut":false}`
		}
		return `{"hits":[{"id":"c","snippet":"…so the token check now allows for clock skew of a minute between the two servers"}],"cut":false}`
	}
	hdcFakeArchiveChat = `{"session_id":"s-c","home":"/Users/me","page":{"start":0,"end":3,"items":[
		{"id":"u1","kind":"user","text":"Tidy up the auth package.","timestamp":"2026-12-01T10:00:00Z"},
		{"id":"a1","kind":"assistant","text":"Done. The token check now allows for clock skew of a minute between the two servers, and the unused helpers are gone.","timestamp":"2026-12-01T10:02:00Z"},
		{"id":"u2","kind":"user","text":"Thanks, ship it.","timestamp":"2026-12-01T10:03:00Z"}]}}`
	hdcE2ERealSel = true // the preview is a route of the page
	t.Cleanup(func() {
		hdcFakeArchive, hdcFakeArchiveSearch, hdcFakeArchiveChat, hdcE2ERealSel = "", nil, "", false
	})
	for _, dark := range []bool{false, true} {
		mode := map[bool]string{false: "light", true: "dark"}[dark]
		e := hdcE2ESetup(t, dark)
		tt := e.tt
		e.a.hdsSetProject("local", "")
		e.until(t, "archived row", func() bool { _, ok := tt.Find("Past chats"); return ok })
		if err := tt.Click("Past chats"); err != nil {
			t.Fatal(err)
		}
		e.until(t, "archived list", func() bool { _, ok := tt.Find("Pricing page copy"); return ok })
		e.idle(400 * time.Millisecond)
		shot(t, tt, "hds-archive-search-empty-"+mode)
		before := e.find(t, "Close")

		tt.Type("clock")
		e.until(t, "the hit", func() bool { _, ok := tt.Find("Weekly cleanup"); return ok && !e.a.hds.arch.find.busy })
		e.idle(400 * time.Millisecond)
		shot(t, tt, "hds-archive-search-hit-"+mode)
		if _, ok := tt.Find("Clock widget on the landing page"); !ok {
			t.Errorf("not found by name; texts: %v", tt.Texts())
		}
		if _, ok := tt.Find("Release notes"); ok {
			t.Errorf("a chat without the word still shows")
		}
		if after := e.find(t, "Close"); after.Y != before.Y {
			t.Errorf("the dialog changed its size: Close went from %v to %v", before, after)
		}

		tt.Key(0, ui.KeyEscape)
		tt.Type("zebra")
		e.until(t, "no results", func() bool { _, ok := tt.Find("No results found."); return ok })
		e.idle(300 * time.Millisecond)
		shot(t, tt, "hds-archive-search-none-"+mode)

		tt.Key(0, ui.KeyEscape)
		tt.Type("clock")
		e.until(t, "the hit again", func() bool { _, ok := tt.Find("Weekly cleanup"); return ok && !e.a.hds.arch.find.busy })
		e.cur = "" // the preview is no pane: let the route be
		if err := tt.Click("Weekly cleanup"); err != nil {
			t.Fatal(err)
		}
		e.until(t, "the words in the chat", func() bool { return len(e.a.find.hits) == 1 })
		e.idle(600 * time.Millisecond)
		shot(t, tt, "hds-archive-search-open-"+mode)
		e.a.findClose()
	}
}
