package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yetone/alma/desktop-native/internal/api"
)

// joinRig is a client that opens a chat whose subagent has been writing for
// a while: it never saw the run start, only the frames from now on.
type joinRig struct {
	a    *App
	mu   sync.Mutex
	live func(n int) (body string, status int) // the answer to the n-th ask
	rows string
	asks int
	hold chan struct{} // when set, an answer waits for it
}

const joinKey = "subagent-task1-1766600000000"

func newJoinRig(t *testing.T) *joinRig {
	t.Helper()
	j := &joinRig{rows: "[]"}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/subagent-messages") {
			j.mu.Lock()
			defer j.mu.Unlock()
			fmt.Fprint(w, j.rows)
			return
		}
		if !strings.HasSuffix(r.URL.Path, "/subagents/live") {
			http.NotFound(w, r)
			return
		}
		j.mu.Lock()
		j.asks++
		body, status := j.live(j.asks)
		hold := j.hold
		j.mu.Unlock()
		if hold != nil {
			<-hold
		}
		w.WriteHeader(status)
		fmt.Fprint(w, body)
	}))
	t.Cleanup(srv.Close)
	old := msgSubRetry
	msgSubRetry = 20 * time.Millisecond
	t.Cleanup(func() { msgSubRetry = old })
	j.a = New()
	t.Cleanup(j.a.Close)
	// One goroutine is the UI thread.
	ui, stop, stopped := make(chan func(), 256), make(chan struct{}), make(chan struct{})
	t.Cleanup(func() { close(stop); <-stopped }) // before Close reads what it wrote
	go func() {
		defer close(stopped)
		for {
			select {
			case fn := <-ui:
				fn()
			case <-stop:
				return
			}
		}
	}()
	j.a.post = func(fn func()) {
		select {
		case ui <- fn:
		case <-stop:
		}
	}
	j.a.client = api.NewClient(srv.URL)
	return j
}

// joinLive is one live snapshot: the transcript as of seq.
func joinLive(seq int, parts string) string {
	return fmt.Sprintf(`[{"context":{"taskId":"task1","threadId":"th1","parentToolCallId":"call1","subagentMessageId":%q},"lastSeq":%d,"message":{"id":%q,"role":"assistant","parts":%s}}]`, joinKey, seq, joinKey, parts)
}

func (j *joinRig) event(typ, rest string) {
	j.a.update(func() {
		j.a.msgSubOnEvent(typ, json.RawMessage(fmt.Sprintf(`{"context":{"taskId":"task1","threadId":"th1","parentToolCallId":"call1","subagentMessageId":%q}%s}`, joinKey, rest)))
	})
}

func (j *joinRig) deltas(list string) { j.event("subagent_message_delta", `,"deltas":[`+list+`]`) }

// parts is what the card shows: "type:state:text-or-input" a part.
func (j *joinRig) parts() (out string, streaming bool) {
	done := make(chan struct{})
	j.a.update(func() {
		defer close(done)
		r := j.a.msgTools().subs[joinKey]
		if r == nil {
			return
		}
		var ps []string
		for _, p := range r.acc.Msg.Message.Parts {
			s := p.Text
			if s == "" {
				s = string(p.Input)
			}
			ps = append(ps, p.Type+":"+p.State+":"+s)
		}
		out, streaming = strings.Join(ps, " | "), r.streaming
	})
	<-done
	return
}

func (j *joinRig) want(t *testing.T, what, want string) {
	t.Helper()
	var got string
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if got, _ = j.parts(); got == want {
			return
		}
	}
	t.Fatalf("%s:\n got  %s\n want %s", what, got, want)
}

const (
	joinBase  = `[{"type":"reasoning","text":"plan","state":"done"},{"type":"tool-Bash","toolCallId":"b1","state":"output-available","input":{"command":"ls"},"output":"ok"},{"type":"text","text":"Look","state":"streaming"}]`
	joinShown = `reasoning:done:plan | tool-Bash:output-available:{"command":"ls"} | text:streaming:Look`
)

// TestSubJoinWaitsForItsBase: the frames of a run already under way build on
// parts this client does not have yet. They wait for the live snapshot,
// however late it comes, and are then added to it: no "Ran" rows without a
// command, no text lost (Discord: tangcuyu: a remote computer's subagents
// showed only Thinking and Running).
func TestSubJoinWaitsForItsBase(t *testing.T) {
	j := newJoinRig(t)
	j.hold = make(chan struct{})
	// The snapshot is taken at 500, before the frames below, and answers after them.
	j.live = func(int) (string, int) { return joinLive(500, joinBase), 200 }
	j.deltas(`{"type":"text_append","seq":501,"partIndex":2,"text":" at"}`)
	j.deltas(`{"type":"text_append","seq":502,"partIndex":2,"text":" it"},{"type":"part_add","seq":503,"partIndex":3,"part":{"type":"tool-Bash","toolCallId":"b2","state":"input-streaming"}}`)
	j.deltas(`{"type":"tool_input_append","seq":504,"partIndex":3,"inputKey":"command","text":"go test"}`)
	if got, streaming := j.parts(); got != "" || !streaming {
		t.Fatalf("before its base the card shows %q (streaming %v), want nothing yet", got, streaming)
	}
	close(j.hold)
	j.want(t, "after the snapshot", joinShown+` at it | tool-Bash:input-streaming:{"command":"go test"}`)
	j.deltas(`{"type":"tool_output_set","seq":505,"partIndex":3,"toolCallId":"b2","state":"output-available","output":"ok"}`)
	j.want(t, "the next frame", joinShown+` at it | tool-Bash:output-available:{"command":"go test"}`)
}

// TestSubJoinAsksAgain: a snapshot older than the frames held (some were
// lost between the two), or no answer at all, is asked for again.
func TestSubJoinAsksAgain(t *testing.T) {
	j := newJoinRig(t)
	j.live = func(n int) (string, int) {
		switch n {
		case 1:
			return `{"error":"starting"}`, 503
		case 2:
			return joinLive(400, `[{"type":"reasoning","text":"pl","state":"streaming"}]`), 200
		}
		return joinLive(501, joinBase), 200
	}
	j.deltas(`{"type":"text_append","seq":501,"partIndex":2,"text":"k"},{"type":"text_append","seq":502,"partIndex":2,"text":"!"}`)
	j.want(t, "third answer", joinShown+"!")
}

// TestSubGapIsFilled: frames lost under way (a dropped link) used to stop a
// run's card for good; the snapshot fills the gap.
func TestSubGapIsFilled(t *testing.T) {
	j := newJoinRig(t)
	j.live = func(int) (string, int) { return joinLive(9, joinBase), 200 }
	j.event("subagent_message_added", `,"message":{"id":"`+joinKey+`","role":"assistant","parts":[]}`)
	j.deltas(`{"type":"part_add","seq":1,"partIndex":0,"part":{"type":"reasoning","text":"pl","state":"streaming"}}`)
	j.want(t, "from its start", "reasoning:streaming:pl")
	j.mu.Lock()
	if j.asks != 0 {
		t.Errorf("a run seen from its start asked for %d snapshots", j.asks)
	}
	j.mu.Unlock()
	j.deltas(`{"type":"text_append","seq":10,"partIndex":2,"text":"ing"}`)
	j.want(t, "after the gap", joinShown+"ing")
}

// TestSubJoinFromTheStoredCopy: an older server leaves a run out of the live
// list; its stored copy is shown and followed until the run ends.
func TestSubJoinFromTheStoredCopy(t *testing.T) {
	j := newJoinRig(t)
	row := func(text string) string {
		return fmt.Sprintf(`[{"id":"th1--%s","threadId":"th1","parentToolCallId":"call1","message":{"id":%q,"role":"assistant","parts":[{"type":"text","text":%q,"state":"streaming"}]},"metadata":{"subagentTaskId":"task1"}}]`, joinKey, joinKey, text)
	}
	j.rows = row("one")
	j.live = func(int) (string, int) { return "[]", 200 }
	j.deltas(`{"type":"text_append","seq":700,"partIndex":0,"text":"x"}`)
	j.want(t, "stored copy", "text:streaming:one")
	j.mu.Lock()
	j.rows = row("one two")
	j.mu.Unlock()
	j.want(t, "stored copy, later", "text:streaming:one two")
	if _, streaming := j.parts(); !streaming {
		t.Error("the run stopped streaming")
	}
	j.event("subagent_message_completed", `,"deltas":[],"finalMessage":{"id":"`+joinKey+`","role":"assistant","parts":[{"type":"text","text":"end","state":"done"}]}`)
	j.want(t, "at the end", "text:done:end")
	time.Sleep(5 * msgSubRetry)
	if got, streaming := j.parts(); got != "text:done:end" || streaming {
		t.Errorf("after the end: %q, streaming %v", got, streaming)
	}
	j.mu.Lock()
	n := j.asks
	j.mu.Unlock()
	time.Sleep(5 * msgSubRetry)
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.asks != n {
		t.Errorf("still asking after the end: %d → %d", n, j.asks)
	}
}

// TestSubLateSnapshotKeepsTheEnd: a snapshot taken before the run ended and
// answered after it must not start the run again.
func TestSubLateSnapshotKeepsTheEnd(t *testing.T) {
	j := newJoinRig(t)
	j.hold = make(chan struct{})
	j.live = func(int) (string, int) { return joinLive(501, joinBase), 200 }
	j.deltas(`{"type":"text_append","seq":501,"partIndex":2,"text":" at"}`)
	j.event("subagent_message_completed", `,"deltas":[],"finalMessage":{"id":"`+joinKey+`","role":"assistant","parts":[{"type":"text","text":"end","state":"done"}]}`)
	j.want(t, "at the end", "text:done:end")
	close(j.hold)
	time.Sleep(100 * time.Millisecond)
	if got, streaming := j.parts(); got != "text:done:end" || streaming {
		t.Errorf("after the late snapshot: %q, streaming %v", got, streaming)
	}
}
