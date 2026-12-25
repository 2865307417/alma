package threadshttp

import (
	"database/sql"
	"net/http"
	"strconv"
	"strings"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/router"
	"github.com/yetone/alma/server-go/internal/store"
)

// GET /api/threads/:id/turns: every user message on the thread's active
// path, oldest first, as { turns: [{ id, text }] } with the text of its text
// parts (a blank line between them) clipped to turnText characters. A
// client holding only a thread's latest page (?tail=) numbers its turns
// from this. Mirrors electron/threadTurns.ts.

const turnText = 400

// A message too large for SQLite's JSON functions (store.BigMessage) comes as
// its row alone, whatever its role; bigTurn reads it.
var threadTurnsSQL = strings.ReplaceAll(`SELECT m.id AS id,
    CASE WHEN octet_length(m.message) <= $big THEN
    (SELECT group_concat(json_extract(p.value, '$.text'), char(10) || char(10))
       FROM json_each(m.message, '$.parts') p
      WHERE json_extract(p.value, '$.type') = 'text') END AS text,
    CASE WHEN octet_length(m.message) > $big THEN m.rowid END AS big
  FROM chat_messages m
 WHERE m.thread_id = ? AND CASE WHEN octet_length(m.message) > $big THEN 1
       WHEN json_valid(m.message) THEN json_extract(m.message, '$.role') = 'user' END`, "$big", strconv.Itoa(store.BigMessage))

// bigTurn is a big message's text; false: it is not the user's, or gone.
func bigTurn(tx dbtx, row int64) (string, bool, error) {
	rows, err := tx.Query(`SELECT message FROM chat_messages WHERE rowid = ?`, row)
	if err != nil {
		return "", false, err
	}
	defer rows.Close() //nolint:errcheck
	if !rows.Next() {
		return "", false, rows.Err()
	}
	var raw sql.RawBytes
	if err := rows.Scan(&raw); err != nil {
		return "", false, err
	}
	role, texts := store.MessageText(raw)
	return strings.Join(texts, "\n\n"), role == "user", rows.Err()
}

func registerTurns(r *router.Registry, s *Service) {
	r.Handle(http.MethodGet, "/api/threads/:id/turns", GroupB22, false, s.turns)
}

func clipTurnText(s string) string {
	n := 0
	for i := range s {
		if n == turnText {
			return s[:i]
		}
		n++
	}
	return s
}

// readTurns is the thread's turns; nil, nil: no such thread.
func readTurns(tx dbtx, id string) ([]any, error) {
	t, err := threadsTable.One(tx, `WHERE "id" = ?`, id)
	if err != nil || t == nil {
		return nil, err
	}
	if ok, err := rawMetadataOK(tx, id); err != nil || !ok {
		return nil, deferWhy("metadata unreadable") // Node's JSON.parse throws
	}
	turns := []any{}
	meta, _ := jsonx.AsObject(t.Val("metadata"))
	var path []any
	if meta != nil {
		path, _ = meta.Val("activePath").([]any)
	}
	if len(path) == 0 {
		return turns, nil
	}
	rows, err := tx.Query(threadTurnsSQL, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close() //nolint:errcheck
	text := map[string]string{}
	big := map[string]int64{}
	for rows.Next() {
		var rid string
		var rt sql.NullString
		var row sql.NullInt64
		if err := rows.Scan(&rid, &rt, &row); err != nil {
			return nil, err
		}
		if row.Valid {
			big[rid] = row.Int64
			continue
		}
		text[rid] = rt.String
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close() //nolint:errcheck // done with; bigTurn asks on the same connection
	for rid, row := range big {
		t, mine, err := bigTurn(tx, row)
		if err != nil {
			return nil, err
		}
		if mine {
			text[rid] = t
		}
	}
	for _, v := range path {
		mid, ok := v.(string)
		if !ok {
			continue
		}
		mt, ok := text[mid]
		if !ok {
			continue
		}
		delete(text, mid) // a path never holds an id twice; if it does, once
		o := jsonx.NewObject()
		o.Set("id", mid)
		o.Set("text", clipTurnText(mt))
		turns = append(turns, o)
	}
	return turns, nil
}

func (s *Service) turns(w http.ResponseWriter, r *http.Request, _ []byte, _ bool) error {
	db, err := s.db()
	if err != nil {
		return err
	}
	id := router.Param(r, "id")
	var turns []any
	if err := readTx(r.Context(), db, func(tx dbtx) (err error) {
		turns, err = readTurns(tx, id)
		logDefer(id, err)
		return err
	}); err != nil {
		return err
	}
	if turns == nil {
		httpx.Error(w, r, 404, "Thread not found")
		return nil
	}
	o := jsonx.NewObject()
	o.Set("turns", turns)
	httpx.JSON(w, r, 200, o)
	return nil
}
