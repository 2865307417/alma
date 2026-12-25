package turns

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/yetone/alma/server-go/internal/nodebridge"
	"github.com/yetone/alma/server-go/internal/userwait"
)

// watchdog is streamTurn's inactivity timer for one streamText call:
//   - the main timer (streamMs while streaming, toolMs while a tool waits on
//     its execution) is re-armed by every step start, snapshot and non-keepalive
//     SSE line, and is NEVER reset by keepalives (0140dcd95);
//   - the dead-socket keepalive timer (chattyMs, when shorter than streamMs) is
//     armed ONLY once the current stream has actually sent explicit keepalive
//     lines (keepalive()), refreshed by both keepalives and model output, and
//     fires only when the wire goes completely silent (neither data nor
//     keepalives for chattyMs). Receiving normal model data lines never slashes
//     streamMs down to chattyMs.
//
// Time the thread waits on its user (an approval card, a question) is not
// silence: both timers count active time only (userwait.AfterActive).
type watchdog struct {
	streamMs, toolMs float64
	chattyMs         *float64
	cancel           context.CancelFunc
	userWait         userwait.StateFunc

	mu             sync.Mutex
	epoch          uint64
	timer          func() bool // stops the armed main (stream/tool) timer
	keepaliveEpoch uint64
	keepaliveTimer func() bool // stops the armed dead-socket keepalive timer
	sawKeepalive   bool
	inTool         bool
	stopped        bool

	fired       bool
	thresholdMs float64
	reason      string
	duringTool  bool
}

func newWatchdog(p *nodebridge.TurnPrepareResponse, cancel context.CancelFunc, userWait userwait.StateFunc) *watchdog {
	return &watchdog{streamMs: p.StreamTimeoutMs, toolMs: p.ToolTimeoutMs, chattyMs: p.ChattyTimeoutMs, cancel: cancel, userWait: userWait}
}

// threshold is the active main tier (0 = no timeout).
func (w *watchdog) threshold() (float64, string) {
	if w.inTool && w.toolMs > 0 {
		return w.toolMs, fmt.Sprintf("Tool execution produced no output for %vms", w.toolMs)
	}
	return w.streamMs, fmt.Sprintf("No LLM streaming data for %vms", w.streamMs)
}

func (w *watchdog) chattyWindow() (float64, bool) {
	if w.chattyMs == nil || *w.chattyMs <= 0 || w.streamMs <= 0 || *w.chattyMs >= w.streamMs {
		return 0, false
	}
	return *w.chattyMs, true
}

func (w *watchdog) stopKeepaliveLocked() {
	w.keepaliveEpoch++
	if w.keepaliveTimer != nil {
		w.keepaliveTimer()
		w.keepaliveTimer = nil
	}
}

func (w *watchdog) armKeepaliveLocked() {
	w.stopKeepaliveLocked()
	if w.stopped || w.fired || w.inTool || !w.sawKeepalive {
		return
	}
	ms, ok := w.chattyWindow()
	if !ok {
		return
	}
	e := w.keepaliveEpoch
	w.keepaliveTimer = userwait.AfterActive(time.Duration(ms*float64(time.Millisecond)), w.userWait, func() {
		w.fireKeepalive(e, ms)
	})
}

func (w *watchdog) resetLocked() {
	if w.stopped || w.fired {
		return
	}
	w.epoch++
	if w.timer != nil {
		w.timer()
		w.timer = nil
	}
	ms, _ := w.threshold()
	if ms > 0 {
		e := w.epoch
		w.timer = userwait.AfterActive(time.Duration(ms*float64(time.Millisecond)), w.userWait, func() { w.fire(e) })
	}
	// Real model output also proves the wire is alive: refresh the dead-socket
	// keepalive timer if this stream has been sending keepalives (never arming
	// it from data alone). Disarm while executing a tool.
	if w.inTool {
		w.stopKeepaliveLocked()
	} else if w.sawKeepalive {
		w.armKeepaliveLocked()
	}
}

func (w *watchdog) reset() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.resetLocked()
}

// resetStep starts a new LLM HTTP step/attempt: clears per-request keepalive
// state so the new request keeps the full streamMs budget until its own stream
// proves it sends keepalives, then arms the main timer.
func (w *watchdog) resetStep() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.sawKeepalive = false
	w.stopKeepaliveLocked()
	w.resetLocked()
}

// keepalive notes an explicit transport keepalive line on the current stream.
// It NEVER resets the main streamMs timer (0140dcd95), and instead arms/refreshes
// the shorter chattyMs dead-socket timer so total wire silence is caught.
func (w *watchdog) keepalive() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stopped || w.fired || w.inTool {
		return
	}
	w.sawKeepalive = true
	w.armKeepaliveLocked()
}

func (w *watchdog) fire(epoch uint64) {
	w.mu.Lock()
	if w.stopped || w.fired || epoch != w.epoch {
		w.mu.Unlock()
		return
	}
	w.fired = true
	w.stopKeepaliveLocked()
	w.thresholdMs, w.reason = w.threshold()
	w.duringTool = w.inTool && w.toolMs > 0
	w.mu.Unlock()
	w.cancel()
}

func (w *watchdog) fireKeepalive(epoch uint64, ms float64) {
	w.mu.Lock()
	if w.stopped || w.fired || w.inTool || epoch != w.keepaliveEpoch {
		w.mu.Unlock()
		return
	}
	w.fired = true
	if w.timer != nil {
		w.timer()
		w.timer = nil
	}
	w.keepaliveTimer = nil
	w.thresholdMs = ms
	w.reason = fmt.Sprintf("No LLM streaming data or keepalives for %vms on a transport that had been sending keepalives (treating as a dead stream rather than a slow one)", ms)
	w.duringTool = false
	w.mu.Unlock()
	w.cancel()
}

// localModelIdleMs is a local model server's silence limit in place of the
// automatic one: it reads the whole prompt before its first word, minutes on
// an ordinary computer (X: @FreedomAIG).
const localModelIdleMs = 3_600_000

// localModel notes that the step's request goes to a model server on the
// user's own computer or network. A limit the user set themselves holds
// (chattyMs is nil exactly then: turnprep's BuildStream).
func (w *watchdog) localModel() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.chattyMs == nil || w.streamMs <= 0 || w.streamMs >= localModelIdleMs {
		return
	}
	w.streamMs, w.chattyMs = localModelIdleMs, nil
	w.stopKeepaliveLocked()
	w.resetLocked()
}

func (w *watchdog) setInTool(v bool) {
	w.mu.Lock()
	w.inTool = v
	if v {
		w.sawKeepalive = false
		w.stopKeepaliveLocked()
	}
	w.mu.Unlock()
}

func (w *watchdog) hasFired() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.fired
}

func (w *watchdog) stop() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.stopped = true
	if w.timer != nil {
		w.timer()
		w.timer = nil
	}
	w.stopKeepaliveLocked()
}

// result is the timeout error when the watchdog fired.
func (w *watchdog) result() (bool, *nodebridge.TurnError) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.fired {
		return false, nil
	}
	th, during := w.thresholdMs, w.duringTool
	return true, &nodebridge.TurnError{Message: "STREAM_INACTIVITY_TIMEOUT", Name: "StreamInactivityTimeoutError",
		ThresholdMs: &th, Reason: w.reason, DuringTool: &during}
}
