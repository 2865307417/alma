package store

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

// SQLite running out of its memory is the statement's error, not the end of
// the server (Discord: 陈硕_Kaige), and the connection it happened on is not
// used again.
func TestOutOfMemoryIsAnError(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), DBFile))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE kv (k TEXT PRIMARY KEY, v)`); err != nil {
		t.Fatal(err)
	}
	const tooMuch = `SELECT length(hex(zeroblob(300000000)))` // 300 MB, then 600
	var n int
	if err := db.QueryRow(tooMuch).Scan(&n); !errors.Is(err, ErrOutOfMemory) {
		t.Fatalf("query: %d %v", n, err)
	}
	if _, err := db.Exec(`INSERT INTO kv VALUES (?, hex(zeroblob(300000000)))`, "big"); !errors.Is(err, ErrOutOfMemory) {
		t.Fatalf("insert: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO kv VALUES ('big', hex(zeroblob(300000000)))`); !errors.Is(err, ErrOutOfMemory) {
		t.Fatalf("insert without arguments: %v", err)
	}

	// In a transaction: nothing of it stays, and the write lock is let go.
	tx, err := db.BeginTx(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(`INSERT INTO kv VALUES ('half', 1)`); err != nil {
		t.Fatal(err)
	}
	if err := tx.QueryRow(tooMuch).Scan(&n); !errors.Is(err, ErrOutOfMemory) {
		t.Fatalf("in a transaction: %v", err)
	}
	_ = tx.Rollback()
	if _, err := db.Exec(`INSERT INTO kv VALUES ('after', 1)`); err != nil {
		t.Fatalf("the next write: %v", err)
	}
	var keys string
	if err := db.QueryRow(`SELECT group_concat(k) FROM kv`).Scan(&keys); err != nil || keys != "after" {
		t.Fatalf("rows %q %v", keys, err)
	}
	if got := db.Stats().OpenConnections; got != 1 {
		t.Fatalf("%d connections open", got)
	}
}

func TestMessageText(t *testing.T) {
	for _, c := range []struct {
		raw, texts string
		role       any
	}{
		{`{"role":"user","parts":[{"type":"text","text":"a"},{"type":"file","url":"x"},{"type":"text","text":""},{"type":"text","text":"b"}]}`, "a||b", "user"},
		{`{"role":7,"parts":[1,{"type":"text","text":5},{"type":"text","text":"c"}]}`, "c", 7.0},
		{`{"role":"user","parts":{"type":"text"}}`, "", "user"},
		{`{"role":"user"`, "", nil},
		{``, "", nil},
	} {
		role, texts := MessageText([]byte(c.raw))
		if role != c.role || strings.Join(texts, "|") != c.texts {
			t.Errorf("%s: %v %q", c.raw, role, texts)
		}
	}
}
