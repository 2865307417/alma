package herdr

// The exit sweep's lost terminals: a chat whose terminal ended with its
// agent (corelost.go) gets a new shell in its tab and is asleep there, so
// its workspace stays in the lists and the next message opens its session
// again, as for an agent that quit by itself.

import (
	"sort"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

const (
	// reopenPerTick: a person can have many tabs, and starting every shell
	// at once stalls the computer (corerest.go).
	reopenPerTick = 4
	// lostForMS is how long a lost pane is tried for; the sleep list and
	// AgentExits forget a missing pane after as long.
	lostForMS = 5 * 60_000
	// reopenAgainMS: a shell that ends again this soon after it was opened
	// is left.
	reopenAgainMS = 60 * 60_000
)

// livePane is a pane as the last tick saw it.
type livePane struct {
	cwd string
	// typed: the person had typed into its terminal just before.
	typed bool
}

// gonePane is a pane the snapshot no longer has.
type gonePane struct {
	livePane
	// seen: it was live this run, not only on disk from the last one.
	seen   bool
	since  float64
	failed bool
}

// reopenLost opens a shell again for the terminals that ended though nobody
// closed them, and puts the chats that ran in them asleep. A plain shell
// comes back only when others ended with it: alone, somebody left it.
// Answers how many it opened.
func (w *SleepSweep) reopenLost(panes []*jsonx.Object) int {
	if w.Lost == nil || w.Reopen == nil {
		return 0
	}
	c := w.Calls
	now := c.now()
	live := map[string]livePane{}
	sessions := map[string]bool{}
	for _, p := range panes {
		if s := sessionKey(p); s != "" {
			sessions[s] = true
		}
		id, _ := p.Val("pane_id").(string)
		if !localCorePane(id) {
			continue
		}
		cwd, _ := p.Val("cwd").(string)
		live[id] = livePane{cwd: cwd, typed: w.typedInto(id)}
	}
	if w.gone == nil {
		// What was lost while Alma was closed: the chats it remembers.
		w.gone, w.reopened = map[string]*gonePane{}, map[string]float64{}
		for _, id := range w.Exits.IDs() {
			w.gone[id] = &gonePane{since: now}
		}
		for _, e := range c.Asleep.List() {
			id, _ := e.Val("pane_id").(string)
			w.gone[id] = &gonePane{since: now}
		}
	}
	for id, p := range w.live {
		if _, on := live[id]; !on {
			w.gone[id] = &gonePane{livePane: p, seen: true, since: now}
		}
	}
	w.live = live
	for id, g := range w.gone {
		if _, on := live[id]; on || !localCorePane(id) || now-g.since > lostForMS {
			delete(w.gone, id)
		}
	}
	if len(w.gone) == 0 {
		return 0
	}
	lost, err := w.Lost()
	if err != nil {
		return 0 // asked again at the next tick
	}
	byID := map[string]LostPane{}
	for _, l := range lost {
		byID[l.PaneID] = l
	}
	var ids []string
	for id, g := range w.gone {
		l, isLost := byID[id]
		at, again := w.reopened[id]
		entry, asleep := w.lostChat(id)
		switch {
		case !isLost, has(w.Closing, id), has(w.Restarting, id):
		case again && now-at < reopenAgainMS:
			w.warnf("[herdr] %s's shell ended again; not opened again", id)
		case !l.Together && (entry == nil || g.typed || w.typedInto(id) || (!asleep && w.Exits.Gone(id))):
			// They left it.
		case entry == nil && !g.seen:
			// A shell from an earlier run, whose place may be taken.
		case entry != nil && sessions[sessionKey(entry)]:
			// Its session runs in another pane already.
		default:
			ids = append(ids, id)
			continue
		}
		delete(w.gone, id)
	}
	// Those that failed last, so they don't hold up the others.
	sort.Slice(ids, func(i, j int) bool {
		if a, b := w.gone[ids[i]].failed, w.gone[ids[j]].failed; a != b {
			return b
		}
		return ids[i] < ids[j]
	})
	if len(ids) > reopenPerTick {
		// The others wait for a later tick, however long hundreds take.
		for _, id := range ids[reopenPerTick:] {
			if g := w.gone[id]; !g.failed {
				g.since = now
				c.KeepAsleep(id)
			}
		}
		ids = ids[:reopenPerTick]
	}
	opened := 0
	for _, id := range ids {
		g := w.gone[id]
		entry, asleep := w.lostChat(id)
		cwd := g.cwd
		if entry != nil {
			if d, _ := entry.Val("cwd").(string); d != "" {
				cwd = d
			}
		}
		if cwd == "" {
			cwd = byID[id].Cwd
		}
		pane, tab, workspace, err := w.Reopen(id, cwd)
		if err != nil {
			if !g.failed {
				g.failed = true
				w.warnf("[herdr] open %s's shell again: %v", id, err)
			}
			if e, ok := asRPCError(err); ok && e.Code == "tab_not_found" {
				delete(w.gone, id)
			}
			continue
		}
		delete(w.gone, id)
		w.reopened[pane] = now
		opened++
		if entry == nil {
			c.logf("[herdr] %s's shell ended with others; opened again as %s", id, pane)
			continue
		}
		e := obj("pane_id", pane, "tab_id", tab, "workspace_id", workspace)
		if asleep {
			e = entry.Clone()
			e.Set("pane_id", pane)
			e.Set("tab_id", tab)
			e.Set("workspace_id", workspace)
			e.Set("asleep", true)
		} else {
			exitedAgent(e, entry, now)
		}
		entry = e
		c.Asleep.Add(entry)
		c.Asleep.Remove(id)
		w.Exits.Forget(id)
		c.logf("[herdr] %s's terminal ended with its %s; opened again as %s, asleep on %s", id, jsonx.ToString(entry.Val("agent")), pane, jsonx.ToString(routeField(entry, "agent_session", "value")))
	}
	return opened
}

// lostChat is the chat a gone pane had: its entry in the sleep list (asleep)
// or the agent it ran (nil for neither).
func (w *SleepSweep) lostChat(id string) (entry *jsonx.Object, asleep bool) {
	if e := w.Calls.Asleep.Get(id); e != nil {
		return e, true
	}
	return w.Exits.Get(id), false
}

// sessionKey is a pane's or an entry's agent session ("" for none).
func sessionKey(o *jsonx.Object) string {
	v := routeField(o, "agent_session", "value")
	if !jsonx.Truthy(v) {
		return ""
	}
	return jsonx.ToString(v)
}
