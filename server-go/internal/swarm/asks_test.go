package swarm

import (
	"fmt"
	"testing"
)

// asksOf is the open questions the snapshot names, as text.
func (r *rig) asksOf() string {
	r.t.Helper()
	return fmt.Sprint(r.snap("pane", "w1:p1")["swarm"].(map[string]any)["asks"])
}

func (r *rig) wantAsks(when string, seqs ...int) {
	r.t.Helper()
	want := fmt.Sprint(seqs)
	if got := r.asksOf(); got != want {
		r.t.Fatalf("%s: open questions %s, want %s", when, got, want)
	}
}

// asksRig is a coordinator (w1:p1) with a worker, parser (w1:p2), both
// stopped and quiet, long after the service last wrote to either.
func asksRig(t *testing.T) *rig {
	r := newRig(t)
	r.add("pane", "w1:p1", "name", "parser", "brief", "b")
	r.post("pane", "w1:p2", "text", "on it")
	r.herdr.set("w1:p1", "idle")
	r.herdr.set("w1:p2", "idle")
	r.settle()
	r.advance(60_000)
	r.settle()
	return r
}

// turn is a whole turn of a pane the service had no part in.
func (r *rig) turn(pane string) {
	r.herdr.set(pane, "working")
	r.svc.Sweep()
	r.advance(5_000)
	r.herdr.set(pane, "idle")
	r.settle()
}

func TestAskIsOverOnceAnsweredInTheChat(t *testing.T) {
	r := asksRig(t)
	q := r.post("pane", "w1:p1", "text", "@you which database?")
	r.settle()
	r.wantAsks("asked", q.Seq)
	r.turn("w1:p1")
	r.wantAsks("answered in the coordinator's chat")

	q = r.post("pane", "w1:p1", "text", "@you and which region?")
	r.settle()
	r.wantAsks("a new question", q.Seq)
	r.post("as", "you", "id", r.snap("pane", "w1:p1")["swarm"].(map[string]any)["id"], "text", "eu")
	r.wantAsks("answered on the board")
}

func TestAskStaysThroughTurnsTheServiceStarts(t *testing.T) {
	r := asksRig(t)
	q := r.post("pane", "w1:p1", "text", "@you deploy to production?")
	r.settle()
	// A worker's report wakes the coordinator: that is no answer.
	r.post("pane", "w1:p2", "text", "@coordinator the tests pass")
	r.herdr.resetStarts()
	r.settle()
	if n := len(r.herdr.startsCopy()); n != 1 {
		t.Fatalf("woken %d times", n)
	}
	r.svc.Sweep()
	r.wantAsks("at work on the report")
	r.advance(5_000)
	r.herdr.set("w1:p1", "idle")
	r.settle()
	r.wantAsks("the question still stands", q.Seq)
}

func TestAskByAWorker(t *testing.T) {
	r := asksRig(t)
	q := r.post("pane", "w1:p2", "text", "@you which API?")
	r.settle()
	r.wantAsks("asked", q.Seq)
	// The coordinator settles it.
	r.post("pane", "w1:p1", "text", "@parser the new one")
	r.wantAsks("the coordinator wrote back")

	r = asksRig(t)
	q = r.post("pane", "w1:p2", "text", "@you which API?")
	r.settle()
	r.wantAsks("asked", q.Seq)
	r.turn("w1:p1")
	r.wantAsks("answered in the coordinator's chat")
}

func TestOnlyQuestionsAsk(t *testing.T) {
	r := asksRig(t)
	r.post("pane", "w1:p2", "text", "@coordinator @you [done] the parser is in")
	r.settle()
	r.wantAsks("a report")

	r = asksRig(t)
	r.herdr.set("w1:p2", "working")
	r.svc.Sweep()
	q := r.post("pane", "w1:p2", "text", "@you which API? I start with the new one")
	r.wantAsks("still at work")
	r.herdr.set("w1:p2", "idle")
	r.settle()
	r.wantAsks("stopped for the answer", q.Seq)
	if _, err := r.svc.End(obj("as", "you", "id", r.snap("pane", "w1:p1")["swarm"].(map[string]any)["id"])); err != nil {
		t.Fatal(err)
	}
	r.wantAsks("the swarm is over")
}

// An answer to the question card in the chat is an answer too; a permission
// given isn't.
func TestAskAnsweredOnTheCard(t *testing.T) {
	for _, c := range []struct {
		kind string
		open bool
	}{{"ask", false}, {"approve", true}} {
		r := asksRig(t)
		r.turn("w1:p1")
		r.herdr.set("w1:p1", "working")
		r.svc.Sweep()
		q := r.post("pane", "w1:p1", "text", "@you which database?")
		r.herdr.block("w1:p1", c.kind)
		r.svc.Sweep()
		r.herdr.block("w1:p1", "")
		r.herdr.set("w1:p1", "working")
		r.svc.Sweep()
		r.herdr.set("w1:p1", "idle")
		r.settle()
		if c.open {
			r.wantAsks(c.kind, q.Seq)
		} else {
			r.wantAsks(c.kind)
		}
	}
}

// block has a pane wait for the person, on kind.
func (f *fakeHerdr) block(pane, kind string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, p := range f.panes {
		if p.id == pane {
			p.status, p.blocked = "blocked", kind
		}
	}
}

// A chat at its usage limit, or cut off, waits for no reply.
func TestLimitIsNoQuestion(t *testing.T) {
	r := asksRig(t)
	for kind, want := range map[string]string{"usage_limit": "stopped", "disconnected": "stopped", "approve": "blocked", "": "blocked"} {
		r.herdr.block("w1:p2", kind)
		s := r.snap("pane", "w1:p1")
		if got := member(s, "parser")["state"]; got != want {
			t.Errorf("%q shows as %v, want %s", kind, got, want)
		}
		n := s["swarm"].(map[string]any)["counts"].(map[string]any)["blocked"]
		if (n == float64(1)) != (want == "blocked") {
			t.Errorf("%q: %v counted as waiting for a reply", kind, n)
		}
	}
}

func TestAnsweredOutlivesARestart(t *testing.T) {
	r := asksRig(t)
	r.post("pane", "w1:p1", "text", "@you which database?")
	r.settle()
	r.turn("w1:p1")
	r.wantAsks("answered")
	r.svc.Stop()
	r.svc = r.make()
	r.wantAsks("after a restart")
}
