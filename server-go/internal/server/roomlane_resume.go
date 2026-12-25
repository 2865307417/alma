package server

// A bot room's members think in hidden lanes (package botlane). When the app
// quits or dies with one mid-turn, startup recovery used to resume the lane
// like any thread: the answer was finished there, in a thread nobody sees and
// no run of the room waited for, so the room never got it, and until then the
// member was "busy" for everything said to it (postmortem 494). The room
// resumes it instead: the member is woken with what its lane holds, and
// answers through the room's own gate.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"time"

	"github.com/yetone/alma/server-go/internal/startup"
)

type cutLane struct{ lane, bot, room string }

// cutLanes are the lanes among the threads this launch found mid-turn, with
// startup recovery's window and crash-loop guard. Each row is read on its
// own: the caller holds no other rows open.
func cutLanes(ctx context.Context, db *sql.DB, resets []startup.Reset, now time.Time) []cutLane {
	var out []cutLane
	for _, r := range resets {
		var raw sql.NullString
		if err := db.QueryRowContext(ctx, `SELECT metadata FROM chat_threads WHERE id = ?`, r.ID).Scan(&raw); err != nil {
			if !errors.Is(err, sql.ErrNoRows) {
				log.Printf("[Room] thread %s cut off by the restart: %v", r.ID, err)
			}
			continue
		}
		var meta struct {
			BotLane struct {
				BotID        string `json:"botId"`
				RoomThreadID string `json:"roomThreadId"`
			} `json:"botLane"`
		}
		if json.Unmarshal([]byte(raw.String), &meta) != nil || meta.BotLane.BotID == "" || meta.BotLane.RoomThreadID == "" {
			continue // an ordinary thread: startup recovery's
		}
		if r.UpdatedAt != nil {
			if t, ok := jsDate(*r.UpdatedAt); ok && now.Sub(t) > stuckGenerationWindow {
				continue
			}
		}
		n, err := recentRecoveryAttempts(ctx, db, r.ID, now)
		if err != nil {
			continue
		}
		if n >= recoveryMaxAttempts {
			log.Printf("[Room] not resuming lane %s: crash-loop guard (%d recent recovery attempts in %v)", r.ID, n, recoveryLoopWindow)
			continue
		}
		out = append(out, cutLane{lane: r.ID, bot: meta.BotLane.BotID, room: meta.BotLane.RoomThreadID})
	}
	return out
}

// resumeRoomLanes wakes, recoveryDelay after the boot as startup recovery
// does, the room members whose turn the last exit cut off.
func (s *Server) resumeRoomLanes(ctx context.Context) {
	db := s.DB()
	if s.Bots == nil || db == nil || len(s.bootResets) == 0 {
		return
	}
	lanes := cutLanes(ctx, db, s.bootResets, time.Now())
	if len(lanes) == 0 {
		return
	}
	go func() {
		select {
		case <-ctx.Done():
			return
		case <-time.After(recoveryDelay):
		}
		for _, l := range lanes {
			log.Printf("[Room] %s in %s was cut off by the restart (lane %s): resumed %v", l.bot, l.room, l.lane, s.Bots.ResumeMember(l.room, l.bot))
		}
	}()
}
