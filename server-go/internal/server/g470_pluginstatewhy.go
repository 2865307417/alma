package server

// G470: "bridge nodebridge.(*Client).Plugins <- plugins.(*Service).state"
// said nothing of why the idle host (G22, G23, G46) did not answer the
// plugin host's "state" op. The wake now names it: a write route, the
// kill switch, plugins Node ran at launch, or IdleEntriesWhy's phrase.

import (
	"context"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/plugins"
	"github.com/yetone/alma/server-go/internal/pluginspath"
)

// pluginStateCtx is ctx for a "state" op Node answers, with why.
func (s *Server) pluginStateCtx(ctx context.Context, op string) context.Context {
	if op != "state" || httpx.DeferWhyOf(ctx) != "" {
		return ctx
	}
	return httpx.WithDeferWhy(ctx, s.pluginStateWhy(ctx))
}

func (s *Server) pluginStateWhy(ctx context.Context) string {
	if !plugins.IsRead(ctx) {
		return "plugin write"
	}
	if plugins.SetKill() || !pluginHostOn() || !lazyIdleOn("PLUGINS") {
		return "plugins kill switch"
	}
	h := &s.plugHost
	h.mu.Lock()
	booted, snap := h.booted, h.snap
	h.mu.Unlock()
	if !booted {
		if s.bootPending.Load() { // PM-504: not the same as plugins Node runs
			return "launch has not scanned the plugins yet"
		}
		return "plugins enabled at launch"
	}
	dir, ok := pluginspath.Dir()
	if !ok {
		return "no plugins dir"
	}
	if _, why := plugins.IdleEntriesWhy(ctx, s.DB(), dir, snap); why != "" {
		return why
	}
	return "plugin host"
}
