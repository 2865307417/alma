// Package app is the native Alma desktop UI: state, backend sync and views.
//
// Threading: every field of App is owned by the UI (main) thread. Network
// goroutines hand results back with win.Update, never by touching state.
//
// Thread message state follows CLAUDE.md's ledger rules (postmortem/011):
// a thread's message list only changes through setMessages, which takes
// a list that came out of the ledger (Merge / ReconcileSnapshot) and runs
// the vanish guard on the transition.
package app

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/markdown"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/ledger"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// maxLiveThreads bounds how many visited threads keep live state.
const maxLiveThreads = 12

// threadState is one thread's live, ledger-governed message state.
type threadState struct {
	id     string
	data   *api.ThreadWithMessages // nil until the entry fetch lands
	ledger *ledger.Ledger
	accs   map[string]*api.Accumulator
	early  map[string][]api.Delta // deltas that came before their message

	entryFence  int64
	lastApplied *int64
	loading     bool
	fetching    int  // thread fetches in flight
	slow        bool // the loading watchdog has fired: say it is still loading
	gaveUp      bool // the watchdog stopped: say so, with Retry
	err         string
	lastError   string
	lastErrKey  string // the provider whose key the last error refused (a1_main.go)
	list        ui.ListState
	usedAt      int64
	lt          ltWindow // lt_window.go: how much of a long thread is held
}

// App is the whole UI state.
type App struct {
	win    *mygo.Window
	post   func(func()) // tests: where update sends work when there is no window
	qh     quitHold     // ux14_quithold.go
	client *api.Client
	socket *api.Socket
	ctx    context.Context
	cancel context.CancelFunc
	hds    hdsState      // herdr side (hds_state.go)
	rc     rcState       // the Alma side on another computer (rc_host.go)
	rcb    rcBrowseState // its folder browser (rc_browse.go)
	n3a    n3aState      // replies, reactions, herdr chat cards (n3a_state.go)
	y2     y2State       // typing indicator: compaction result, analysis stages (y2_origin.go)

	backendErr string
	connected  bool

	threads      []api.Thread
	threadsReady bool
	generating   map[string]bool
	titleShown   string                   // the window's title as last set (ux22_title.go)
	awakeRelease func()                   // the hold on idle sleep while replies run (ux22_awake.go)
	ux1Stops     map[string]*ux1StopState // a Stop in flight per thread (ux1_stop.go)
	ux1TypedAt   time.Time                // the composer's last edit (ux1_keys.go)
	unread       map[string]bool
	states       map[string]*threadState

	current string  // thread id; "" = home / new chat
	cv      cvState // chat view chrome: routes, title meta, gauge, timeline (chatview_*.go)

	crew cvCrewState // agent crew pill + panel (chatview_crew.go)

	n1    n1State   // origin/main renderer catch-up (n1_*.go)
	ux2   ux2State  // persistent drafts (ux2_*.go)
	ux7   ux7State  // undoable deletes (ux7_undo.go)
	ux3   ux3State  // ⌘1–9 thread jumps (ux3_jump.go)
	ux4   ux4State  // the Reconnecting… pill (ux4_conn.go)
	ux59  ux59State // attachment paths for drag-out (ux59_dragout.go)
	ux30G ux30Guard
	ux33  map[string]*ux33Limit // ux33_usage_limit.go  // approvals held while typing (ux30_redirect.go)
	stash stashState            // the prompt stash (composer_stash.go)
	swipe swipeState            // two-finger back/forward swipes (ux11_swipe.go)
	find  findState             // find in thread (ux12_find.go)
	// hdc_changed.go: a turn's changed files shown / showing all, a file's
	// diff turned from how it starts.
	hdcChangedShown, hdcChangedAll, hdcChangedFlip map[string]bool

	gd1 gd1State // the launch target and client-only mode (gd1_launch.go)

	cvs cvSplitState // split panes (chatview_split.go)

	sp spState // speech input (speech.go)

	models        []api.Model
	modelsGen     int // bumped on every models load (cmpLoadModels refetches capabilities)
	defaultModel  string
	favoriteModel []string
	themeSetting  string // light | dark | system
	draftModel    string // model picked before a thread exists

	// view state
	sidebarShown bool
	sbNarrow     sbNarrowState // sidebar_narrow.go
	sidebarWidth float32
	threadList   ui.ListState
	filter       string
	renaming     string
	renameText   string
	draft        map[string]string
	md           markdown.Options
	toasts       []*toastItem
	toastSeq     int
	n4Swapped    bool // n4_swtoast.go
	toastTick    time.Time
	toastHover   bool
	reminderIn   bool
	openTools    map[string]bool

	navBack, navFwd []string

	menu          *threadMenuState
	modelMenuOpen bool
	cmp           cmpState // the composer (composer_state.go)
	modelFilter   string
	msgMenu       string
	// Presences keep each menu built through its exit animation.
	menuShown          threadMenuState
	menuPres, morePres presence
	modelPres          presence
	msgMenuLast        string
	msgMenuH           float32
	msgFlash           string // the menu row showing its success state
	msgFlashUntil      time.Time
	msgBranching       bool
	copiedMsg          string
	copiedUntil        time.Time
	modelMenuH         float32
	settingsOpen       bool
	sw                 settingsWindow
	showExternal       bool
	sidebarMode        string

	armedDelete  string
	armedAt      time.Time
	armedHovered bool

	selectMode bool
	selected   map[string]bool
	// goneThreads tombstones deleted threads: a late rename echo,
	// thread_updated or list fetch must not bring one back.
	goneThreads map[string]bool
	// ux17SettledFrom is the status each thread ⌘⇧S marked Done had
	// (ux17_settle.go).
	ux17SettledFrom map[string]string
	// ux25SettleTimer is set once the hourly auto-settle pass is running.
	ux25SettleTimer bool

	gb1 gb1State // analytics: the route last pageviewed, the loading watchdog (gb1_analytics.go)

	// sb is the sidebar's own state (sidebar_state.go).
	sb sbState

	pal            paletteState
	ps             psState        // project search, ux18_search.go
	th             thState        // theme picker, ux19_theme.go
	f6             f6State        // F6 between the window's parts, ux19_focus.go
	menus          menusState     // menus_more.go, menus_sys.go
	settingsTree   map[string]any // the decoded settings, for the palette's toggles
	launchTC       map[string]any // themeConfig read before the backend answered (gd1_launch_theme.go)
	settingsTab    string
	settingsAnchor string

	as *asService // Appshots (as_service.go)

	ctxUsage map[string]*api.ContextUsage
	ctxKey   string

	incognito bool
	mdDark    bool
	msgUI     msgUIState
	msgPend   *msgPendState
	copiedAt  map[string]time.Time

	toolModel              string
	toolModelKnown         bool
	toolModelDismissed     bool
	toolModelDismissLoaded bool

	qw qwState // secondary windows A: Quick Chat, Share (qw_*.go)

	tk tkState // Task tool and composer gaps (tk_*.go)

	mp mpState // motion parity (mp_*.go)
}

// New creates the app state.
func New() *App {
	x1InitLanguage() // x1_locale.go: LanguageDetector before settings load
	ctx, cancel := context.WithCancel(context.Background())
	a := &App{
		ctx: ctx, cancel: cancel,
		generating:   map[string]bool{},
		unread:       map[string]bool{},
		states:       map[string]*threadState{},
		draft:        map[string]string{},
		openTools:    map[string]bool{},
		selected:     map[string]bool{},
		goneThreads:  map[string]bool{},
		ctxUsage:     map[string]*api.ContextUsage{},
		copiedAt:     map[string]time.Time{},
		sidebarShown: true,
		sidebarWidth: 260,
		themeSetting: "system",
	}
	theme.RegisterFonts()
	a.md.Reveal = &markdown.Reveal{Unit: markdown.ByWord}
	a.threadList.Key = func(i int) any { return a.visibleThreads()[i].ID }
	return a
}

// Attach binds the window the app draws into.
func (a *App) Attach(w *mygo.Window) { a.win = w }

// SetBackendError shows why the backend could not start.
func (a *App) SetBackendError(err error) { a.backendErr = err.Error() }

// Close stops background work.
func (a *App) Close() {
	if a.rc.parent == nil {
		a.ux7Flush() // deletes still waiting out their Undo (ux7_undo.go)
	}
	a.cancel()
	if a.awakeRelease != nil {
		a.awakeRelease()
		a.awakeRelease = nil
	}
	for id := range a.rc.kids {
		a.rc.kids[id].Close()
	}
	if a.rc.parent != nil {
		if a.socket != nil {
			a.socket.Close()
		}
		return
	}
	a.asClose() // Appshots: disarm the daemon's tap (as_service.go)
	a.z5LayoutResetDrop()
	if a.socket != nil {
		a.socket.Close()
	}
}

// update runs fn on the UI thread (or now, in tests without a window).
func (a *App) update(fn func()) {
	switch {
	case a.win != nil:
		a.win.Update(func() {
			fn()
			a.ux22AwakeSync()
			if a.sw.win != nil {
				a.sw.win.Invalidate() // the Settings window reads the same state
			}
			a.gwInvalidate() // so do the secondary windows (gw_state.go)
		})
	case a.post != nil:
		a.post(func() { fn(); a.ux22AwakeSync() })
	default:
		fn()
		a.ux22AwakeSync()
	}
}

// Connect starts syncing with the backend at base. Safe from any goroutine.
func (a *App) Connect(base string) {
	client := api.NewClient(base)
	a.tzFollow()
	sock := &api.Socket{URL: client.WSURL("/ws/threads")}
	sock.OnEvent = func(ev api.Event) { a.update(func() { a.handleEvent(ev) }) }
	sock.OnConnect = func() {
		a.update(func() {
			a.connected = true
			a.refreshAll()
		})
		// Every (re)connect: a load that failed while the server was still
		// starting, or changes made while disconnected, are picked up. The
		// client goes in by value (a.client is set on the UI thread).
		go a.loadModels(client)
		go a.loadSettings(client)
	}
	sock.OnClose = func(error) { a.update(func() { a.connected = false }) }
	gb1Bind(a, client, sock) // gb1_analytics.go: whose window an event is from
	a.update(func() {
		a.client = client
		a.socket = sock
		a.backendErr = ""
	})
	go sock.Run(a.ctx)
	a.syncSocketsStart(client) // /ws/settings, /ws/providers (sync_ws.go)
	a.brPlStart(client)        // /ws/plugins plugin UI host (br_pl_channel.go)
	a.brIabStart(client)       // /ws/iab-host in-app browser host (br_iab.go)
	a.hdsConnect(base)         // herdr: computers, alerts, badge (hds_state.go)
	a.k2UpdateHostStart(client)
	a.fa6CaptureHostStart(client)
	a.w4TtsToastsStart(client) // TTS download toasts (w4_tts.go)
}

func nowMs() int64 { return time.Now().UnixMilli() }

// refreshAll refetches the list and every live thread (after a reconnect
// the server may have dropped frames).
func (a *App) refreshAll() {
	a.fetchThreads()
	for id := range a.states {
		a.fetchThread(id)
	}
}

func (a *App) fetchThreads() {
	c := a.client
	if c == nil {
		return
	}
	go func() {
		ts, err := c.Threads(a.ctx, false)
		a.update(func() {
			if err != nil {
				a.showError("Couldn't load chats: " + err.Error())
				return
			}
			live := ts[:0:0]
			for _, t := range ts {
				if !a.goneThreads[t.ID] {
					live = append(live, t)
				}
			}
			a.threads = live
			a.threadsReady = true
			a.ux25SettleLoaded() // ux25_autosettle.go
			for _, t := range ts {
				if t.IsGenerating {
					a.generating[t.ID] = true
				}
			}
		})
	}()
}

func (a *App) loadModels(c *api.Client) {
	ms, err := c.Models(a.ctx)
	if err != nil {
		log.Printf("models: %v", err)
		return
	}
	a.update(func() { a.models = ms; a.modelsGen++ })
}

func (a *App) loadSettings(c *api.Client) {
	s, err := c.Settings(a.ctx)
	if err != nil {
		log.Printf("settings: %v", err)
		a.update(a.frRevealSettingsFailed) // fr_reveal.go: loadOnboardingState catch
		return
	}
	var chat struct {
		DefaultModel string `json:"defaultModel"`
	}
	var general struct {
		Theme    string `json:"theme"`
		Language string `json:"language"`
	}
	var uiS struct {
		SidebarMode string `json:"sidebarMode"`
	}
	var fav []string
	_ = json.Unmarshal(s["chat"], &chat)
	_ = json.Unmarshal(s["general"], &general)
	_ = json.Unmarshal(s["favoriteModels"], &fav)
	_ = json.Unmarshal(s["ui"], &uiS)
	tree := map[string]any{}
	for k, raw := range s {
		var v any
		if json.Unmarshal(raw, &v) == nil {
			tree[k] = v
		}
	}
	fxNetSetProxy(s["network"]) // the herdr relay's proxy (fx_relayproxy.go)
	// x3_customca.go, x3_webproxy.go: the custom CA, the web views' proxy
	a.x3NetChanged(s["network"])
	tm, tmErr := c.ToolModel(a.ctx)
	w7NormalizeTree(tree) // w7_misc.go: applyDefaultsAndNormalize's fixes
	a.update(func() {
		a.settingsTree = tree
		// gb1_analytics.go: analyticsEnabled opt-in/out
		a.gb1OnSettings(tree)
		a.asOnSettings(tree) // Appshots: prewarm + restore the hotkey (as_service.go)
		a.a2OnSettings(tree) // a2_update.go: auto-download turned on
		a.c3LoginSync(false) // c3_login.go: the login item, read back from the OS
		a.sbApplySettings(tree)
		a.sidebarMode = uiS.SidebarMode
		if tmErr == nil {
			a.toolModel, a.toolModelKnown = tm, true
		}
		a.defaultModel = chat.DefaultModel
		a.favoriteModel = fav
		if general.Theme != "" {
			a.themeSetting = general.Theme
		}
		fxApplyLanguage(s["general"]) // fx_locale.go: "" keeps the detected language
		// The tray, now: a window that starts minimized to it draws no
		// frames, where menusSync runs otherwise.
		a.menusSync()
	})
}

// setSidebarMode switches Simple / Project / GTD (settings.ui.sidebarMode).
// In a remote computer's chat the sidebar is still the window's: the mode
// lives in this computer's settings and rcSync copies it from the parent
// every frame, so the parent switches it.
func (a *App) setSidebarMode(mode string) {
	a.sidebarMode = mode
	if p := a.rc.parent; p != nil {
		p.setSidebarMode(mode)
		return
	}
	c := a.client
	if c == nil {
		return
	}
	go func() {
		if err := c.UpdateSettings(a.ctx, map[string]any{"ui": map[string]any{"sidebarMode": mode}}); err != nil {
			a.update(func() { a.showToast(err.Error()) })
		}
	}()
}

// state returns (creating) the live state of a thread.
func (a *App) state(id string) *threadState {
	ts := a.states[id]
	if ts == nil {
		ts = &threadState{id: id, ledger: ledger.New(), accs: map[string]*api.Accumulator{}, early: map[string][]api.Delta{}}
		ts.list.FollowEnd = true
		ts.list.FollowAnimation = &ui.Smooth
		a.states[id] = ts
		a.evictStates()
	}
	ts.usedAt = nowMs()
	return ts
}

func (a *App) evictStates() {
	if len(a.states) <= maxLiveThreads {
		return
	}
	var ids []string
	for id := range a.states {
		if id != a.current && !a.generating[id] {
			ids = append(ids, id)
		}
	}
	sort.Slice(ids, func(i, j int) bool { return a.states[ids[i]].usedAt < a.states[ids[j]].usedAt })
	for _, id := range ids {
		if len(a.states) <= maxLiveThreads {
			break
		}
		delete(a.states, id)
	}
}

// openThread enters a thread: a new entry fence, then a fetch requested
// after it (rule 8: no cached object is ever submit-capable history).
func (a *App) openThread(id string) {
	a.cv.page = ""
	a.current = id
	delete(a.unread, id)
	ux36Held = "" // ux36_mark_unread.go: opening a thread reads it
	if id == "" {
		return
	}
	ts := a.state(id)
	// -1: the fence check is strict (requestedAt > fence) and the fetch
	// below is usually stamped in this same millisecond; without it the
	// entry fetch is dropped and the thread stays empty.
	ts.entryFence = nowMs() - 1
	a.fetchThread(id)
}

// fetchThread loads a thread and folds the snapshot in through the ledger.
func (a *App) fetchThread(id string) {
	c := a.client
	if c == nil || id == "" {
		return
	}
	ts := a.state(id)
	ts.loading = ts.data == nil
	ts.fetching++
	requestedAt := nowMs() // captured BEFORE the request (rule 1)
	go func() {
		snap, err := c.ThreadWindow(a.ctx, id, ltTail, "", 0) // lt_window.go
		a.update(func() {
			ts := a.states[id]
			if ts == nil {
				return
			}
			ts.loading = false
			if ts.fetching > 0 {
				ts.fetching--
			}
			if err != nil {
				if e, ok := err.(*api.Error); ok && e.Status == 404 {
					a.removeThread(id)
					return
				}
				ts.err = err.Error()
				return
			}
			ts.err, ts.gaveUp = "", false
			a.applySnapshot(ts, a.ltStitch(ts, snap), requestedAt)
		})
	}()
}

func (a *App) applySnapshot(ts *threadState, snap *api.ThreadWithMessages, requestedAt int64) {
	genuine := ledger.IsGenuineEntryFetch(snap.ID, ts.id, &requestedAt, ts.entryFence, ts.lastApplied)
	switch ledger.DecideSnapshotApplication(genuine, ts.data != nil, false) {
	case ledger.Reconcile:
		next, _ := ts.ledger.ReconcileSnapshot(ts.data, snap, requestedAt)
		a.setMessages(ts, next, "fetch")
		ra := requestedAt
		ts.lastApplied = &ra
		// Accumulators follow the authoritative rows they exist for.
		for i := range next.Messages {
			m := next.Messages[i]
			if acc := ts.accs[m.ID]; acc != nil {
				acc.MergeSnapshot(m)
			}
		}
	case ledger.CacheMetadata:
		a.setMessages(ts, ts.ledger.ApplyCacheMetadata(ts.data, snap), "metadata")
	case ledger.Block:
	}
	a.mergeThreadMeta(snap.Thread)
}

// setMessages is the only place a thread's list changes. next must come
// from the ledger. The vanish guard heals and reports any illegitimate loss.
func (a *App) setMessages(ts *threadState, next *api.ThreadWithMessages, reason string) {
	if next == nil {
		return
	}
	if ts.data != nil {
		if lost := ts.ledger.FindIllegitimatelyLost(ts.data, next); len(lost) > 0 {
			ids := make([]string, len(lost))
			for i, m := range lost {
				ids[i] = m.ID
			}
			log.Printf("ERROR thread_messages_vanish_guard_triggered thread=%s reason=%s lost=%v", ts.id, reason, ids)
			a.gb1VanishGuard(ts.id, lost) // gb1_analytics.go
			next = ts.ledger.RestoreLost(next, lost)
		}
	}
	ts.data = next
	if ts.list.Key == nil {
		ts.list.Key = func(i int) any {
			if ts.data == nil || i >= len(ts.data.Messages) {
				return i
			}
			return ts.data.Messages[i].ID
		}
	}
}

// mergeThreadMeta updates the sidebar's copy of a thread. One updated
// since it was listed (a message sent in it) moves to where GET
// /api/threads would put it now, as a fetch of the list would.
func (a *App) mergeThreadMeta(t api.Thread) {
	if a.goneThreads[t.ID] {
		return
	}
	a.sbTouch()
	for i := range a.threads {
		if a.threads[i].ID == t.ID {
			newer := sbParseTime(t.UpdatedAt).After(sbParseTime(a.threads[i].UpdatedAt))
			a.threads[i] = t
			if newer {
				a.threads = slices.Delete(a.threads, i, i+1)
				j := 0
				for j < len(a.threads) && !threadListedBefore(&t, &a.threads[j]) {
					j++
				}
				a.threads = slices.Insert(a.threads, j, t)
			}
			return
		}
	}
	if !hiddenFromThreadList(t) {
		a.threads = append([]api.Thread{t}, a.threads...)
	}
}

// threadListedBefore reports whether GET /api/threads lists x before y:
// favorites first, pinned ones before them in their order, then the
// latest updated (database-sqlite.ts getAllThreads' ORDER BY).
func threadListedBefore(x, y *api.Thread) bool {
	if x.IsFavorited != y.IsFavorited {
		return x.IsFavorited
	}
	if x.IsFavoritePinned != y.IsFavoritePinned {
		return x.IsFavoritePinned
	}
	if xo, yo := x.FavoritePinnedOrder, y.FavoritePinnedOrder; (xo == nil) != (yo == nil) || xo != nil && *xo != *yo {
		return yo == nil || xo != nil && *xo > *yo // NULL sorts last in DESC
	}
	return sbParseTime(x.UpdatedAt).After(sbParseTime(y.UpdatedAt))
}

// hiddenFromThreadList mirrors origin src/lib/threadListVisibility.ts: the
// threads GET /api/threads leaves out of the sidebar (cron/routine runs,
// legacy '⏰ Cron:' titles, team channels, prompt-app threads). A
// thread_updated broadcast for one must not bring it into the list.
func hiddenFromThreadList(t api.Thread) bool {
	if t.PromptAppID != nil || isTeamChannel(t) || strings.HasPrefix(t.Title, "⏰ Cron:") {
		return true
	}
	if len(t.Metadata) == 0 {
		return false
	}
	var m struct {
		IsCron any `json:"isCron"`
	}
	if json.Unmarshal(t.Metadata, &m) != nil {
		return false
	}
	switch v := m.IsCron.(type) {
	case nil:
		return false
	case bool:
		return v
	case string:
		return v != ""
	case float64:
		return v != 0
	}
	return true
}

func isTeamChannel(t api.Thread) bool {
	if len(t.Metadata) == 0 {
		return false
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(t.Metadata, &m) != nil {
		return false
	}
	v, ok := m["teamChannel"]
	return ok && string(v) != "null" && string(v) != "false"
}

func (a *App) removeThread(id string) {
	a.goneThreads[id] = true
	for i := range a.threads {
		if a.threads[i].ID == id {
			a.threads = append(a.threads[:i], a.threads[i+1:]...)
			break
		}
	}
	delete(a.states, id)
	delete(a.generating, id)
	if a.current == id {
		a.current = ""
	}
}

func (a *App) threadByID(id string) *api.Thread {
	for i := range a.threads {
		if a.threads[i].ID == id {
			return &a.threads[i]
		}
	}
	return nil
}

// ianaZone is the local IANA time zone (sentAtTimeZone).
func ianaZone() string {
	if tz := os.Getenv("TZ"); tz != "" {
		return tz
	}
	if p, err := os.Readlink("/etc/localtime"); err == nil {
		if i := strings.Index(p, "zoneinfo/"); i >= 0 {
			return p[i+len("zoneinfo/"):]
		}
	}
	if n := time.Local.String(); n != "Local" {
		return n
	}
	return filepath.Base("UTC")
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return fmt.Sprint(err)
}
