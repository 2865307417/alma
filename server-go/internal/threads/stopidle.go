package threads

// G181: a stop Go starts itself while Node is idle (the personal agent's
// stopRuns: host.stopGeneration). It is the stop_generation a client sends
// to Go's hub with Node idle (onLocalFrame), with no client: a send the
// idle driver prepares, a Node-less turn, or no generation at all (the
// reset path). Anything else (Node is or was up, a claimed send, a turn
// Node runs) returns false, and the caller asks Node as before.

import (
	"context"
	"log"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

// StopIdle serves stopGeneration(threadID) in Go while Node is idle;
// false: not served (ask Node).
func (s *Service) StopIdle(threadID string) bool {
	if s == nil || threadID == "" || !s.local() {
		return false
	}
	if s.stopPrep(threadID) {
		return true
	}
	if s.nodeLessTurn(s.goTurnOf(threadID)) {
		return s.localStopTurn(threadID)
	}
	if !TurnEntryInGo() || s.ctl.Gen.Busy(threadID) {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), controlTimeout)
	defer cancel()
	return s.resetStop(ctx, threadID)
}

// Stop is a stop Go starts itself, whoever runs the thread's generation:
// what a client's Stop button does (onMessage), with no client. StopIdle
// alone answers false for good once Node has been up, and a room that asked
// it to stop a member's turn was left with the turn running for minutes and
// every later wake "busy" (postmortem 494). False: nothing took the stop
// (no generation, or Node's bridge is down); the caller may ask again.
func (s *Service) Stop(threadID string) bool {
	if s == nil || s.ctl == nil || threadID == "" {
		return false
	}
	if s.ctl.StopSubagents != nil {
		if ids := s.ctl.StopSubagents(threadID); len(ids) > 0 {
			log.Printf("[threads] thread %s: stop ended subagents %v", threadID, ids)
		}
	}
	if s.StopIdle(threadID) || s.stopPrep(threadID) {
		return true
	}
	if s.nodeLessTurn(s.goTurnOf(threadID)) {
		return s.localStopTurn(threadID) // Go's alone, with Node up too
	}
	if !s.ctl.Gen.Busy(threadID) || s.Channel == nil {
		return false
	}
	// A turn Node has a hand in (its own, a claimed send, a Go turn it
	// prepared): Node's stopGeneration, on the bridge the send went over, so
	// a stop never overtakes its send.
	ctx, cancel := context.WithTimeout(context.Background(), controlTimeout)
	defer cancel()
	frame := jsonx.Marshal(stopFrame{Type: "stop_generation", Data: stopFrameData{ThreadID: threadID}})
	return s.Channel.SendUpstream(ctx, jsonx.Marshal(envelope{Type: "__alma_go", Op: "message", ClientID: goalClientID, Payload: string(frame)})) == nil
}

type stopFrame struct {
	Type string        `json:"type"`
	Data stopFrameData `json:"data"`
}

type stopFrameData struct {
	ThreadID string `json:"threadId"`
}
