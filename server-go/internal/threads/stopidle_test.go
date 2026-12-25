package threads

import (
	"strings"
	"testing"
	"time"
)

// TestG181StopIdle: a stop Go starts itself with Node idle is served as a
// client's: a Node-less turn stops in Go (broadcasts, registry, gate), a
// thread with no generation gets the reset; a claimed send, Node awake or
// no thread is not served (the caller asks Node). Node is never woken.
func TestG181StopIdle(t *testing.T) {
	r := newLocalHubRig(t)
	runner := &nodeLessCtlRunner{ctlRunner: ctlRunner{log: r.log, live: map[string]bool{"tu1": true}}, stopped: map[string]bool{}}
	r.svc.ctl.Runner = runner
	gen := r.svc.ctl.Gen
	gen.NodeSet("th1")
	if !gen.GoOwn("th1", "tu1") {
		t.Fatal("GoOwn")
	}
	c := r.dial()
	if got := read(t, c); !strings.HasPrefix(got, `{"type":"generating_snapshot"`) {
		t.Fatal(got)
	}
	if !r.svc.StopIdle("th1") {
		t.Fatal("Node-less turn: not served")
	}
	for _, want := range []string{
		`{"type":"thread_generating","data":{"id":"th1","isGenerating":false},"timestamp":"`,
		`{"type":"generation_stopped","data":{"threadId":"th1"},"timestamp":"`,
	} {
		if got := read(t, c); !strings.HasPrefix(got, want) {
			t.Fatalf("got %s\nwant %s…", got, want)
		}
	}
	if got := strings.Join(r.log.snapshot(), ","); got != "hold tu1,stop-local tu1,release tu1" {
		t.Fatalf("log %s", got)
	}
	if gen.Busy("th1") {
		t.Fatal("registry entry kept")
	}

	// No generation: the reset broadcast.
	if !r.svc.StopIdle("th2") {
		t.Fatal("no generation: not served")
	}
	if got := read(t, c); !strings.HasPrefix(got, `{"type":"thread_generating","data":{"id":"th2","isGenerating":false,"reason":"reset"}`) {
		t.Fatal(got)
	}

	// A claimed send: Node's.
	if _, ok := r.svc.ClaimIdle("th3"); !ok {
		t.Fatal("claim")
	}
	if r.svc.StopIdle("th3") {
		t.Fatal("claimed send served in Go")
	}
	if r.svc.StopIdle("") {
		t.Fatal("no thread served")
	}
	if d := r.demanded.Load(); d != nil {
		t.Fatalf("Node asked for: %v", d)
	}

	// Node awake: Node's.
	r.idle.Store(false)
	if r.svc.StopIdle("th2") {
		t.Fatal("Node awake: served in Go")
	}
	var nilSvc *Service
	if nilSvc.StopIdle("th1") {
		t.Fatal("nil service")
	}
}

// TestStopWithNodeAwake: the stop a room sends its member's turn. StopIdle
// serves none of these once Node is up, which left the turn running; Stop
// ends a Node-less turn in Go and hands any other to Node, like a client's
// Stop button.
func TestStopWithNodeAwake(t *testing.T) {
	r := newLocalHubRig(t)
	runner := &nodeLessCtlRunner{ctlRunner: ctlRunner{log: r.log, live: map[string]bool{"tu1": true}}, stopped: map[string]bool{}}
	r.svc.ctl.Runner = runner
	gen := r.svc.ctl.Gen
	r.idle.Store(false)
	r.ready()
	select {
	case <-r.node.conns:
	case <-time.After(5 * time.Second):
		t.Fatal("no bridge")
	}

	gen.NodeSet("th1")
	if !gen.GoOwn("th1", "tu1") {
		t.Fatal("GoOwn")
	}
	if r.svc.StopIdle("th1") {
		t.Fatal("StopIdle serves with Node awake: Stop has nothing to add")
	}
	if !r.svc.Stop("th1") || gen.Busy("th1") {
		t.Fatalf("Node-less turn not stopped (busy %v)", gen.Busy("th1"))
	}
	if got := strings.Join(r.log.snapshot(), ","); !strings.Contains(got, "stop-local tu1") {
		t.Fatalf("log %s", got)
	}

	// A send on its way to Node: Node is asked, as a client's Stop does.
	if _, ok := r.svc.ClaimIdle("th3"); !ok {
		t.Fatal("claim")
	}
	if !r.svc.Stop("th3") {
		t.Fatal("claimed send: the stop was not sent")
	}
	deadline := time.After(5 * time.Second)
	for {
		select {
		case env := <-r.node.envs:
			if env.Op != "message" || !strings.Contains(env.Payload, "stop_generation") {
				continue
			}
			if env.Payload != `{"type":"stop_generation","data":{"threadId":"th3"}}` {
				t.Fatalf("Node got %s", env.Payload)
			}
		case <-deadline:
			t.Fatal("Node never got the stop")
		}
		break
	}

	// Nothing runs: nothing is sent, and the caller may ask again.
	if r.svc.Stop("th4") {
		t.Fatal("a thread with no generation was stopped")
	}
	var nilSvc *Service
	if nilSvc.Stop("th1") || r.svc.Stop("") {
		t.Fatal("stopped nothing")
	}
}
