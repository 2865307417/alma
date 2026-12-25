package herdr

// Archived chats (archive.ts HerdrArchive): herdr tabs the user closed with
// Archive, kept on record so they can open them again, with the sleep
// settings kept in the same file. A chat is kept as the JSON object it was
// added as, so the file reads as Node writes it.

import (
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

// ArchiveSettings is when idle chats go to sleep (sleep.ts); kept in the
// archive's file.
type ArchiveSettings struct {
	SleepEnabled bool
	SleepMinutes float64
	ReapEnabled  bool
	ReapMinutes  float64
}

// DefaultArchiveSettings is DEFAULT_ARCHIVE_SETTINGS.
var DefaultArchiveSettings = ArchiveSettings{SleepEnabled: true, SleepMinutes: 30, ReapEnabled: true, ReapMinutes: 10}

// Object is the settings as the file and the API have them.
func (s ArchiveSettings) Object() *jsonx.Object {
	return obj("sleep_enabled", s.SleepEnabled, "sleep_minutes", s.SleepMinutes, "reap_enabled", s.ReapEnabled, "reap_minutes", s.ReapMinutes)
}

// CleanArchiveSettings is HerdrArchive.cleanSettings: v's fields where they
// are of the right type, clamped, the defaults otherwise.
func CleanArchiveSettings(v any) ArchiveSettings {
	d := DefaultArchiveSettings
	num := func(x any, lo, hi, def float64) float64 {
		if f, ok := x.(float64); ok && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return math.Min(hi, math.Max(lo, f))
		}
		return def
	}
	flag := func(x any, def bool) bool {
		if b, ok := x.(bool); ok {
			return b
		}
		return def
	}
	return ArchiveSettings{
		SleepEnabled: flag(ccGet(v, "sleep_enabled"), d.SleepEnabled),
		SleepMinutes: jsRound(num(ccGet(v, "sleep_minutes"), 5, 24*60, d.SleepMinutes)),
		ReapEnabled:  flag(ccGet(v, "reap_enabled"), d.ReapEnabled),
		ReapMinutes:  jsRound(num(ccGet(v, "reap_minutes"), 1, 24*60, d.ReapMinutes)),
	}
}

// OpenSession is an agent's session open in a pane.
type OpenSession struct{ Agent, Session string }

// HerdrArchive is the archived chats' list and its file.
type HerdrArchive struct {
	file string
	// Suffix is the id's random part (nil: six base-36 digits).
	Suffix func() string

	mu     sync.Mutex
	chats  []*jsonx.Object
	prefs  ArchiveSettings
	hidden []string
}

// NewHerdrArchive reads the list from file (none when it can't be read).
func NewHerdrArchive(file string) *HerdrArchive {
	a := &HerdrArchive{file: file}
	var f *jsonx.Object
	if raw, err := os.ReadFile(file); err == nil {
		if v, err := jsonx.Parse(raw); err == nil {
			f = objOf(v)
		}
	}
	a.prefs = CleanArchiveSettings(ccGet(f, "settings"))
	// Node fails on a chats field that is neither a list nor null; here it is none.
	for _, c := range asAnyList(ccGet(f, "chats")) {
		if chat := cleanArchivedChat(c); chat != nil {
			a.chats = append(a.chats, chat)
		}
	}
	for _, k := range asAnyList(ccGet(f, "hidden")) {
		if s, ok := k.(string); ok {
			a.hidden = append(a.hidden, s)
		}
	}
	return a
}

// ArchivedForRoom is the reason of a sleeping chat Alma archived to free its
// terminal (ptyroom.go). It stays archived; one archived as "auto", by the
// old idle sweep, opens again asleep (runtime_restore.go).
const ArchivedForRoom = "room"

// roomSince is 2026-12-21, when Alma began to archive for room. It called
// that "auto" too at first, so each such chat was opened again within a
// minute and archived again (Discord: Asty). The idle sweep was gone by then.
const roomSince = 1_797_811_200_000

func cleanArchivedChat(v any) *jsonx.Object {
	o := objOf(v)
	if o == nil {
		return nil
	}
	str := func(k string) string { s, _ := o.Val(k).(string); return s }
	if str("id") == "" || str("agent") == "" || str("session") == "" {
		return nil
	}
	numOr := func(k string, def any) any {
		if f, ok := o.Val(k).(float64); ok {
			return f
		}
		return def
	}
	strOrNull := func(k string) any {
		if s, ok := o.Val(k).(string); ok {
			return s
		}
		return nil
	}
	at, _ := o.Val("archived_at").(float64)
	reason := "auto"
	switch v := o.Val("reason"); {
	case v == "manual", v == ArchivedForRoom:
		reason = v.(string)
	case v == "auto" && at >= roomSince:
		reason = ArchivedForRoom
	}
	args := []any{}
	for _, a := range asAnyList(o.Val("args")) {
		if s, ok := a.(string); ok {
			args = append(args, s)
		}
	}
	return obj(
		"id", str("id"),
		"archived_at", numOr("archived_at", 0.0),
		"reason", reason,
		"workspace_id", str("workspace_id"),
		"workspace", str("workspace"),
		"folder", strOrNull("folder"),
		"tab", str("tab"),
		"title", str("title"),
		"agent", str("agent"),
		"session", str("session"),
		"cwd", strOrNull("cwd"),
		"args", args,
		"last_active_at", numOr("last_active_at", nil),
	)
}

func archiveKey(agent, session any) string {
	return jsonx.ToString(agent) + "\n" + jsonx.ToString(session)
}

// KnownSessions is knownSessions: the sessions on the list, and the past
// ones removed from it.
func (a *HerdrArchive) KnownSessions() map[string]bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := map[string]bool{}
	for _, c := range a.chats {
		out[archiveKey(c.Val("agent"), c.Val("session"))] = true
	}
	for _, k := range a.hidden {
		out[k] = true
	}
	return out
}

// Hide takes a past session off the list for good (its session stays on
// disk).
func (a *HerdrArchive) Hide(agent, session string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	key := agent + "\n" + session
	for _, k := range a.hidden {
		if k == key {
			return
		}
	}
	a.hidden = append([]string{key}, a.hidden...)
	if len(a.hidden) > 2_000 {
		a.hidden = a.hidden[:2_000]
	}
	a.save()
}

func copyChat(c *jsonx.Object) *jsonx.Object {
	out := c.Clone()
	if args, ok := c.Val("args").([]any); ok {
		out.Set("args", append([]any{}, args...))
	}
	return out
}

// List is list: copies of the chats, newest first.
func (a *HerdrArchive) List() []*jsonx.Object {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make([]*jsonx.Object, len(a.chats))
	for i, c := range a.chats {
		out[i] = copyChat(c)
	}
	return out
}

// Count is count.
func (a *HerdrArchive) Count() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.chats)
}

// Get is get: the chat with this id (the list's own object), nil for none.
func (a *HerdrArchive) Get(id string) *jsonx.Object {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, c := range a.chats {
		if jsSame(c.Val("id"), id) {
			return c
		}
	}
	return nil
}

// Settings is settings.
func (a *HerdrArchive) Settings() ArchiveSettings {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.prefs
}

// SetSettings is setSettings: change over the settings, cleaned and saved.
func (a *HerdrArchive) SetSettings(change *jsonx.Object) ArchiveSettings {
	a.mu.Lock()
	defer a.mu.Unlock()
	merged := a.prefs.Object()
	if change != nil {
		for _, k := range change.Keys() {
			merged.Set(k, change.Val(k))
		}
	}
	a.prefs = CleanArchiveSettings(merged)
	a.save()
	return a.prefs
}

func randomSuffix() string {
	// Math.random().toString(36).slice(2, 8): up to six base-36 digits.
	s := strconv.FormatInt(rand.Int63n(36*36*36*36*36*36), 36)
	return strings.Repeat("0", 6-len(s)) + s
}

// Add is add: puts a chat first, one archived before for the same session
// replaced; a chat without an id gets one.
func (a *HerdrArchive) Add(chat *jsonx.Object) *jsonx.Object {
	a.mu.Lock()
	defer a.mu.Unlock()
	entry := chat.Clone()
	if !jsonx.Truthy(chat.Val("id")) {
		suffix := a.Suffix
		if suffix == nil {
			suffix = randomSuffix
		}
		entry.Set("id", archiveIDTime(chat.Val("archived_at"))+"-"+suffix())
	} else {
		entry.Set("id", chat.Val("id"))
	}
	chats := []*jsonx.Object{entry}
	for _, c := range a.chats {
		if !(jsSame(c.Val("agent"), entry.Val("agent")) && jsSame(c.Val("session"), entry.Val("session"))) {
			chats = append(chats, c)
		}
	}
	a.chats = chats
	a.save()
	return entry
}

// archiveIDTime is archived_at.toString(36) for the whole milliseconds a
// chat is archived at.
func archiveIDTime(v any) string {
	f := jsonx.ToNumber(v)
	if f == math.Trunc(f) && math.Abs(f) < 1<<53 {
		return strconv.FormatInt(int64(f), 36)
	}
	return jsonx.FormatNumber(f)
}

// Remove is remove: whether a chat with this id was on the list.
func (a *HerdrArchive) Remove(id string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	left := a.chats[:0:0]
	for _, c := range a.chats {
		if !jsSame(c.Val("id"), id) {
			left = append(left, c)
		}
	}
	if len(left) == len(a.chats) {
		return false
	}
	a.chats = left
	a.save()
	return true
}

// ForgetSessions is forgetSessions: a session that is open again (reopened
// by hand, resumed in a terminal) leaves the list; whether one did.
func (a *HerdrArchive) ForgetSessions(open []OpenSession) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(open) == 0 || len(a.chats) == 0 {
		return false
	}
	keys := map[string]bool{}
	for _, o := range open {
		keys[o.Agent+"\n"+o.Session] = true
	}
	left := a.chats[:0:0]
	for _, c := range a.chats {
		if !keys[archiveKey(c.Val("agent"), c.Val("session"))] {
			left = append(left, c)
		}
	}
	if len(left) == len(a.chats) {
		return false
	}
	a.chats = left
	a.save()
	return true
}

func (a *HerdrArchive) save() {
	chats := make([]any, len(a.chats))
	for i, c := range a.chats {
		chats[i] = c
	}
	hidden := make([]any, len(a.hidden))
	for i, k := range a.hidden {
		hidden[i] = k
	}
	// The list only lasts this run when it can't be written.
	if err := os.MkdirAll(filepath.Dir(a.file), 0o755); err != nil {
		return
	}
	_ = os.WriteFile(a.file, jsonx.Marshal(obj("settings", a.prefs.Object(), "chats", chats, "hidden", hidden)), 0o644)
}

// ResumableAgentOf is resumableAgentOf: the agent a pane's session opens
// with (omp's session goes out as pi's), "" for none.
func ResumableAgentOf(p *jsonx.Object) string {
	var agent any
	if p.Val("agent") == "omp" {
		agent = "omp"
	} else {
		agent = routeField(p, "agent_session", "agent")
		if agent == nil {
			agent = p.Val("agent")
		}
	}
	if s, ok := agent.(string); ok && isResumable(s) {
		return s
	}
	return ""
}
