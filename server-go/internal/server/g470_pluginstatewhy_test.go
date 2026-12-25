package server

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/plugins"
	"github.com/yetone/alma/server-go/internal/store"
)

// G470: a "state" op the idle host leaves to Node names why.
func TestG470PluginStateWhy(t *testing.T) {
	ctx := context.Background()
	data := t.TempDir()
	dir := filepath.Join(t.TempDir(), "plugins")
	t.Setenv("ALMA_PLUGINS_DIR", dir)
	t.Setenv("ALMA_NODE_GEN_LAZY_PLUGINHOST", "")
	t.Setenv("ALMA_NODE_GEN_LAZY_PLUGINS", "")
	g46Plugin(t, dir, "quiet", "")
	db, err := store.Open(filepath.Join(data, "db.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(g46Schema); err != nil {
		t.Fatal(err)
	}
	s := &Server{cfg: Config{DataDir: data}, db: db}
	read := plugins.ForRead(ctx)

	if got := s.pluginStateWhy(ctx); got != "plugin write" {
		t.Fatalf("write: %q", got)
	}
	if got := s.pluginStateWhy(read); got != "plugins enabled at launch" {
		t.Fatalf("not booted: %q", got)
	}
	s.bootPending.Store(true)
	if got := s.pluginStateWhy(read); got != "launch has not scanned the plugins yet" {
		t.Fatalf("booting: %q", got)
	}
	s.bootPending.Store(false)
	snap := plugins.IdleBoot(ctx, db, dir)
	s.plugHost.mu.Lock()
	s.plugHost.snap, s.plugHost.booted = snap, true
	s.plugHost.mu.Unlock()
	if got := s.pluginStateWhy(read); got != "plugin enabled" {
		t.Fatalf("enabled: %q", got)
	}
	g46Plugin(t, dir, "later", "")
	if got := s.pluginStateWhy(read); got != "plugins on disk changed" {
		t.Fatalf("changed: %q", got)
	}
	t.Setenv("ALMA_NODE_GEN_LAZY_PLUGINHOST", "1")
	if got := s.pluginStateWhy(read); got != "plugins kill switch" {
		t.Fatalf("kill: %q", got)
	}

	// Only "state" carries it, and a why already there stays.
	if got := httpx.DeferWhyOf(s.pluginStateCtx(ctx, "set-updates")); got != "" {
		t.Fatalf("set-updates: %q", got)
	}
	if got := httpx.DeferWhyOf(s.pluginStateCtx(ctx, "state")); got != "plugin write" {
		t.Fatalf("state: %q", got)
	}
	kept := httpx.WithDeferWhy(ctx, "earlier")
	if got := httpx.DeferWhyOf(s.pluginStateCtx(kept, "state")); got != "earlier" {
		t.Fatalf("kept: %q", got)
	}
}
