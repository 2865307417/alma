package herdr

import (
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

// piFake is a terminal with a pi in it.
type piFake struct {
	ccall2HC
	header string
	talk   []string
	box    string
	// drops is how many messages pi drops yet, lost how many Enters go
	// missing; boxAfter how many reads its input box takes to appear, moving
	// how many it takes to stop drawing.
	drops, lost, boxAfter, moving int
	// retryTill is until when pi waits to try a request again, dropping
	// what it is sent.
	retryTill float64
	// started is what hc says of a message.
	started any
	// steers: a message waits in pi's queue.
	steers bool
	sent   []string
	enters int
	clock  float64
	cmu    sync.Mutex
	sentAt []float64
	name   string
}

const piRule = "────────────────────────"

func (f *piFake) screen() string {
	rows := []string{f.header, " escape interrupt"}
	rows = append(rows, f.talk...)
	if f.clock < f.retryTill {
		rows = append(rows, " ⠋ Retrying (1/3) in 4s... (escape to cancel)")
	}
	if f.boxAfter > 0 {
		f.boxAfter--
		return strings.Join(rows, "\n")
	}
	if f.moving > 0 {
		f.moving--
		rows = append(rows, strings.Repeat("·", f.moving+1))
	}
	return strings.Join(append(rows, piRule, f.box, piRule, "~/w", "0.0%/128k (auto)"), "\n")
}

func (f *piFake) take(text string) {
	f.box = ""
	switch {
	case f.clock < f.retryTill:
	case f.drops > 0:
		f.drops--
	case f.steers:
		f.talk = append(f.talk, " Steering: "+text)
	default:
		f.talk = append(f.talk, " "+text)
	}
}

func (f *piFake) Call(method string, params any, timeout time.Duration) (any, error) {
	p := objOf(params)
	switch method {
	case "terminal.read":
		if val(p, "format") == "ansi" {
			break
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		return obj("text", f.screen()), nil
	case "terminal.send":
		f.mu.Lock()
		defer f.mu.Unlock()
		text, _ := strAt(p, "text")
		f.sent = append(f.sent, text)
		f.sentAt = append(f.sentAt, f.clock)
		if f.lost > 0 {
			f.lost--
			f.box = text
		} else {
			f.take(text)
		}
		return obj("ok", true, "started", f.started), nil
	}
	return f.ccall2HC.Call(method, params, timeout)
}

func (f *piFake) Type(terminal, data string, cols, rows int, timeout time.Duration) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if data == "\r" {
		f.enters++
		if f.lost > 0 {
			f.lost--
		} else if f.box != "" {
			f.take(f.box)
		}
	}
	return nil
}

func (f *piFake) source(t *testing.T) *CoreSource {
	if f.name == "" {
		f.name = "pi"
	}
	f.gets, f.screens = map[string]int{}, jsonx.NewObject()
	f.terminals = []any{obj("address", "t1", "pid", 199.0, "argv", []any{"zsh"}, "cols", 120.0, "rows", 40.0,
		"foreground", obj("name", f.name, "pid", 200.0, "argv", []any{f.name}, "cwd", "/w"))}
	f.clock = 1_000_000
	return NewCoreSource(f, CoreSourceOptions{
		Home: t.TempDir(),
		Now:  func() float64 { f.cmu.Lock(); defer f.cmu.Unlock(); return f.clock },
		Sleep: func(ms int) {
			f.cmu.Lock()
			f.clock += float64(ms)
			f.cmu.Unlock()
		},
	})
}

func piPrompt(s *CoreSource, text string) (any, error) {
	return s.Call("agent.prompt", obj("target", "hc:t1", "text", text), 7*time.Second)
}

const (
	piOld = " pi v0.70.2"
	piNew = " ▀▀█  v1.11.0"
)

func TestPiVersionKeepsEarly(t *testing.T) {
	for _, c := range []struct {
		text        string
		keeps, know bool
	}{
		{piOld, false, true},
		{" pi v0.77.9\n", false, true},
		{" pi v0.78.0\n", true, true},
		{piNew + "\n █▀ █ escape interrupt", true, true},
		{"pi v0.70.2\nbye\n$ pi\n" + piNew, true, true},
		{piNew + "\nbye\n$ pi\n pi v0.70.2", false, true},
		{"node v22.22.0\napi v1.2.3 is out", false, false},
		{"", false, false},
	} {
		if keeps, know := piKeepsEarly(c.text); keeps != c.keeps || know != c.know {
			t.Errorf("%q: %v %v", c.text, keeps, know)
		}
	}
}

func TestPiMark(t *testing.T) {
	for in, want := range map[string]string{
		"\n- **继续** 做，把 `a.go` 改完\nmore": "继续做把ago改完",
		"***\n---":                          "",
		"The quick brown fox jumps over it": "Thequickbrownfoxjumpsove",
	} {
		if got := piMark(in); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
}

// A message pi drops as it starts is sent once more (Discord: 8ugMak1r).
func TestPiDroppedIsSentAgain(t *testing.T) {
	for name, started := range map[string]any{"nothing ran": false, "not told": nil} {
		f := &piFake{header: piOld, drops: 1, started: started}
		if _, err := piPrompt(f.source(t), "first message here"); err != nil {
			t.Fatal(name, err)
		}
		if len(f.sent) != 2 || strings.Count(f.screen(), "first message here") != 1 {
			t.Errorf("%s: sent %q, screen\n%s", name, f.sent, f.screen())
		}
	}
}

// While pi waits to try a failed turn again, that turn starting isn't the
// message's.
func TestPiDroppedDuringARetry(t *testing.T) {
	f := &piFake{header: piOld, drops: 1, started: true, talk: []string{" Error: 503", " ⠋ Retrying (1/3) in 2s... (escape to cancel)"}}
	if _, err := piPrompt(f.source(t), "second message"); err != nil {
		t.Fatal(err)
	}
	if len(f.sent) != 2 || !strings.Contains(f.screen(), "second message") {
		t.Errorf("sent %q", f.sent)
	}
}

// Sent again while pi still waited to retry, it was dropped a second time.
func TestPiSentAgainOnceTheRetryIsOver(t *testing.T) {
	f := &piFake{header: piOld, started: true, talk: []string{" Error: 503"}}
	s := f.source(t)
	f.retryTill = f.clock + 7000
	if _, err := piPrompt(s, "second message"); err != nil {
		t.Fatal(err)
	}
	if len(f.sent) != 2 || f.sentAt[1] < f.retryTill || !strings.Contains(f.screen(), "second message") {
		t.Errorf("sent %q at %v, the retry was over at %v", f.sent, f.sentAt, f.retryTill)
	}
}

func TestPiDroppedTwiceIsToldSo(t *testing.T) {
	f := &piFake{header: piOld, drops: 9, started: false}
	_, err := piPrompt(f.source(t), "first message here")
	e, ok := asRPCError(err)
	if !ok || e.Code != "not_submitted" || e.Message != PiDroppedMessage || len(f.sent) != 2 {
		t.Errorf("%v, sent %q", err, f.sent)
	}
}

// One that shows is never sent twice, however pi shows it.
func TestPiTakenIsSentOnce(t *testing.T) {
	said := []string{" first message here", " ok"}
	for name, f := range map[string]*piFake{
		"old":               {header: piOld, started: false},
		"old, running":      {header: piOld, started: true},
		"old, said before":  {header: piOld, started: false, talk: said},
		"old, queued":       {header: piOld, started: true, steers: true, talk: []string{" ⠋ Working..."}},
		"new, slow to take": {header: piNew, started: false, drops: 1},
		"unknown":           {header: "", started: false},
		"unknown, running":  {header: "", started: true, drops: 1},
		"omp":               {header: "", started: false, drops: 1, name: "omp"},
	} {
		if _, err := piPrompt(f.source(t), "first message here"); err != nil {
			t.Error(name, err)
		}
		if len(f.sent) != 1 || f.enters != 0 {
			t.Errorf("%s: sent %q, %d enters", name, f.sent, f.enters)
		}
	}
}

// Of a pi whose version is out of sight, a dropped message is told, not
// sent again.
func TestPiUnknownDropIsTold(t *testing.T) {
	f := &piFake{header: "", started: false, drops: 1}
	_, err := piPrompt(f.source(t), "first message here")
	if e, ok := asRPCError(err); !ok || e.Code != "not_submitted" || len(f.sent) != 1 {
		t.Errorf("%v, sent %q", err, f.sent)
	}
}

// An Enter pi missed is pressed again: its box still holds the message.
func TestPiMissedEnterIsPressedAgain(t *testing.T) {
	for _, name := range []string{"pi", "omp"} {
		for _, header := range []string{piOld, piNew} {
			f := &piFake{header: header, started: false, lost: 1, name: name}
			r, err := piPrompt(f.source(t), "first message here")
			if err != nil || val(objOf(r), "started") != true {
				t.Fatal(name, header, r, err)
			}
			if len(f.sent) != 1 || f.enters != 1 || !strings.Contains(f.screen(), "first message here") {
				t.Errorf("%s %s: sent %q, %d enters", name, header, f.sent, f.enters)
			}
		}
	}
}

// The first message to a pi just started waits for its input box.
func TestPiJustStartedIsWaitedFor(t *testing.T) {
	f := &piFake{header: piNew, started: true, boxAfter: 6, moving: 4}
	s := f.source(t)
	s.typing.startedAt["t1"] = f.clock
	from := f.clock
	if _, err := piPrompt(s, "first message here"); err != nil {
		t.Fatal(err)
	}
	if f.boxAfter != 0 || f.moving != 0 || len(f.sentAt) != 1 || f.sentAt[0]-from < piStillMS {
		t.Errorf("sent after %v ms, box %d, moving %d", f.sentAt, f.boxAfter, f.moving)
	}
	// Only the first.
	from = f.clock
	if _, err := piPrompt(s, "second message"); err != nil || f.clock-from >= piStillMS {
		t.Errorf("%v, the second waited %v ms", err, f.clock-from)
	}

	// One that never draws a box it knows is sent to all the same.
	f = &piFake{header: piNew, started: true, boxAfter: 10_000}
	s = f.source(t)
	s.typing.startedAt["t1"] = f.clock
	from = f.clock
	if _, err := piPrompt(s, "first message here"); err != nil || len(f.sent) != 1 || f.clock-from > piReadyMS+1_000 {
		t.Errorf("%v, sent %q after %v ms", err, f.sent, f.clock-from)
	}
}

// pi 1.x draws its spinner in the rule above its input box.
func TestPiComposerWhileItWorks(t *testing.T) {
	screen := " hi\n── ⠋ Retrying (1/3) in 2s... (escape to cancel) ──────\nfix the build\n" + piRule + "\n~/w"
	if got, ok := PiComposer(screen); !ok || got != "fix the build" {
		t.Errorf("%q %v", got, ok)
	}
	if got, ok := PiComposer(" ── ⠋ said in passing\n" + piRule + "\n~/w"); ok {
		t.Errorf("%q", got)
	}
}

func TestPiComposerHoldsPaste(t *testing.T) {
	box := func(s string) string { return "hi\n" + piRule + "\n" + s + "\n" + piRule + "\n~/w" }
	long := strings.Repeat("line\n", 40)
	for _, c := range []struct {
		screen, text string
		want         bool
	}{
		{box("[paste #1 +40 lines]"), long, true},
		{box("[paste #2 1234 chars]"), long, true},
		{box("fix the build"), "fix the build", true},
		{box(""), "fix the build", false},
		{box("something else"), "fix the build", false},
	} {
		if got := PiComposerHolds(c.screen, c.text); got != c.want {
			t.Errorf("%q: %v", c.screen, got)
		}
	}
}
