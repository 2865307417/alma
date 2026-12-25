package server

// G23: the B94 plugin host of a lazy Node child that is idle while plugins
// are on disk but none of them is enabled (G22 answered it only with no
// plugin on disk at all, so opening the Plugins page, or the update check
// 20 s after launch, started Node for a user with disabled plugins).
//
// At a launch that starts no Node, Go does what an eager Node's boot
// loadPlugins does (plugins.IdleBoot: the scan, and the rows and granted
// records it would write) and keeps the scan. While the disk is still that
// scan, a read route's "state" op (plugins.ForRead) is answered from the
// disk and the database as that Node holds them (plugins.IdleEntries):
// every plugin disabled, nothing activated. "set-updates" — the update
// check's result — is kept as the host's knownUpdates and broadcast, and a
// Node that wakes is handed the list before it is marked ready (quietly:
// the eager host broadcast it once), so it holds what the eager one would.
// The update checker starts at boot, as the eager Node's did with its host.
// A route that writes asks the real host first, as before.
//
// Kill switch ALMA_NODE_GEN_LAZY_PLUGINHOST=1 (G22's rule: no plugin on
// disk at all); ALMA_NODE_GEN_LAZY_PLUGINS=1 turns off both.

import (
	"context"
	"log"
	"strconv"
	"sync"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/nodebridge"
	"github.com/yetone/alma/server-go/internal/plugins"
	"github.com/yetone/alma/server-go/internal/pluginspath"
)

// pluginHostShadow is the idle host: the boot scan and knownUpdates.
type pluginHostShadow struct {
	mu     sync.Mutex
	snap   plugins.Snapshot
	booted bool
	known  []any // nil: the host's initial []
}

// scanned: the boot scan is there to answer from.
func (h *pluginHostShadow) scanned() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.booted
}

func pluginHostOn() bool { return lazyIdleOn("PLUGINHOST") && !plugins.SetKill() }

// pluginHostBoot runs once a lazy launch has decided Node is not needed
// (no plugin on disk is enabled, or lazyBootNeed would have said so).
func (s *Server) pluginHostBoot(ctx context.Context) {
	if !pluginHostOn() || !lazyIdleOn("PLUGINS") {
		return
	}
	dir, ok := pluginspath.Dir()
	if !ok {
		return
	}
	if !plugins.ReadSet(ctx, s.DB(), dir).NodeFree() { // G46: dormant plugins too
		return
	}
	snap := plugins.IdleBoot(ctx, s.DB(), dir)
	h := &s.plugHost
	h.mu.Lock()
	h.snap, h.booted = snap, true
	h.mu.Unlock()
}

// pluginHostIdle answers op from the boot scan's host. held: it keeps a
// known update G22's empty host would not have.
//
// A read that comes before the boot scan waits for it (PM-504): Go serves
// from its first moment and the desktop window asks for the plugins at
// once, so the read found no scan, took the plugins for ones Node runs,
// and started Node at about half of the launches.
func (s *Server) pluginHostIdle(ctx context.Context, op string, args *jsonx.Object) (o *jsonx.Object, ok, held bool) {
	h := &s.plugHost
	if op != "state" || plugins.IsRead(ctx) {
		s.awaitLazyBootOr(ctx, h.scanned)
	}
	h.mu.Lock()
	booted, held := h.booted, len(h.known) > 0
	h.mu.Unlock()
	if !booted {
		return nil, false, false
	}
	if op == "state" {
		o, ok = s.pluginHostState(ctx)
		return o, ok, held
	}
	if u, isList := args.Val("updates").([]any); isList && s.pluginHostSetUpdates(u) {
		return jsonx.NewObject(), true, held
	}
	return nil, false, held
}

// pluginsCheckReady is when the update checker's 20 s start: as an eager
// Node's startPluginUpdateChecker, with the host, at boot when the host is
// Go's (lazyBoot runs first), else once Node is ready.
func (s *Server) pluginsCheckReady(ctx context.Context) error {
	h := &s.plugHost
	h.mu.Lock()
	booted := h.booted
	h.mu.Unlock()
	if booted {
		return nil
	}
	return s.waitReady(ctx)
}

// pluginHostState is the idle host's "state" answer for a read route.
func (s *Server) pluginHostState(ctx context.Context) (*jsonx.Object, bool) {
	h := &s.plugHost
	h.mu.Lock()
	snap, known := h.snap, h.known
	h.mu.Unlock()
	if !plugins.IsRead(ctx) {
		return nil, false
	}
	dir, ok := pluginspath.Dir()
	if !ok {
		return nil, false
	}
	list, ok := plugins.IdleEntries(ctx, s.DB(), dir, snap)
	if !ok {
		return nil, false
	}
	if known == nil {
		known = []any{}
	}
	o := jsonx.NewRecord(3)
	o.Set("initialized", true)
	o.Set("plugins", list)
	o.Set("knownUpdates", jsonx.DeepClone(known))
	return o, true
}

// pluginHostSetUpdates is setKnownUpdates and the broadcast, while the
// child is still idle (checked under the lock pluginsPrime takes).
func (s *Server) pluginHostSetUpdates(updates []any) bool {
	h := &s.plugHost
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.booted || !s.idleFor("PLUGINS") {
		return false
	}
	h.known = jsonx.DeepClone(updates).([]any)
	msg := jsonx.NewRecord(2)
	msg.Set("type", "plugin_updates_available")
	msg.Set("data", updates)
	s.syncBroadcast("settings", []byte(jsonx.MarshalString(msg)))
	return true
}

// pluginsPrime hands a starting child the knownUpdates the idle host
// kept, once.
func (s *Server) pluginsPrime(ctx context.Context, port int) {
	h := &s.plugHost
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.known) == 0 {
		return
	}
	known := h.known
	c := nodebridge.New(func() string { return "127.0.0.1:" + strconv.Itoa(port) }, s.Secret)
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	a := jsonx.NewRecord(2)
	a.Set("updates", known)
	a.Set("quiet", true)
	if _, err := c.Plugins(ctx, "set-updates", a); err != nil {
		log.Printf("[GoLazy] prime: plugin knownUpdates: %v", err)
		return
	}
	h.known = nil
	log.Printf("[GoLazy] prime: Node holds the %d known plugin updates", len(known))
}

// childPrime is nodechild's Prime: what Go stood in for while Node was idle.
// Open the shared DB here (after Node is healthy, before markReady unblocks
// waitReady/goReady) so Go background jobs like RunAutoArchive never race
// against OnReady and hit s.DB() == nil.
func (s *Server) childPrime(ctx context.Context, port int) {
	if s.cfg.DataDir != "" {
		s.openDB()
	}
	s.activityPrime(ctx, port)
	s.pluginsPrime(ctx, port)
	s.dormantPrime(ctx, port) // G46b
	s.recorderPrime()         // G24
}
