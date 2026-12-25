package bots

import (
	"errors"
	"testing"
)

// failOn makes every later statement that `when` describes on a table fail.
func (g *groupFixture) failOn(t *testing.T, name, when string) {
	t.Helper()
	if _, err := g.host.db.ExecContext(g.ctx, `CREATE TRIGGER `+name+` BEFORE `+when+` BEGIN SELECT RAISE(ABORT, 'disk says no'); END`); err != nil {
		t.Fatal(err)
	}
}

func (g *groupFixture) count(t *testing.T, q string, args ...any) int {
	t.Helper()
	var n int
	if err := g.host.db.QueryRowContext(g.ctx, q, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// A room whose chat could not be deleted is still a room, and says so.
func TestDeleteRoomReportsAThreadThatStays(t *testing.T) {
	g := newGroupFixture(t)
	g.host.threadErr = errors.New("disk says no")
	if err := g.orch.DeleteRoom(g.ctx, g.room.ThreadID, true); err == nil {
		t.Fatal("DeleteRoom said the room was deleted")
	}
	if !g.orch.IsRoom(g.ctx, g.room.ThreadID) {
		t.Fatal("the room is gone, its chat is not")
	}
	g.host.threadErr = nil
	if err := g.orch.DeleteRoom(g.ctx, g.room.ThreadID, true); err != nil || g.orch.IsRoom(g.ctx, g.room.ThreadID) {
		t.Fatalf("second try: %v", err)
	}
}

// A room is stored with every member or not at all.
func TestCreateRoomWithoutItsMembersFails(t *testing.T) {
	g := newGroupFixture(t)
	rooms := g.count(t, `SELECT COUNT(*) FROM bot_rooms`)
	g.failOn(t, "no_dev", `INSERT ON bot_room_members WHEN NEW.bot_id = '`+g.dev.ID+`'`)
	if _, err := g.orch.CreateRoom(g.ctx, CreateRoomInput{MemberBotIDs: []string{DefaultBotID, g.dev.ID}}); err == nil {
		t.Fatal("CreateRoom said the room was created")
	}
	if n := g.count(t, `SELECT COUNT(*) FROM bot_rooms`); n != rooms {
		t.Fatalf("%d rooms, want %d", n, rooms)
	}
}

func TestRemoveMemberThatStaysIsAnError(t *testing.T) {
	g := newGroupFixture(t)
	g.failOn(t, "keep", `DELETE ON bot_room_members`)
	if _, err := g.orch.RemoveMember(g.ctx, g.room.ThreadID, g.dev.ID); err == nil {
		t.Fatal("RemoveMember said the bot was removed")
	}
	if n := g.count(t, `SELECT COUNT(*) FROM bot_room_members WHERE room_thread_id = ?`, g.room.ThreadID); n != 3 {
		t.Fatalf("%d members, want 3", n)
	}
}

// A lead that could not be stored leaves the member list as it was.
func TestAddLeadIsAllOrNothing(t *testing.T) {
	g := newGroupFixture(t)
	// Rooms made before group chats still have a lead.
	if _, err := g.host.db.ExecContext(g.ctx, `UPDATE bot_rooms SET mode = 'lead' WHERE thread_id = ?`, g.room.ThreadID); err != nil {
		t.Fatal(err)
	}
	g.failOn(t, "no_lead", `UPDATE OF lead_bot_id ON bot_rooms`)
	if _, err := g.orch.AddMember(g.ctx, g.room.ThreadID, g.dev.ID, "lead"); err == nil {
		t.Fatal("AddMember said the lead changed")
	}
	if n := g.count(t, `SELECT COUNT(*) FROM bot_room_members WHERE room_thread_id = ? AND role = 'lead'`, g.room.ThreadID); n != 0 {
		t.Fatalf("%d leads, want 0", n)
	}
}
