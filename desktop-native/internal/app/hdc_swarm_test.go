package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/theme"
)

// A snapshot as electron/swarm/swarm.ts snapshot() writes it.
const hdcSwarmFixture = `{
 "etag":"e1","me":"coordinator","total":5,
 "swarm":{"id":"s1","title":"Ship docs","createdAt":"2026-11-25T08:00:00.000Z","updatedAt":"2026-11-25T08:05:00.000Z","done":null,
  "counts":{"members":5,"working":2,"waiting":1,"blocked":1,"starting":0,"stopped":0,"done":1,"workers":4},"stalls":0},
 "members":[
  {"name":"coordinator","role":"coordinator","pane":"p0","state":"waiting","posts":2,"channels":["main"]},
  {"name":"writer","role":"worker","pane":"p1","parent":"coordinator","state":"working","posts":1,"activity":"Editing README.md","brief":"write docs"},
  {"name":"writer-h1","role":"worker","pane":"p3","parent":"writer","state":"blocked","posts":0},
  {"name":"tester","role":"worker","pane":"p2","parent":"coordinator","state":"waiting","done":true,"posts":2},
  {"name":"ghost","role":"worker","pane":"p4","parent":"coordinator","state":"killed","posts":0}
 ],
 "posts":[
  {"seq":1,"agent":"coordinator","text":"@writer write docs","time":"2026-11-25T08:00:01.000Z","to":["writer"],"kind":"brief","refs":[]},
  {"seq":2,"agent":"tester","text":"[done] tests pass, see #1","time":"2026-11-25T08:01:00.000Z","to":["coordinator"],"kind":"done","refs":[1]},
  {"seq":3,"agent":"coordinator","text":"@you which tone?","time":"2026-11-25T08:02:00.000Z","to":["you"],"refs":[]}
 ],
 "edges":[{"from":"coordinator","to":"writer","count":1,"last":1},{"from":"tester","to":"coordinator","count":1,"last":2}],
 "channels":[{"name":"main"},{"name":"ui"}],
 "plan":{"goal":{"title":"Docs","line":"Ship the docs"},"tasks":{"writer":"README"},"threads":[{"id":"t1","title":"Writing","goal":"","tasks":["@writer"]}]}
}`

func hdcSwarmTestSnap(t *testing.T) *hdcSwarmSnap {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(hdcSwarmFixture), &v); err != nil {
		t.Fatal(err)
	}
	s, ok := hdcSwarmDecode(v)
	if !ok || s.Swarm == nil {
		t.Fatal("snapshot did not decode")
	}
	return s
}

func TestHdcSwarmDecode(t *testing.T) {
	s := hdcSwarmTestSnap(t)
	if s.Swarm.Counts["working"] != 2 || len(s.Members) != 5 || s.Posts[1].Kind != "done" || s.Posts[1].Refs[0] != 1 {
		t.Fatalf("decoded %+v", s)
	}
	if s.Plan.Goal.Title != "Docs" || s.Plan.Tasks["writer"] != "README" {
		t.Fatalf("plan %+v", s.Plan)
	}
	if got := len(s.workers()); got != 3 {
		t.Fatalf("workers = %d, want 3 (the killed one out)", got)
	}
	posts, blocked := s.needsYou()
	if posts != 1 || blocked != 1 {
		t.Fatalf("needsYou = %d, %d", posts, blocked)
	}
	var none any
	_ = json.Unmarshal([]byte(`{"swarm":null}`), &none)
	if n, ok := hdcSwarmDecode(none); !ok || n.Swarm != nil {
		t.Fatal("no swarm should decode to a nil Swarm")
	}
}

func TestHdcSwarmNeedsYouClearsAfterYouPost(t *testing.T) {
	s := hdcSwarmTestSnap(t)
	s.Posts = append(s.Posts, hdcSwarmPost{Seq: 4, Agent: "you", Text: "formal"})
	if posts, _ := s.needsYou(); posts != 0 {
		t.Fatalf("posts = %d after the person answered", posts)
	}
}

// The server says which questions are still open: a post that names the
// person is not one by itself.
func TestHdcSwarmNeedsYouFollowsTheServersAsks(t *testing.T) {
	for _, c := range []struct {
		asks string
		want int
	}{{`[]`, 0}, {`[3]`, 1}, {`[2,3]`, 2}} {
		s := hdcSwarmTestSnap(t)
		if err := json.Unmarshal([]byte(`{"asks":`+c.asks+`}`), s.Swarm); err != nil {
			t.Fatal(err)
		}
		if posts, blocked := s.needsYou(); posts != c.want || blocked != 1 {
			t.Fatalf("asks %s: needsYou = %d, %d, want %d, 1", c.asks, posts, blocked, c.want)
		}
	}
}

func TestHdcSwarmTree(t *testing.T) {
	s := hdcSwarmTestSnap(t)
	rows, depth := hdcSwarmTree(s)
	var names []string
	for _, m := range rows {
		names = append(names, m.Name)
	}
	if got := strings.Join(names, ","); got != "coordinator,writer,writer-h1,tester,ghost" {
		t.Fatalf("order %s", got)
	}
	if depth["coordinator"] != 0 || depth["writer"] != 1 || depth["writer-h1"] != 2 || depth["tester"] != 1 {
		t.Fatalf("depth %v", depth)
	}
}

func TestHdcSwarmSections(t *testing.T) {
	s := hdcSwarmTestSnap(t)
	secs := hdcSwarmSections(s)
	if len(secs) != 2 || secs[0].title != "Writing" || secs[0].members[0].Name != "writer" {
		t.Fatalf("sections %+v", secs)
	}
	var rest []string
	for _, m := range secs[1].members {
		rest = append(rest, m.Name)
	}
	if strings.Join(rest, ",") != "writer-h1,tester" {
		t.Fatalf("rest %v", rest)
	}
}

func TestHdcSwarmSpans(t *testing.T) {
	p := theme.Light()
	sp := hdcSwarmSpans(p, "[done] @writer ping @you about #12 and @#ui", "coordinator")
	var txt []string
	for _, s := range sp {
		txt = append(txt, s.Text)
	}
	if got := strings.Join(txt, "|"); got != "@writer| ping |@you| about |#12| and |@#ui" {
		t.Fatalf("spans %q", got)
	}
	if sp[2].Color != p.Primary || sp[0].Color == p.Primary {
		t.Fatal("only the mention of the person takes the primary color")
	}
	if sp[4].Color != p.MutedForeground {
		t.Fatal("a ref is muted")
	}
}

func TestHdcSwarmLayout(t *testing.T) {
	s := hdcSwarmTestSnap(t)
	r := ui.Rect{X: 0, Y: 0, W: 800, H: 560}
	n := hdcSwarmLayout(s, r)
	if n["ghost"] != nil {
		t.Fatal("a killed member is off the graph")
	}
	for _, k := range []string{"coordinator", "writer", "writer-h1", "tester", "you"} {
		if n[k] == nil {
			t.Fatalf("%s missing", k)
		}
		if n[k].x < r.X || n[k].x > r.X+r.W || n[k].y < r.Y || n[k].y > r.Y+r.H {
			t.Fatalf("%s outside the canvas: %v,%v", k, n[k].x, n[k].y)
		}
	}
	c := n["coordinator"]
	d := func(a *hdcSwarmNode) float32 { dx, dy := a.x-c.x, a.y-c.y; return dx*dx + dy*dy }
	if d(n["writer-h1"]) <= d(n["writer"]) {
		t.Fatal("a helper sits outside its worker's ring")
	}
	for a, x := range n {
		for b, y := range n {
			if a < b {
				dx, dy := x.x-y.x, x.y-y.y
				if dx*dx+dy*dy < (x.r+y.r)*(x.r+y.r) {
					t.Fatalf("%s and %s overlap", a, b)
				}
			}
		}
	}
}

func TestHdcSwarmApplyMarksArrivals(t *testing.T) {
	st := &hdcSwarmSt{}
	s := hdcSwarmTestSnap(t)
	hdcSwarmApply(st, s)
	if len(st.arrived) != 0 || st.seen != 3 || !st.jump {
		t.Fatalf("first load: arrived %v seen %d", st.arrived, st.seen)
	}
	s2 := hdcSwarmTestSnap(t)
	s2.Posts = append(s2.Posts, hdcSwarmPost{Seq: 4, Agent: "writer", To: []string{"coordinator"}})
	hdcSwarmApply(st, s2)
	if at, ok := st.arrived[4]; !ok || time.Since(at) > time.Second || len(st.arrived) != 1 {
		t.Fatalf("arrived %v", st.arrived)
	}
}
