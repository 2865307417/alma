package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/nodebridge"
	"github.com/yetone/alma/server-go/internal/plugins"
	"github.com/yetone/alma/server-go/internal/store"
)

// pm504Server is an idle server with one plugin on disk, enabled and
// dormant, as an earlier run left it; this launch's scan has not run.
func pm504Server(t *testing.T) *Server {
	t.Helper()
	s, _ := g273Server(t)
	data, dir := t.TempDir(), filepath.Join(t.TempDir(), "plugins")
	t.Setenv("ALMA_PLUGINS_DIR", dir)
	g46Plugin(t, dir, "auth", `"providers:manage"`)
	db, err := store.Open(filepath.Join(data, "db.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(g46Schema); err != nil {
		t.Fatal(err)
	}
	s.db, s.cfg.DataDir = db, data
	s.Bridge = nodebridge.New(func() string { return "127.0.0.1:1" }, "")
	plugins.IdleBoot(context.Background(), db, dir)
	s.dormantSetup()
	t.Cleanup(func() { plugins.SetLiveFile("") })
	w := httptest.NewRecorder()
	s.servePluginLive(w, httptest.NewRequest(http.MethodPost, pluginLivePath, strings.NewReader(`{"plugins":[{"id":"auth","live":[]}],"commands":[]}`)))
	if set := plugins.ReadSet(context.Background(), db, dir); w.Code != 200 || !set.NodeFree() || len(set.Dormant()) != 1 {
		t.Fatalf("not dormant: %d %+v", w.Code, set)
	}
	return s
}

// pm504State asks for the plugin host's state as a read route does, while
// the launch is still in lazyBoot.
func pm504State(s *Server, ctx context.Context) chan bool {
	done := make(chan bool, 1)
	go func() {
		o, ok := s.pluginsHostIdle(plugins.ForRead(ctx), "state", nil)
		list, _ := o.Val("plugins").([]any)
		done <- ok && len(list) == 1
	}()
	return done
}

// PM-504: the window's first plugins read comes before the boot scan. It
// waits for the scan, and no longer than that: the rest of the boot may
// still be running.
func TestPM504PluginStateWaitsForScan(t *testing.T) {
	s := pm504Server(t)
	s.bootPending.Store(true)
	done := pm504State(s, context.Background())
	select {
	case ok := <-done:
		t.Fatalf("answered before the scan (from Go: %v)", ok)
	case <-time.After(150 * time.Millisecond):
	}
	s.pluginHostBoot(context.Background())
	select {
	case ok := <-done:
		if !ok {
			t.Fatal("left to Node after the scan")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("still waiting with the scan there")
	}
	if !s.nodeIdle() || s.Child.WakeReason() != "" {
		t.Fatalf("Node: idle %v, reason %q", s.nodeIdle(), s.Child.WakeReason())
	}
}

// A boot that leaves the plugins to Node (one is enabled, say) ends with no
// scan: the read is Node's then, as before. The kill switch and a write do
// not wait at all.
func TestPM504PluginStateLeftToNode(t *testing.T) {
	s := pm504Server(t)
	s.bootPending.Store(true)
	done := pm504State(s, context.Background())
	time.Sleep(60 * time.Millisecond)
	s.bootPending.Store(false)
	if <-done {
		t.Fatal("answered with no scan")
	}

	s.bootPending.Store(true)
	start := time.Now()
	if _, ok := s.pluginsHostIdle(context.Background(), "state", jsonx.NewObject()); ok {
		t.Fatal("a write answered by the idle host")
	}
	t.Setenv("ALMA_NODE_GEN_LAZY_BOOTWAIT", "1")
	if <-pm504State(s, context.Background()) {
		t.Fatal("kill switch: answered with no scan")
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("waited %s", d)
	}
}
