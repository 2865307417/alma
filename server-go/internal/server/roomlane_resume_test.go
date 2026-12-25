package server

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/startup"
)

// A room lane cut off by a restart belongs to its room: startup recovery
// (which would finish it where nobody sees the answer) leaves it alone, and
// the room gets it, inside the same window and crash-loop guard.
func TestRoomLaneCutOffIsTheRooms(t *testing.T) {
	ctx := context.Background()
	db, _ := openBotsServerTestDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	iso := func(ago time.Duration) string { return now.Add(-ago).Format("2006-01-02T15:04:05.000Z") }
	var resets []startup.Reset
	thread := func(id, meta string, ago time.Duration) {
		u := iso(ago)
		if _, err := db.Exec(`INSERT INTO chat_threads (id, title, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`, id, id, meta, u, u); err != nil {
			t.Fatal(err)
		}
		resets = append(resets, startup.Reset{ID: id, UpdatedAt: &u})
	}
	msg := func(tid, id, raw string, ago time.Duration) {
		if _, err := db.Exec(`INSERT INTO chat_messages (id, thread_id, message, timestamp, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
			id, tid, raw, iso(ago), iso(ago), iso(ago)); err != nil {
			t.Fatal(err)
		}
	}
	lane := func(bot string) string {
		return `{"teamChannel":true,"botLane":{"botId":"` + bot + `","roomThreadId":"room"}}`
	}
	cut := `{"role":"assistant","parts":[{"type":"tool-Bash","state":"input-available","input":{}}]}`
	again := `{"role":"user","parts":[{"type":"text","text":"[System: The app was restarted while you were in the middle of a task. …]\n\n[Room]"}]}`

	thread("chat", `{}`, time.Minute)
	msg("chat", "c1", cut, time.Minute)
	thread("lane-new", lane("a"), time.Minute)
	msg("lane-new", "n1", cut, time.Minute)
	thread("lane-old", lane("b"), stuckGenerationWindow+time.Minute)
	msg("lane-old", "o1", cut, stuckGenerationWindow+time.Minute)
	thread("lane-loop", lane("c"), time.Minute)
	msg("lane-loop", "l1", again, 3*time.Minute)
	msg("lane-loop", "l2", again, time.Minute)

	got, err := recoveryThreads(ctx, db, resets, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].id != "chat" {
		t.Fatalf("startup recovery takes %+v, want the chat alone", got)
	}
	if lanes := cutLanes(ctx, db, append(resets, startup.Reset{ID: "gone"}), now); !slices.Equal(lanes, []cutLane{{lane: "lane-new", bot: "a", room: "room"}}) {
		t.Fatalf("the room gets %+v", lanes)
	}

	// An interrupted tool call in a lane is no reason to wake Node either.
	if got := interruptedToolNeed(ctx, db, now); got != "interrupted tool calls to resume" {
		t.Fatalf("need with the chat = %q", got)
	}
	if _, err := db.Exec(`DELETE FROM chat_threads WHERE id = 'chat'`); err != nil {
		t.Fatal(err)
	}
	if got := interruptedToolNeed(ctx, db, now); got != "" {
		t.Fatalf("need with lanes alone = %q", got)
	}
}
