package bots

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// A bot a teammate calls by name thinks, whatever the small model says of
// it, with no model to ask, and with the owner away (Discord: 老李).
func TestRoomTeammatesCallWakes(t *testing.T) {
	g := newGroupFixture(t)
	alma, _ := g.orch.Registry.GetBot(g.ctx, DefaultBotID)
	now := time.Now()
	set := func(reply string) {
		g.host.mu.Lock()
		g.host.smallFn = nil
		g.host.smallReply = reply
		g.host.smallByModel = nil
		g.host.smallCalls = 0
		g.host.mu.Unlock()
	}
	gate := func(log, unread []RoomLine, humanAt time.Time) (bool, string, string) {
		return g.orch.roomTriageGate(g.ctx, g.host, g.room, alma, log, unread, map[string][]string{"h": {g.dev.ID}}, humanAt, "")
	}
	human := RoomLine{ID: "h", Kind: "human", Text: "@dev 看下这个", Seq: 1, At: now}
	away := human
	away.At = now.Add(-time.Hour)
	bot := func(seq int64, b *BotProfile, text string) RoomLine {
		return RoomLine{ID: fmt.Sprintf("b%d", seq), Kind: "bot", BotID: b.ID, Slug: b.Slug, Name: b.Name, Text: text, Seq: seq, At: now}
	}

	for _, small := range []string{`{"actionable": false, "reason": "agents only"}`, ""} {
		set(small)
		for _, text := range []string{"@alma 你来定一下颜色", "这块请@Alma看一下", "改好了，@" + g.des.Slug + " @alma 你们过一眼"} {
			log := []RoomLine{human, bot(2, g.dev, text)}
			ok, note, why := gate(log, log[1:], now)
			if !ok || !strings.HasPrefix(why, "called by "+g.dev.Name) || !strings.Contains(note, "@"+g.dev.Slug) {
				t.Fatalf("%q (small model %q): woken %v, why %q, note %q", text, small, ok, why, note)
			}
		}
		// The owner went away an hour ago and everyone had a turn.
		log := []RoomLine{away, bot(2, g.des, "好了"), bot(3, g.dev, "收到"), bot(4, g.des, "@alma 你看呢"), bot(5, g.dev, "我也想知道")}
		if ok, _, why := gate(log, log[3:], time.Time{}); !ok {
			t.Fatalf("called with the owner away: %q", why)
		}
		if g.host.smallCalls != 0 {
			t.Fatalf("a call by name asked the small model %d time(s)", g.host.smallCalls)
		}
	}

	set(`{"actionable": false, "reason": "agents only"}`)
	for _, text := range []string{"alma 上次说过了", "@" + g.des.Slug + " 你来", "@almanac 不是谁的名字", "@all 收工"} {
		log := []RoomLine{human, bot(2, g.dev, text)}
		if ok, _, why := gate(log, log[1:], now); ok {
			t.Fatalf("%q woke Alma: %q", text, why)
		}
	}

	// Two bots calling each other stop at the room's cap.
	log := []RoomLine{human}
	for i := range roomHardLoopCap {
		log = append(log, bot(int64(i+2), []*BotProfile{g.des, g.dev}[i%2], "@alma 然后呢"))
	}
	if ok, _, why := gate(log, log[len(log)-1:], now); ok || why != "loop-cap" {
		t.Fatalf("past the cap: %v %q", ok, why)
	}
}
