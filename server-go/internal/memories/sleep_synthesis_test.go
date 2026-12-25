package memories

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/yetone/alma/server-go/internal/nodebridge"
)

// merging is an env whose one cluster of two the model rewrites as two
// others, deleting both.
func merging(t *testing.T) *simEnv {
	e := newSimEnv(t)
	e.s.svc.Embed = func(context.Context, *string) (*nodebridge.MemoryEmbedding, error) {
		return &nodebridge.MemoryEmbedding{Failed: true, Text: "offline"}, nil
	}
	e.answer = func(ids []string) string {
		del, _ := json.Marshal(ids)
		return `{"delete":` + string(del) + `,"synthesize":[{"content":"first half","durability":"permanent"},{"content":"second half","durability":"permanent"}]}`
	}
	e.add(t, "a", metaTop, at(1)...)
	e.add(t, "b", metaLow, at(0.93)...)
	return e
}

func (e *simEnv) contents(t *testing.T) string {
	t.Helper()
	rows, err := e.db.Query(`SELECT content FROM memories ORDER BY content`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return strings.Join(out, "|")
}

func TestSleepMergeWritesThenArchives(t *testing.T) {
	e := merging(t)
	if _, _, llm := e.run(t, nil); llm != 2 {
		t.Fatalf("archived %v", llm)
	}
	if s := e.contents(t); s != "first half|second half" {
		t.Fatal(s)
	}
	if s := e.archived(t); strings.Count(s, ":llm_merge") != 2 {
		t.Fatal(s)
	}
}

// The memories a merge replaces are archived only once all that replaces
// them is written (Discord: Been).
func TestSleepKeepsMemoriesWhenTheMergeCantBeWritten(t *testing.T) {
	for _, bad := range []string{"first half", "second half"} {
		e := merging(t)
		exec(t, e.db, `CREATE TRIGGER full BEFORE INSERT ON memories WHEN NEW.content = '`+bad+`' BEGIN SELECT RAISE(ABORT, 'disk is full'); END`)
		if _, _, llm := e.run(t, nil); llm != 0 {
			t.Fatalf("%s: archived %v", bad, llm)
		}
		if s := e.contents(t); s != "content a|content b" {
			t.Fatalf("%s: left %s", bad, s)
		}
		if s := e.archived(t); s != "" {
			t.Fatalf("%s: archived %s", bad, s)
		}
	}
}
