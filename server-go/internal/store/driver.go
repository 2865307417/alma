package store

import (
	"context"
	"database/sql/driver"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"sync/atomic"

	"github.com/ncruces/go-sqlite3"
	ncdriver "github.com/ncruces/go-sqlite3/driver"
	"github.com/ncruces/go-sqlite3/ext/fts5"

	"github.com/yetone/alma/server-go/internal/sqlitevec"
)

// The driver is github.com/ncruces/go-sqlite3 (SQLite translated to Go
// through Wasm, no cgo) with sqlite-vec and FTS5 registered on every
// connection, so the Go server can use the vec0 tables Node's memory service
// writes and the messages_fts index (search, message deletes). The Wasm
// build carries FTS5 as a separate module: without it every messages_fts
// statement fails with "no such module: fts5".
//
// Two of its conveniences change what a scan into *any returns, and the
// handlers mirror better-sqlite3, which has neither:
//   - a column declared BOOLEAN (providers.enabled, chat_threads.
//     is_generating) holding 0/1 scans as a Go bool. Node reads the
//     integer; rows (below) hands back the int64.
//   - a TEXT value that is exactly an RFC 3339 timestamp, in a column not
//     declared TEXT (an expression, an untyped column), scans as a
//     time.Time. DSN's _timefmt=sqlite turns that off. (A column declared
//     DATE/TIME/DATETIME/TIMESTAMP would still decode; Node's schema has
//     none.)

var registerVec sync.Once

func newConnector(dsn string) (driver.Connector, error) {
	registerVec.Do(func() {
		sqlite3.AutoExtension(sqlitevec.Register)
		sqlite3.AutoExtension(func(c *sqlite3.Conn) error { return fts5.Register(c) })
	})
	c, err := (&ncdriver.SQLite{}).OpenConnector(dsn)
	if err != nil {
		return nil, err
	}
	return connector{c}, nil
}

// MaxMemory is how far one connection's Wasm memory may grow (the driver's
// own limit is 256 MB). It is only taken as a query needs it, and given back
// when the connection closes.
const MaxMemory = 512 << 20

// ErrOutOfMemory is a statement that needed more than MaxMemory: one message
// of a chat too large to sort or to take apart in SQLite.
var ErrOutOfMemory = errors.New("sqlite: out of memory")

// oomText is the driver's errutil.OOMErr (an internal package).
const oomText = "sqlite3: out of memory"

// health is whether a connection may be used again. The driver panics when
// SQLite runs out of memory, which ended the whole server (postmortem 506).
// Here it is that one statement's error, and the connection is dropped: its
// memory is full, and only closing it gives that back.
type health struct{ full atomic.Bool }

// guard is deferred around each call into the driver: running out of memory
// becomes *err. Any other panic goes on.
func (h *health) guard(err *error) {
	p := recover()
	if p == nil {
		return
	}
	if e, ok := p.(error); !ok || e.Error() != oomText {
		panic(p)
	}
	h.full.Store(true)
	*err = fmt.Errorf("%w (a connection holds %d MB at most)", ErrOutOfMemory, MaxMemory>>20)
}

type connector struct{ driver.Connector }

func (c connector) Connect(ctx context.Context) (_ driver.Conn, err error) {
	h := &health{}
	defer h.guard(&err)
	dc, err := c.Connector.Connect(sqlite3.WithMaxMemory(ctx, MaxMemory))
	if err != nil {
		return nil, err
	}
	return conn{dc.(ncConn), h}, nil
}

// ncConn is what the ncruces conn implements (driver.Conn above
// ConnBeginTx, ConnPrepareContext, ExecerContext, NamedValueChecker).
type ncConn interface {
	driver.Conn
	driver.ConnBeginTx
	driver.ConnPrepareContext
	driver.ExecerContext
	driver.NamedValueChecker
}

type conn struct {
	ncConn
	h *health
}

// IsValid tells database/sql to close a connection that ran out of memory
// instead of putting it back in the pool.
func (c conn) IsValid() bool { return !c.h.full.Load() }

func (c conn) Close() (err error) {
	defer c.h.guard(&err)
	return c.ncConn.Close()
}

func (c conn) Begin() (driver.Tx, error) {
	return c.BeginTx(context.Background(), driver.TxOptions{})
}

func (c conn) BeginTx(ctx context.Context, opts driver.TxOptions) (_ driver.Tx, err error) {
	defer c.h.guard(&err)
	t, err := c.ncConn.BeginTx(ctx, opts)
	if err != nil {
		return nil, err
	}
	return tx{t, c.h}, nil
}

func (c conn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (_ driver.Result, err error) {
	defer c.h.guard(&err)
	return c.ncConn.ExecContext(ctx, query, args)
}

func (c conn) Prepare(query string) (driver.Stmt, error) {
	return c.PrepareContext(context.Background(), query)
}

func (c conn) PrepareContext(ctx context.Context, query string) (_ driver.Stmt, err error) {
	defer c.h.guard(&err)
	s, err := c.ncConn.PrepareContext(ctx, query)
	if err != nil {
		return nil, err
	}
	return stmt{s.(ncStmt), c.h}, nil
}

type tx struct {
	driver.Tx
	h *health
}

func (t tx) Commit() (err error) {
	defer t.h.guard(&err)
	return t.Tx.Commit()
}

func (t tx) Rollback() (err error) {
	defer t.h.guard(&err)
	return t.Tx.Rollback()
}

type ncStmt interface {
	driver.Stmt
	driver.StmtExecContext
	driver.StmtQueryContext
	driver.NamedValueChecker
}

type stmt struct {
	ncStmt
	h *health
}

func (s stmt) Close() (err error) {
	defer s.h.guard(&err)
	return s.ncStmt.Close()
}

func (s stmt) Exec(args []driver.Value) (_ driver.Result, err error) {
	defer s.h.guard(&err)
	return s.ncStmt.Exec(args) //nolint:staticcheck // database/sql's fallback
}

func (s stmt) ExecContext(ctx context.Context, args []driver.NamedValue) (_ driver.Result, err error) {
	defer s.h.guard(&err)
	return s.ncStmt.ExecContext(ctx, args)
}

func (s stmt) Query(args []driver.Value) (_ driver.Rows, err error) {
	defer s.h.guard(&err)
	r, err := s.ncStmt.Query(args) //nolint:staticcheck // database/sql's fallback
	if err != nil {
		return nil, err
	}
	return rows{r.(ncRows), s.h}, nil
}

func (s stmt) QueryContext(ctx context.Context, args []driver.NamedValue) (_ driver.Rows, err error) {
	defer s.h.guard(&err)
	r, err := s.ncStmt.QueryContext(ctx, args)
	if err != nil {
		return nil, err
	}
	return rows{r.(ncRows), s.h}, nil
}

type ncRows interface {
	driver.Rows
	driver.RowsColumnTypeDatabaseTypeName
	driver.RowsColumnTypeNullable
	driver.RowsColumnTypeScanType
}

type rows struct {
	ncRows
	h *health
}

func (r rows) Close() (err error) {
	defer r.h.guard(&err)
	return r.ncRows.Close()
}

func (r rows) Next(dest []driver.Value) (err error) {
	defer r.h.guard(&err)
	if err := r.ncRows.Next(dest); err != nil {
		return err
	}
	for i, v := range dest {
		if b, ok := v.(bool); ok {
			dest[i] = boolInt(b)
		}
	}
	return nil
}

func (r rows) ColumnTypeScanType(index int) reflect.Type {
	t := r.ncRows.ColumnTypeScanType(index)
	if t == reflect.TypeFor[bool]() {
		return reflect.TypeFor[int64]()
	}
	return t
}

func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}
