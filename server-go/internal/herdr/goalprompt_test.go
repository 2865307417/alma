package herdr

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

// Codex 0.180's popup over a resumed session whose goal was stopped, as a
// wide and a narrow pane drew it, and as its own snapshot test has it.
const goalPromptWide = "• answer 3\n" +
	"\n" +
	"  Worked for 1s • 1  Resume paused goal?\n" +
	"                     Goal: write a haiku in a.txt\n" +
	"\n" +
	"\n" +
	"                   › 1. Resume goal   Mark it active and continue when idle\n" +
	"                     2. Leave paused  Keep it paused; use /goal resume later\n" +
	"\n" +
	"                     enter select · esc back\n" +
	"\n" +
	"\n" +
	"────────────────────────────────────────────────────────────\n" +
	"› Ask Codex to do anything\n" +
	"────────────────────────────────────────────────────────────\n" +
	"  GPT-6.2 Sol default · /w · what is 1+1?"

const goalPromptNarrow = "› what is 1+1?\n" +
	"\n" +
	"•\n" +
	"    Resume paused goal?\n" +
	"    Goal: write a haiku in a.txt\n" +
	"\n" +
	"  › 1. Resume goal\n" +
	"    2. Leave paused\n" +
	"\n" +
	"    enter select · esc back\n" +
	"\n" +
	"────────────────────────────────────────\n" +
	"› Ask Codex to do anything\n" +
	"────────────────────────────────────────\n" +
	"  GPT-6.2 Sol default · /private/tmp/claude-\n" +
	"  501/work · what is 1+1?"

const goalPromptSnap = "                Resume paused goal?\n" +
	"› Ask Codex to  Goal: Keep improving the bare goal command until it feels calm and\n" +
	"                useful.\n" +
	"  GPT-5.6-Sol\n" +
	"\n" +
	"              › 1. Resume goal   Mark it active and continue when idle\n" +
	"                2. Leave paused  Keep it paused; use /goal resume later\n" +
	"\n" +
	"                enter select · esc back"

const goalPromptClosed = "• answer 3\n" +
	"\n" +
	"  Worked for 1s • 1:02 PM\n" +
	"\n" +
	"\n" +
	"────────────────────────────────────────────────────────────\n" +
	"› Ask Codex to do anything\n" +
	"────────────────────────────────────────────────────────────\n" +
	"  GPT-6.2 Sol default · /w · what is 1+1?"

// Codex telling of the popup, at rest and in a turn.
const goalPromptQuoted = "• Codex then asks:\n" +
	"\n" +
	"  Resume paused goal?\n" +
	"\n" +
	"  1. Resume goal\n" +
	"  2. Leave paused\n" +
	"\n" +
	"› Ask Codex to do anything\n" +
	"\n" +
	"  GPT-6.2 Sol default · /w"

const goalPromptWorking = "• It drew this:\n" +
	"\n" +
	"  Resume paused goal?\n" +
	"  › 1. Resume goal\n" +
	"    2. Leave paused\n" +
	"\n" +
	"• Working (12s • esc to interrupt)\n" +
	"\n" +
	"› Ask Codex to do anything\n" +
	"\n" +
	"  GPT-6.2 Sol default · /w"

func TestGoalPromptOpen(t *testing.T) {
	for name, s := range map[string]string{"wide": goalPromptWide, "narrow": goalPromptNarrow, "snapshot": goalPromptSnap} {
		if !GoalPromptOpen(s) {
			t.Errorf("%s: not seen", name)
		}
	}
	for name, s := range map[string]string{"closed": goalPromptClosed, "quoted": goalPromptQuoted, "working": goalPromptWorking, "limit menu": limitMenuScreen, "permission": permissionScreen, "empty": ""} {
		if GoalPromptOpen(s) {
			t.Errorf("%s: taken for the popup", name)
		}
	}
}

func goalRun(t *testing.T, home string, c map[string]any) []string {
	t.Helper()
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := jsonx.Parse(b)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, o := range asList(ccall2Run(home, raw)) {
		out = append(out, jsonx.MarshalString(o))
	}
	return out
}

func codexTerm() map[string]any {
	return map[string]any{"address": "t1", "pid": 199.0, "argv": []any{"zsh"},
		"foreground": map[string]any{"name": "codex", "pid": 200.0, "argv": []any{"codex", "resume", "s1"}, "cwd": "/w"}, "cols": 110.0, "rows": 40.0}
}

// TestAgentPromptClosesGoalPrompt: a goal stopped with Esc came back to life
// with the next message once Codex had been resumed (a chat put to sleep and
// woken, a permission or model switch): the paste went to "Resume paused
// goal?" and its Enter picked "Resume goal" (X: @Tomyu_2034). One Esc goes
// first, and the message after it.
func TestAgentPromptClosesGoalPrompt(t *testing.T) {
	const esc = `["type","t1","\u001b"`
	shut := map[string]any{"t1": map[string]any{"screens": []any{goalPromptClosed}}}
	prompt := func(text, screen string) map[string]any {
		return map[string]any{"call": []any{"agent.prompt", map[string]any{"target": "hc:t1", "text": text}},
			"send": map[string]any{"started": true}, "screens": map[string]any{"t1": []any{screen}}, "onType": shut}
	}
	asked := prompt("what is 2+2?", goalPromptWide)
	asked["asked"] = []any{"t1"}
	out := goalRun(t, t.TempDir(), map[string]any{"terminals": []any{codexTerm()}, "steps": []any{
		prompt("what is 2+2?", goalPromptWide),
		prompt("what is 2+2?", goalPromptNarrow),
		asked,
		prompt("/goal clear", goalPromptWide),
		prompt("what is 2+2?", goalPromptClosed),
		prompt("what is 2+2?", goalPromptWorking),
	}})
	for i, s := range out[:3] {
		e, m := strings.Index(s, esc), strings.Index(s, `["send",7000,"t1","what is 2+2?"]`)
		if strings.Contains(s, `"error"`) || e < 0 || m < e || strings.Count(s, esc) != 1 {
			t.Errorf("step %d: want one Esc, then the message: %s", i, s)
		}
	}
	if s := out[3]; strings.Count(s, esc) != 1 || strings.Index(s, `["type","t1","/goal clear"`) < strings.Index(s, esc) {
		t.Errorf("a slash command: %s", s)
	}
	for _, i := range []int{4, 5} {
		if s := out[i]; strings.Contains(s, esc) || !strings.Contains(s, `["send",7000,"t1","what is 2+2?"]`) {
			t.Errorf("step %d: no popup, no Esc: %s", i, s)
		}
	}
}

// TestGoalPromptWaitedForAfterResume: Codex opens the popup a moment after
// it starts. A message right behind the resume waits for it when the
// thread's goal is stopped, and only then.
func TestGoalPromptWaitedForAfterResume(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", "file:"+filepath.Join(home, ".codex", "goals_1.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		"CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY NOT NULL, goal_id TEXT NOT NULL, objective TEXT NOT NULL, status TEXT NOT NULL, token_budget INTEGER, tokens_used INTEGER NOT NULL DEFAULT 0, time_used_seconds INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)",
		"INSERT INTO thread_goals VALUES ('paused','g','o','paused',NULL,0,0,1,1),('limited','g','o','usage_limited',NULL,0,0,1,1),('active','g','o','active',NULL,0,0,1,1)",
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	db.Close()
	src := NewCoreSource(&ccall2HC{}, CoreSourceOptions{Home: home})
	for _, c := range []struct {
		pane string
		args []string
		want float64
	}{
		{"t1", []string{"resume", "paused"}, goalAskMS},
		{"t1", []string{"-m", "gpt-6.2-sol", "resume", "limited"}, goalAskMS},
		{"t1", []string{"resume", "active"}, 0},
		{"t1", []string{"resume", "none"}, 0},
		{"t1", []string{"-m", "gpt-6.2-sol"}, 0},
		{"far/t1", []string{"resume", "paused"}, goalAskFarMS},
	} {
		if got := src.goalAskFor(c.pane, c.args); got != c.want {
			t.Errorf("goalAskFor(%s, %v) = %v, want %v", c.pane, c.args, got, c.want)
		}
	}

	hc := &ccall2HC{terminals: []any{}, screens: obj("t1", []any{goalPromptClosed, goalPromptClosed, goalPromptWide}), gets: map[string]int{},
		step: jsonx.NewObject()}
	clock := 1_000.0
	src = NewCoreSource(hc, CoreSourceOptions{Home: home, Now: func() float64 { return clock }, Sleep: func(ms int) { clock += float64(ms) }})
	raw, _ := json.Marshal(codexTerm())
	term, err := jsonx.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	hc.terminals = []any{term}
	src.typing.goalAsk["t1"] = clock + goalAskMS
	hc.step = obj("send", obj("started", true), "onType", obj("t1", obj("screens", []any{goalPromptClosed})))
	if _, err := src.Call("agent.prompt", obj("target", "hc:t1", "text", "hi"), time.Second); err != nil {
		t.Fatal(err)
	}
	calls := jsonx.MarshalString(hc.calls)
	if e := strings.Index(calls, `["type","t1","\u001b"`); e < 0 || strings.Index(calls, `["send",1000,"t1","hi"]`) < e {
		t.Errorf("sent before the popup came: %s", calls)
	}
	// The next message waits for nothing.
	at := clock
	hc.calls = nil
	if _, err := src.Call("agent.prompt", obj("target", "hc:t1", "text", "again"), time.Second); err != nil {
		t.Fatal(err)
	}
	if clock != at || strings.Contains(jsonx.MarshalString(hc.calls), `\u001b`) {
		t.Errorf("a later message waited %v ms: %s", clock-at, jsonx.MarshalString(hc.calls))
	}
}

// TestOldHerdrClosesGoalPrompt: the same on a pane of the old herdr.
func TestOldHerdrClosesGoalPrompt(t *testing.T) {
	for _, c := range []struct {
		target, agent, screen string
		read, esc             bool
	}{
		{"1-1", "codex", goalPromptWide, true, true},
		{"codex-ab12", "", goalPromptWide, true, true},
		{"1-1", "codex", goalPromptClosed, true, false},
		{"1-1", "claude", goalPromptWide, false, false},
	} {
		var methods []string
		r := &CallRouter{
			Old: func(method string, params any, _ time.Duration) (any, error) {
				methods = append(methods, method)
				if method == "agent.read" {
					return obj("read", obj("text", c.screen)), nil
				}
				return jsonx.NewObject(), nil
			},
			Snapshot: func() *jsonx.Object { return obj("panes", []any{obj("pane_id", "1-1", "agent", c.agent)}) },
			Sleep:    func(int) {},
		}
		if _, err := r.toBackend("agent.prompt", obj("target", c.target, "text", "hi"), time.Second); err != nil {
			t.Fatal(err)
		}
		want := []string{}
		if c.read {
			want = append(want, "agent.read")
		}
		if c.esc {
			want = append(want, "agent.send_keys")
		}
		want = append(want, "agent.prompt")
		if strings.Join(methods, " ") != strings.Join(want, " ") {
			t.Errorf("%s %s: %v, want %v", c.target, c.agent, methods, want)
		}
	}
}
