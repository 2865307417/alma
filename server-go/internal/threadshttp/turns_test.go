package threadshttp

import (
	"strings"
	"testing"

	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/routetest"
)

func TestTurnsListsTheUserMessagesOnThePath(t *testing.T) {
	db, reg, _ := setupB22(t, nil)
	thread(t, db, "t", "T", `{"activePath":["u1","a1","u2","u3","bad"]}`)
	row(t, db, "u1", "t", "", t0, `{"id":"u1","role":"user","parts":[{"type":"text","text":"first"}]}`)
	row(t, db, "a1", "t", "u1", t1, `{"id":"a1","role":"assistant","parts":[{"type":"text","text":"reply"}]}`)
	row(t, db, "u2", "t", "a1", t2, `{"id":"u2","role":"user","parts":[{"type":"text","text":"look"},{"type":"file","url":"x"},{"type":"text","text":"and this"}]}`)
	row(t, db, "u3", "t", "u2", t2, `{"id":"u3","role":"user","parts":[{"type":"text","text":"`+strings.Repeat("😀", turnText+5)+`"}]}`)
	row(t, db, "off", "t", "a1", t2, `{"id":"off","role":"user","parts":[{"type":"text","text":"an edit not on the path"}]}`)
	row(t, db, "bad", "t", "u3", t2, `not json`)

	got := routetest.Obj(t, reg, "GET", "/api/threads/t/turns", "", 200)
	turns := got.Val("turns").([]any)
	var ids []string
	for _, v := range turns {
		ids = append(ids, v.(*jsonx.Object).Val("id").(string))
	}
	if strings.Join(ids, ",") != "u1,u2,u3" {
		t.Fatalf("ids = %v", ids)
	}
	if s := turns[1].(*jsonx.Object).Val("text"); s != "look\n\nand this" {
		t.Fatalf("u2 text = %q", s)
	}
	if s := turns[2].(*jsonx.Object).Val("text").(string); s != strings.Repeat("😀", turnText) {
		t.Fatalf("u3 text clipped to %d runes", len([]rune(s)))
	}
	routetest.Obj(t, reg, "GET", "/api/threads/none/turns", "", 404)

	// No path yet (a thread never read): none listed.
	thread(t, db, "fresh", "F", `{}`)
	if s := string(jsonx.Marshal(routetest.Obj(t, reg, "GET", "/api/threads/fresh/turns", "", 200))); s != `{"turns":[]}` {
		t.Fatalf("fresh = %s", s)
	}
}

// A message too large for SQLite's JSON functions is read in Go: the user's
// is listed as the others are, an agent's huge reply is not.
func TestTurnsReadsHugeMessages(t *testing.T) {
	db, reg, _ := setupB22(t, nil)
	thread(t, db, "t", "T", `{"activePath":["u1","a1","u2"]}`)
	huge := strings.Repeat("0123456789abcdef", 60<<20/16)
	row(t, db, "u1", "t", "", t0, `{"id":"u1","role":"user","parts":[{"type":"text","text":"look"},{"type":"file","url":"`+huge+`"},{"type":"text","text":"and this"}]}`)
	row(t, db, "a1", "t", "u1", t1, `{"id":"a1","role":"assistant","parts":[{"type":"tool-Bash","output":"`+huge+`"},{"type":"text","text":"reply"}]}`)
	row(t, db, "u2", "t", "a1", t2, `{"id":"u2","role":"user","parts":[{"type":"text","text":"next"}]}`)
	got := string(jsonx.Marshal(routetest.Obj(t, reg, "GET", "/api/threads/t/turns", "", 200)))
	if want := `{"turns":[{"id":"u1","text":"look\n\nand this"},{"id":"u2","text":"next"}]}`; got != want {
		t.Fatalf("turns = %.300s", got)
	}
}
