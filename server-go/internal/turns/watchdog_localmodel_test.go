package turns

import (
	"context"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/nodebridge"
	"github.com/yetone/alma/server-go/internal/providers"
)

// A model server on the user's own computer reads the prompt in silence:
// the automatic limit gives way, one the user set holds.
func TestWatchdogLocalModelServer(t *testing.T) {
	run := func(chatty *float64) bool {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		wd := newWatchdog(&nodebridge.TurnPrepareResponse{StreamTimeoutMs: 60, ToolTimeoutMs: 60, ChattyTimeoutMs: chatty}, cancel, nil)
		defer wd.stop()
		wd.reset()
		_ = providers.WithLocalModelNotice(ctx, wd.localModel)
		wd.localModel()
		wd.resetStep()
		time.Sleep(200 * time.Millisecond)
		return wd.hasFired()
	}
	auto := 45.0
	if run(&auto) {
		t.Error("the automatic limit ended a local model's turn")
	}
	if !run(nil) {
		t.Error("the user's own limit was dropped")
	}
}
