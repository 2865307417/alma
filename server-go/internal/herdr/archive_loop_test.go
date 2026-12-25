package herdr

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

const (
	loopSession  = "dddddddd-0000-4000-8000-000000000001"
	loopSession2 = "dddddddd-0000-4000-8000-000000000002"
)

func sleptEntry(pane, session, title string) *jsonx.Object {
	return obj("pane_id", pane, "tab_id", strings.Replace(pane, ":p", ":t", 1), "workspace_id", "w1", "agent", "pi",
		"agent_session", obj("agent", "pi", "kind", "id", "value", session), "args", []any{"--model", "m"},
		"cwd", "/code/alma", "terminal_title", title, "slept_at", 1_799_000_000_000.0, "asleep", true)
}

// closesTabs has the rig's herdr drop a tab's pane on tab.close.
func (g *restoreRig) closesTabs() {
	create := g.old.answer
	g.old.answer = func(method string, params any) (any, error) {
		if method == "tab.close" {
			tab, _ := ccGet(params, "tab_id").(string)
			g.mu.Lock()
			left := []string{}
			for _, p := range g.panes {
				if !strings.Contains(p, `"tab_id":"`+tab+`"`) {
					left = append(left, p)
				}
			}
			g.panes = left
			g.mu.Unlock()
		}
		return create(method, params)
	}
}

func shellTab(n int) string {
	i := strconv.Itoa(n)
	return `{"pane_id":"w1:p` + i + `","tab_id":"w1:t` + i + `","workspace_id":"w1","agent":null,"agent_status":null}`
}

// A sleeping chat archived for room stays archived: it is off the sleeping
// list and isn't opened again a minute later, which took its terminal back
// and lost the chat from both lists (Discord: Asty).
func TestArchivedForRoomStaysArchived(t *testing.T) {
	g := newRestoreRig(t, `{"chats":[]}`, shellTab(1), shellTab(2))
	g.closesTabs()
	r := g.r
	r.Sleep.Add(sleptEntry("w1:p1", loopSession, "the studio"))
	r.Hub.Kick()
	r.Calls.Pause(1)
	if err := r.Sweeper.Archive("w1:p1"); err != nil {
		t.Fatal(err)
	}
	r.Hub.Kick()
	r.Calls.Pause(1)
	if r.PaneSession("w1:p1") != nil {
		t.Fatal("its tab is still open")
	}
	if e := r.Sleep.Get("w1:p1"); e != nil {
		t.Fatalf("an archived chat is still asleep in a tab: %s", jsonx.MarshalString(e))
	}
	for i := 0; i < 3; i++ {
		if n := r.RestoreAutoArchived(); n != 0 {
			t.Fatalf("opened %d again", n)
		}
	}
	l := r.Archive.List()
	if len(l) != 1 || l[0].Val("session") != loopSession || l[0].Val("reason") != "room" || jsonx.MarshalString(l[0].Val("args")) != `["--model","m"]` {
		t.Fatalf("archived: %s", jsonx.MarshalString(l))
	}
	// And after a restart.
	if l := NewHerdrArchive(filepath.Join(r.o.DataDir, "archived-tabs.json")).List(); len(l) != 1 || l[0].Val("reason") != "room" {
		t.Fatalf("read again: %s", jsonx.MarshalString(l))
	}
}

// A chat whose sleeping tab is gone is not open: it comes back in a new tab
// rather than leaving the archived list for nowhere.
func TestRestoreIgnoresAGoneSleepingTab(t *testing.T) {
	g := newRestoreRig(t, `{"chats":[`+archivedEntry("a1", "auto", loopSession, "lost", "")+`]}`, shellTab(1))
	r := g.r
	r.Sleep.Add(sleptEntry("w1:p7", loopSession, "lost"))
	if n := r.RestoreAutoArchived(); n != 1 {
		t.Fatal(n)
	}
	e := r.Sleep.Get("w1:p10")
	if e == nil || routeField(e, "agent_session", "value") != loopSession {
		t.Fatalf("not opened again; asleep: %s", jsonx.MarshalString(r.Sleep.List()))
	}
}

// What Alma archived for room before it had a reason of its own reads so:
// the idle sweep that wrote "auto" was gone by then.
func TestArchiveReasons(t *testing.T) {
	file := filepath.Join(t.TempDir(), "archived-tabs.json")
	chat := func(id, reason, at string) string {
		return `{"id":"` + id + `","archived_at":` + at + `,"reason":"` + reason + `","agent":"pi","session":"s-` + id + `"}`
	}
	if err := os.WriteFile(file, []byte(`{"chats":[`+strings.Join([]string{
		chat("a", "auto", "1795000000000"),
		chat("b", "auto", "1798160000000"),
		chat("c", "room", "1798160000000"),
		chat("d", "manual", "1798160000000"),
		chat("e", "else", "1795000000000"),
	}, ",")+`]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, c := range NewHerdrArchive(file).List() {
		got = append(got, jsonx.ToString(c.Val("id"))+":"+jsonx.ToString(c.Val("reason")))
	}
	if s := strings.Join(got, " "); s != "a:auto b:room c:room d:manual e:auto" {
		t.Fatal(s)
	}
}

// Only sleeping chats that still have a terminal count against the limit.
func TestSweepCountsOnlyOpenSleepingChats(t *testing.T) {
	w, archived, _ := ptySweep(t, 30)
	w.Ptys = nil
	w.AsleepMax = 40
	for i := 0; i < 50; i++ {
		w.Calls.Asleep.Add(obj("pane_id", "hc:gone"+strconv.Itoa(i), "asleep", true, "slept_at", 0.0))
	}
	w.Sweep()
	if len(*archived) != 0 {
		t.Fatalf("archived %d chats for terminals nobody holds", len(*archived))
	}
}

// noteAt has the runtime read a snapshot with panes ids at minute min.
func (g *restoreRig) noteAt(min int64, ids ...string) {
	g.at.Store(1_800_000_000_000 + min*60_000)
	panes := []any{}
	for _, id := range ids {
		panes = append(panes, obj("pane_id", id, "tab_id", id+"t", "workspace_id", "w1"))
	}
	g.r.Use.NoteUse(obj("panes", panes))
}

func (g *restoreRig) asleepIDs() string {
	var ids []string
	for _, e := range g.r.Sleep.List() {
		ids = append(ids, jsonx.ToString(e.Val("pane_id")))
	}
	return strings.Join(ids, " ")
}

// The sleeping list drops chats whose tab has been closed for five minutes,
// never those of a herdr that isn't answering.
func TestSleepingListDropsClosedTabs(t *testing.T) {
	g := newRestoreRig(t, `{"chats":[]}`, shellTab(1))
	r := g.r
	r.Sweeper.AsleepMax = 0
	r.Sleep.Add(sleptEntry("w1:p1", loopSession, "open"))
	r.Sleep.Add(sleptEntry("w1:p7", loopSession2, "closed"))
	r.Sleep.Add(sleptEntry("hc:t1", "s3", "its herdr is off"))
	g.noteAt(1, "w1:p1")
	g.noteAt(4, "w1:p1")
	if s := g.asleepIDs(); s != "w1:p1 w1:p7 hc:t1" {
		t.Fatalf("after 3 minutes: %s", s)
	}
	g.noteAt(7, "w1:p1")
	if s := g.asleepIDs(); s != "w1:p1 hc:t1" {
		t.Fatalf("after 6 minutes: %s", s)
	}
	g.noteAt(21) // herdr starting: no panes yet
	g.noteAt(41)
	if s := g.asleepIDs(); s != "w1:p1 hc:t1" {
		t.Fatalf("with no panes: %s", s)
	}
	if n := r.Archive.Count(); n != 0 {
		t.Fatalf("archived %d", n)
	}
}

// Where sleeping chats are archived for room (Windows), one whose tab was
// already gone when Alma started was lost by that, and is archived instead
// of forgotten (Discord: Asty).
func TestLostSleepingChatsComeBackArchived(t *testing.T) {
	g := newRestoreRig(t, `{"chats":[]}`, shellTab(1), shellTab(2))
	r := g.r
	r.Sweeper.AsleepMax = 40
	r.Sleep.Add(sleptEntry("w1:p1", "open", "open"))
	r.Sleep.Add(sleptEntry("w1:p2", "closed", "closed by hand"))
	r.Sleep.Add(sleptEntry("w1:p6", "open", "an old tab of the open one"))
	r.Sleep.Add(sleptEntry("w1:p7", loopSession, "the studio"))
	awake := sleptEntry("w1:p8", "awake", "awake")
	awake.Set("asleep", false)
	r.Sleep.Add(awake)
	g.noteAt(1, "w1:p1", "w1:p2")
	g.noteAt(4, "w1:p1")
	g.noteAt(7, "w1:p1")
	g.noteAt(10, "w1:p1")
	if s := g.asleepIDs(); s != "w1:p1" {
		t.Fatalf("asleep: %s", s)
	}
	l := r.Archive.List()
	if len(l) != 1 {
		t.Fatalf("archived: %s", jsonx.MarshalString(l))
	}
	c := l[0]
	if got := fmt.Sprint(c.Val("session"), "|", c.Val("agent"), "|", c.Val("title"), "|", c.Val("cwd"), "|", c.Val("workspace"), "|", c.Val("reason"), "|", jsonx.MarshalString(c.Val("args"))); got != loopSession+`|pi|the studio|/code/alma|alma|room|["--model","m"]` {
		t.Fatal(got)
	}
	if n := r.RestoreAutoArchived(); n != 0 {
		t.Fatalf("opened %d again", n)
	}
}

// Hundreds of terminals that ended together take longer than five minutes to
// come back, a few at a time: the last are neither given up nor forgotten.
func TestManyLostTerminalsAllComeBack(t *testing.T) {
	g := newLostRig(t)
	g.sweep.Calls.Logf = func(string, ...any) {}
	const n = 300
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("hc:t%03d", i)
		g.asleep.Add(obj("pane_id", id, "tab_id", "hc:tab", "workspace_id", "hc:ws", "agent", "pi", "agent_session", obj("value", "S"+id), "asleep", true))
		g.lost = append(g.lost, LostPane{id, "/x", true})
	}
	for i := 0; i < 2*n/reopenPerTick; i++ {
		g.tick()
		ids := map[string]bool{}
		for _, p := range g.panes {
			ids[jsonx.ToString(routeField(p, "pane_id"))] = true
		}
		g.sweep.Calls.PruneSleep(ids)
	}
	if len(g.opened) != n {
		t.Fatalf("opened %d of %d", len(g.opened), n)
	}
	if l := g.asleep.List(); len(l) != n {
		t.Fatalf("%d of %d still asleep", len(l), n)
	}
}
