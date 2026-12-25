package dataexport

import (
	"archive/zip"
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/router"
	"github.com/yetone/alma/server-go/internal/routetest"
)

const schema = `
CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT, is_temporary INTEGER NOT NULL DEFAULT 0, project_config TEXT);
CREATE TABLE chat_threads (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, model TEXT, tools TEXT, tools_compact_view INTEGER,
 prompt_app_id TEXT, workspace_id TEXT, artifact_workspace_id TEXT,
 is_generating INTEGER DEFAULT 0, is_favorited INTEGER DEFAULT 0, is_favorite_pinned INTEGER DEFAULT 0, favorite_pinned_order INTEGER,
 sidebar_pin_slot INTEGER, is_incognito INTEGER DEFAULT 0, enable_artifacts INTEGER DEFAULT 0, parent_thread_id TEXT,
 reasoning_effort TEXT DEFAULT 'medium', fast_mode INTEGER, skill_ids TEXT, metadata TEXT DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE chat_messages (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, parent_id TEXT, slot_id TEXT,
 depth INTEGER NOT NULL DEFAULT 0, parent_tool_call_id TEXT, message TEXT NOT NULL, timestamp TEXT NOT NULL, metadata TEXT DEFAULT '{}',
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE app_settings (id TEXT PRIMARY KEY, settings_data TEXT NOT NULL);
CREATE TABLE prompts (id TEXT PRIMARY KEY, name TEXT NOT NULL, content TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, registry_id TEXT, name TEXT NOT NULL, description TEXT, config TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, last_error TEXT, installed_at TEXT NOT NULL, updated_at TEXT NOT NULL);
`

type rig struct {
	db    *sql.DB
	reg   *router.Registry
	ready *bool
}

func setup(t *testing.T) rig {
	t.Helper()
	db := routetest.DB(t, schema)
	ready := false
	reg := router.New("")
	(&Service{
		DB:          func() *sql.DB { return db },
		MemoryReady: func(context.Context) (bool, error) { return ready, nil },
		Now:         func() time.Time { return time.Date(2026, 3, 4, 5, 6, 7, 8e6, time.UTC) },
	}).Register(reg)
	return rig{db, reg, &ready}
}

func (g rig) exec(t *testing.T, q string, args ...any) {
	t.Helper()
	if _, err := g.db.Exec(q, args...); err != nil {
		t.Fatal(err)
	}
}

func unzip(t *testing.T, b []byte) ([]string, map[string]string) {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	files := map[string]string{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			t.Fatal(err)
		}
		names = append(names, f.Name)
		files[f.Name] = string(data)
	}
	return names, files
}

func (g rig) export(t *testing.T, q string) ([]string, map[string]string) {
	t.Helper()
	w, err := routetest.Do(t, g.reg, "GET", "/api/data/export"+q, "")
	if err != nil || w.Code != 200 {
		t.Fatalf("%s: %v %d %s", q, err, w.Code, w.Body.String())
	}
	if ct, cd := w.Header().Get("Content-Type"), w.Header().Get("Content-Disposition"); ct != "application/zip" || cd != `attachment; filename="alma-backup-2026-03-04.zip"` {
		t.Fatalf("headers %q %q", ct, cd)
	}
	return unzip(t, w.Body.Bytes())
}

func TestExport(t *testing.T) {
	g := setup(t)
	names, files := g.export(t, "?include=threads,settings")
	if strings.Join(names, " ") != "threads.json settings.json manifest.json" {
		t.Fatal(names)
	}
	if files["threads.json"] != "[]" || files["settings.json"] != "{}" {
		t.Fatal(files)
	}
	if want := "{\n  \"version\": 1,\n  \"exportedAt\": \"2026-03-04T05:06:07.008Z\",\n  \"includedData\": [\n    \"threads\",\n    \"settings\"\n  ]\n}"; files["manifest.json"] != want {
		t.Fatalf("manifest %s", files["manifest.json"])
	}

	g.exec(t, `INSERT INTO chat_threads (id, title, created_at, updated_at) VALUES ('t1', 'One', '2026-01-01', '2026-01-02'), ('t2', 'Two', '2026-01-01', '2026-01-03')`)
	big := strings.Repeat("x", 10001)
	g.exec(t, `INSERT INTO chat_messages (id, thread_id, message, timestamp, created_at, updated_at) VALUES
		('m1', 't1', ?, '1', 'c', 'u'), ('m2', 't1', '{"role":"assistant","parts":[null]}', '2', 'c', 'u'), ('m3', 't1', '[1]', '3', 'c', 'u')`,
		`{"role":"user","parts":[{"type":"image","image":"data:x"},{"type":"file","data":"`+big+`"},{"type":"file","data":"small"},"s"],"content":[{"type":"image","image":"http://x"}]}`)
	g.exec(t, `INSERT INTO app_settings VALUES ('default', '{"b":1,"a":"<&>"}')`)
	g.exec(t, `INSERT INTO prompts VALUES ('p1', 'P', 'C', 0, 'c', 'u')`)
	g.exec(t, `INSERT INTO mcp_servers VALUES ('s1', NULL, 'S', NULL, '{"command":"x","env":{"K":"secret"}}', 1, 'ok', NULL, '1', '1'), ('s2', NULL, 'T', NULL, '"ab"', 0, 'ok', NULL, '2', '2'), ('s3', NULL, 'U', NULL, '0', 0, 'ok', NULL, '3', '3')`)

	names, files = g.export(t, "?include=mcpServers&include=prompts&include=threads&include=settings&include=bogus")
	if strings.Join(names, " ") != "threads.json prompts.json mcpServers.json settings.json manifest.json" {
		t.Fatal(names)
	}
	threads := files["threads.json"]
	if !strings.HasPrefix(threads, "[\n  {\n    \"id\": \"t2\"") || !strings.HasSuffix(threads, "\n  }\n]") || !strings.Contains(threads, "\n  },\n  {\n    \"id\": \"t1\"") {
		t.Fatalf("threads layout:\n%s", threads)
	}
	parsed, err := jsonx.Parse([]byte(threads))
	if err != nil {
		t.Fatal(err)
	}
	msgs := parsed.([]any)[1].(*jsonx.Object).Val("messages").([]any)
	got := make([]string, len(msgs))
	for i, m := range msgs {
		got[i] = string(jsonx.Marshal(m))
	}
	want := []string{
		`{"role":"user","parts":[{"type":"image","image":"[BASE64_IMAGE_STRIPPED]"},{"type":"file","data":"[LARGE_DATA_STRIPPED]"},{"type":"file","data":"small"},"s"],"content":[{"type":"image","image":"http://x"}],` +
			`"_dbId":"m1","_parentId":null,"_slotId":null,"_depth":0,"_metadata":{},"_createdAt":"c","_updatedAt":"u"}`,
		`{"error":"Failed to export message","role":"assistant","_dbId":"m2","_parentId":null,"_slotId":null,"_depth":0,"_metadata":{},"_createdAt":"c","_updatedAt":"u"}`,
		`{"0":1,"_dbId":"m3","_parentId":null,"_slotId":null,"_depth":0,"_metadata":{},"_createdAt":"c","_updatedAt":"u"}`,
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("messages\n got %s\nwant %s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if files["settings.json"] != "{\n  \"b\": 1,\n  \"a\": \"<&>\"\n}" {
		t.Fatal(files["settings.json"])
	}
	if !strings.HasPrefix(files["prompts.json"], "[\n  {\n    \"id\": \"p1\",") {
		t.Fatal(files["prompts.json"])
	}
	mcp := string(jsonx.Marshal(mustParse(t, files["mcpServers.json"])))
	if mcp != `[{"id":"s3","registryId":null,"name":"U","description":null,"config":null,"enabled":false,"status":"ok","lastError":null,"installedAt":"3","updatedAt":"3"},`+
		`{"id":"s2","registryId":null,"name":"T","description":null,"config":{"0":"a","1":"b"},"enabled":false,"status":"ok","lastError":null,"installedAt":"2","updatedAt":"2"},`+
		`{"id":"s1","registryId":null,"name":"S","description":null,"config":{"command":"x"},"enabled":true,"status":"ok","lastError":null,"installedAt":"1","updatedAt":"1"}]` {
		t.Fatal(mcp)
	}

	// Memories: [] while Node's memory service is not ready.
	_, files = g.export(t, "?include=memories")
	if files["memories.json"] != "[]" {
		t.Fatal(files["memories.json"])
	}
}

func mustParse(t *testing.T, s string) any {
	t.Helper()
	v, err := jsonx.Parse([]byte(s))
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestIncludeSet(t *testing.T) {
	for q, want := range map[string]string{
		"":                         "",
		"include=":                 "",
		"include=%20a%20,,b":       "a b",
		"include=a,b&include=c":    "a,b c",
		"include=%20a&include=b":   " a b",
		"other=threads":            "",
		"include=threads&include=": " threads",
	} {
		v, _ := url.ParseQuery(q)
		var keys []string
		for _, k := range []string{"", " a", "a", "a,b", "b", "c", "threads"} {
			if includeSet(v)[k] {
				keys = append(keys, k)
			}
		}
		if strings.Join(keys, " ") != want {
			t.Errorf("%q: %q, want %q", q, strings.Join(keys, " "), want)
		}
	}
}

func TestDefers(t *testing.T) {
	g := setup(t)
	isDefer := func(q string) {
		t.Helper()
		if _, err := routetest.Do(t, g.reg, "GET", "/api/data/export"+q, ""); !errors.Is(err, httpx.ErrDefer) {
			t.Fatalf("%s: %v, want defer", q, err)
		}
	}
	isDefer("?a;b")
	isDefer("?include=%zz")
	g.exec(t, `INSERT INTO chat_threads (id, title, created_at, updated_at) VALUES ('t1', 'One', 'c', 'u')`)
	g.exec(t, `INSERT INTO chat_messages (id, thread_id, message, timestamp, created_at, updated_at) VALUES ('m1', 't1', '"str"', '1', 'c', 'u')`)
	isDefer("?include=threads")
	g.exec(t, `UPDATE chat_messages SET message = '{"a":"\ud800"}'`)
	isDefer("?include=threads")
	g.exec(t, `UPDATE chat_messages SET message = '{'`)
	isDefer("?include=threads")
	g.exec(t, `INSERT INTO app_settings VALUES ('default', 'not json')`)
	isDefer("?include=settings")
	g.exec(t, `UPDATE app_settings SET settings_data = '{"a":"\udc00"}'`)
	isDefer("?include=settings")
	g.exec(t, `INSERT INTO mcp_servers VALUES ('s1', NULL, 'S', NULL, '"😀"', 1, 'ok', NULL, '1', '1')`)
	isDefer("?include=mcpServers")
	// Everything (no include) needs tables this schema lacks: Node answers.
	isDefer("")
	reg := router.New("")
	(&Service{DB: func() *sql.DB { return g.db }}).Register(reg)
	if _, err := routetest.Do(t, reg, "GET", "/api/data/export?include=memories", ""); !errors.Is(err, httpx.ErrDefer) {
		t.Fatal(err)
	}
}

// A backup has every memory, not the newest hundred.
func TestExportEveryMemory(t *testing.T) {
	g := setup(t)
	*g.ready = true
	g.exec(t, `CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT NOT NULL, metadata TEXT, user_id TEXT, thread_id TEXT, message_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`)
	for i := range 130 {
		at := fmt.Sprintf("2026-01-01T00:%02d:%02d.000Z", i/60, i%60)
		g.exec(t, `INSERT INTO memories (id, content, metadata, created_at, updated_at) VALUES (?, ?, '{}', ?, ?)`, fmt.Sprintf("m%03d", i), fmt.Sprintf("fact %d", i), at, at)
	}
	_, files := g.export(t, "?include=memories")
	parsed, err := jsonx.Parse([]byte(files["memories.json"]))
	if err != nil {
		t.Fatal(err)
	}
	all := parsed.([]any)
	if len(all) != 130 {
		t.Fatalf("%d memories, want 130", len(all))
	}
	if first, last := all[0].(*jsonx.Object).Val("content"), all[129].(*jsonx.Object).Val("content"); first != "fact 129" || last != "fact 0" {
		t.Fatal(first, last)
	}
}
