package herdr

// The phone's Live Activity for herdr's agents (live-activity.ts): how many
// are working, how many wait on the user, and the one that matters most.
// The phone starts it and hands over its push token; from then on the Mac
// keeps it current through the relay. Ending it gives the token up.

import (
	"math"
	"os"
	"path/filepath"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/yetone/alma/server-go/internal/authbase"
	"github.com/yetone/alma/server-go/internal/jsonx"
)

const (
	// activityListed is LISTED: as many agents as the lock screen has room for.
	activityListed = 3
	// activityTitleMax is TITLE_MAX.
	activityTitleMax = 80
	// ActivityUpdateGapMS is UPDATE_GAP_MS: pushes are this far apart unless
	// an agent starts to wait on the user.
	ActivityUpdateGapMS = 3_000
	// ActivityLingerS is LINGER_S: how long an ended activity stays on the
	// lock screen.
	ActivityLingerS = 15 * 60
)

// jsUpperFirst is s.charAt(0).toUpperCase() + s.slice(1). A first letter
// JS uppercases to more than one (ß) keeps Go's single-letter mapping.
func jsUpperFirst(s string) string {
	r, n := utf8.DecodeRuneInString(s)
	if r == utf8.RuneError || r >= 0x10000 {
		// charAt(0) is half a surrogate pair, which toUpperCase keeps.
		return s
	}
	return string(unicode.ToUpper(r)) + s[n:]
}

// ActivityState is activityState: the activity's content-state for a
// snapshot, the same rule the phone draws its first state with
// (AgentsActivity.swift). turns names each pane's latest turn (may be nil).
func ActivityState(snapshot any, turns map[string]string) *jsonx.Object {
	var agents, blocked, working []*jsonx.Object
	for _, pv := range asAnyList(ccGet(snapshot, "panes")) {
		p := objOf(pv)
		if p == nil || !jsonx.Truthy(p.Val("agent")) {
			continue
		}
		agents = append(agents, p)
		switch p.Val("agent_status") {
		case "blocked":
			// A pane auto-snoozed on a usage limit or manually snoozed does not
			// wait on the user on the lock screen.
			if sr := objOf(p.Val("scheduled_resume")); sr != nil {
				if at, ok := sr.Val("send_at").(float64); ok && at > 0 {
					continue
				}
			}
			blocked = append(blocked, p)
		case "working":
			working = append(working, p)
		}
	}
	tabs := asAnyList(ccGet(snapshot, "tabs"))
	workspaces := asAnyList(ccGet(snapshot, "workspaces"))
	find := func(list []any, key string, want any) *jsonx.Object {
		for _, v := range list {
			if o := objOf(v); o != nil && jsSame(o.Val(key), want) {
				return o
			}
		}
		return nil
	}
	row := func(p *jsonx.Object) *jsonx.Object {
		var title any
		if id, ok := p.Val("pane_id").(string); ok && turns[id] != "" {
			title = turns[id]
		} else if jsonx.Truthy(p.Val("turn_title")) {
			title = p.Val("turn_title")
		} else if tab := find(tabs, "tab_id", p.Val("tab_id")); tab != nil {
			if jsonx.Truthy(tab.Val("label")) {
				title = tab.Val("label")
			} else {
				n := ""
				if v := tab.Val("number"); v != nil {
					n = jsonx.ToString(v)
				}
				title = jsTrim("Tab " + n)
			}
		} else {
			title = ""
		}
		if s, ok := title.(string); ok {
			// A cut inside a surrogate pair drops its half (Node keeps a lone one).
			title, _ = utf16Prefix(s, activityTitleMax)
		}
		var workspace any = ""
		if w := find(workspaces, "workspace_id", p.Val("workspace_id")); w != nil && jsonx.Truthy(w.Val("label")) {
			workspace = w.Val("label")
		}
		agent := ""
		if s, ok := p.Val("agent").(string); ok {
			agent = jsUpperFirst(s)
		}
		status := p.Val("agent_status")
		if status == nil {
			status = "idle"
		}
		return obj("title", title, "workspace", workspace, "agent", agent, "status", status)
	}
	listed := []any{}
	for _, p := range append(append([]*jsonx.Object{}, blocked...), working...) {
		if len(listed) == activityListed {
			break
		}
		listed = append(listed, row(p))
	}
	state := obj("working", float64(len(working)), "blocked", float64(len(blocked)),
		"workspace", "", "agent", "", "title", "", "status", "idle", "agents", listed)
	if len(listed) > 0 {
		top := listed[0].(*jsonx.Object)
		for _, k := range []string{"workspace", "agent", "title", "status"} {
			state.Set(k, top.Val(k))
		}
	}
	return state
}

// LiveActivityOptions are HerdrLiveActivity's file, send and clock.
type LiveActivityOptions struct {
	// File keeps the token across runs (live-activity.json).
	File string
	// Send pushes {...token, payload: {aps}, priority} through the relay
	// (onLiveActivity); it is called outside the activity's lock.
	Send func(push *jsonx.Object)
	// Now is Date.now (nil: the clock); After is setTimeout (nil:
	// time.AfterFunc).
	Now   func() float64
	After func(ms float64, f func()) (stop func())
}

// LiveActivity is HerdrLiveActivity.
type LiveActivity struct {
	o LiveActivityOptions

	mu          sync.Mutex
	token       *jsonx.Object
	last        string
	hasLast     bool
	lastBlocked float64
	sentAt      float64
	pending     func()
	pendingMark *int
	latest      any
	hasLatest   bool
	turns       map[string]string
}

// NewLiveActivity reads the token kept in o.File (none when it can't be read).
func NewLiveActivity(o LiveActivityOptions) *LiveActivity {
	a := &LiveActivity{o: o, turns: map[string]string{}}
	if raw, err := os.ReadFile(o.File); err == nil {
		if v, err := jsonx.Parse(raw); err == nil {
			if t := objOf(v); t != nil {
				if _, ok := t.Val("token").(string); ok {
					a.token = t
				}
			}
		}
	}
	return a
}

func (a *LiveActivity) now() float64 {
	if a.o.Now != nil {
		return a.o.Now()
	}
	return sleepNowMS()
}

func (a *LiveActivity) after(ms float64, f func()) func() {
	if a.o.After != nil {
		return a.o.After(ms, f)
	}
	t := time.AfterFunc(time.Duration(ms*float64(time.Millisecond)), f)
	return func() { t.Stop() }
}

// Active is active: whether the phone has an activity running.
func (a *LiveActivity) Active() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.token != nil
}

// Token is the registered token, nil for none.
func (a *LiveActivity) Token() *jsonx.Object {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.token == nil {
		return nil
	}
	return a.token.Clone()
}

// Register is register: the phone's new activity and its token
// ({token, environment}).
func (a *LiveActivity) Register(token *jsonx.Object, snapshot any) {
	a.mu.Lock()
	a.token = token.Clone()
	a.hasLast = false
	a.lastBlocked = jsonx.ToNumber(ActivityState(snapshot, nil).Val("blocked"))
	a.save()
	push := a.updateLocked(snapshot)
	a.mu.Unlock()
	a.send(push)
}

// SetTurnTitle is setTurnTitle: a pane's latest turn got its name; the
// activity shows it if the pane is listed.
func (a *LiveActivity) SetTurnTitle(paneID, title string) {
	a.mu.Lock()
	if t, ok := a.turns[paneID]; ok && t == title {
		a.mu.Unlock()
		return
	}
	a.turns[paneID] = title
	var push *jsonx.Object
	if a.hasLatest && a.latest != nil {
		push = a.updateLocked(a.latest)
	}
	a.mu.Unlock()
	a.send(push)
}

// Unregister is unregister: the activity ended on the phone (token "": any).
func (a *LiveActivity) Unregister(token string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.unregisterLocked(token)
}

func (a *LiveActivity) unregisterLocked(token string) {
	if token != "" && (a.token == nil || !jsSame(a.token.Val("token"), token)) {
		return
	}
	a.token = nil
	a.hasLast = false
	if a.pending != nil {
		a.pending()
	}
	a.pending, a.pendingMark = nil, nil
	a.save()
}

// Update is update: a new snapshot. Pushes only when what the activity
// shows changed, and a burst of changes goes out as one; an agent starting
// to wait on the user goes at once.
func (a *LiveActivity) Update(snapshot any) {
	a.mu.Lock()
	push := a.updateLocked(snapshot)
	a.mu.Unlock()
	a.send(push)
}

func (a *LiveActivity) send(push *jsonx.Object) {
	if push != nil && a.o.Send != nil {
		a.o.Send(push)
	}
}

func (a *LiveActivity) updateLocked(snapshot any) *jsonx.Object {
	if a.token == nil {
		return nil
	}
	a.latest, a.hasLatest = snapshot, true
	if panes, ok := ccGet(snapshot, "panes").([]any); ok {
		ids := map[any]bool{}
		for _, pv := range panes {
			ids[ccGet(pv, "pane_id")] = true
		}
		for id := range a.turns {
			if !ids[id] {
				delete(a.turns, id)
			}
		}
	}
	state := ActivityState(snapshot, a.turns)
	json := jsonx.MarshalString(state)
	if a.hasLast && json == a.last {
		return nil
	}
	blocked := jsonx.ToNumber(state.Val("blocked"))
	urgent := blocked > a.lastBlocked
	wait := a.sentAt + ActivityUpdateGapMS - a.now()
	if !urgent && wait > 0 {
		if a.pending == nil {
			mark := new(int)
			a.pendingMark = mark
			a.pending = a.after(wait, func() {
				a.mu.Lock()
				// A timer stopped as it fired still runs: only the pending one counts.
				if a.pendingMark != mark {
					a.mu.Unlock()
					return
				}
				a.pending, a.pendingMark = nil, nil
				push := a.updateLocked(a.latest)
				a.mu.Unlock()
				a.send(push)
			})
		}
		return nil
	}
	return a.pushLocked(state, json, urgent)
}

func (a *LiveActivity) pushLocked(state *jsonx.Object, json string, urgent bool) *jsonx.Object {
	if a.token == nil {
		return nil
	}
	timestamp := math.Floor(a.now() / 1000)
	end := jsonx.ToNumber(state.Val("working")) == 0 && jsonx.ToNumber(state.Val("blocked")) == 0
	event := "update"
	if end {
		event = "end"
	}
	aps := obj("timestamp", timestamp, "event", event, "content-state", state)
	if end {
		aps.Set("dismissal-date", timestamp+ActivityLingerS)
	}
	priority := 5.0
	if urgent || end {
		priority = 10
	}
	// No alert: the agent's own notification already buzzes.
	push := a.token.Clone()
	push.Set("payload", obj("aps", aps))
	push.Set("priority", priority)
	a.last, a.hasLast = json, true
	a.lastBlocked = jsonx.ToNumber(state.Val("blocked"))
	a.sentAt = a.now()
	if end {
		a.unregisterLocked("")
	}
	return push
}

func (a *LiveActivity) save() {
	if a.token == nil {
		_ = os.Remove(a.o.File)
		return
	}
	// The token only lasts this run when it can't be written.
	if err := os.MkdirAll(filepath.Dir(a.o.File), 0o755); err != nil {
		return
	}
	_ = authbase.WriteSecret(a.o.File, jsonx.Marshal(a.token))
}
