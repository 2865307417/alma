package chanops

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/routetest"
)

func TestChatLogLine(t *testing.T) {
	at := time.Date(2026, 11, 24, 23, 5, 9, 0, time.FixedZone("x", 8*3600))
	file, line := ChatLogLine("/g", "discord", "700", "Uma", "a\nb", false, "", at, "m1")
	if file != filepath.Join("/g", "discord_700_2026-11-24.log") || line != "[15:05:09] [msg:m1] [Uma]: a b\n" {
		t.Fatalf("%q %q", file, line)
	}
	_, line = ChatLogLine("/g", "feishu", "oc", "Alma", "hi", true, "[Alma]", at, "")
	if line != "[15:05:09] [Alma]: hi\n" {
		t.Fatalf("%q", line)
	}
}

func TestCut16(t *testing.T) {
	if s, ok := Cut16("ab😀", 3); ok || s != "" {
		t.Fatalf("split pair: %q %v", s, ok)
	}
	if s, ok := Cut16("ab😀c", 4); !ok || s != "ab😀" {
		t.Fatalf("%q %v", s, ok)
	}
}

func TestFilesInParts(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	f := filepath.Join(home, "out.png")
	os.WriteFile(f, []byte("x"), 0o644)
	sent := filepath.Join(home, "sent.txt")
	os.WriteFile(sent, []byte("x"), 0o644)
	os.MkdirAll(filepath.Join(home, "dir.d"), 0o755)
	parse := func(s string) []any {
		v, err := jsonx.Parse([]byte(s))
		if err != nil {
			t.Fatal(err)
		}
		return v.([]any)
	}
	got, err := filesInParts(parse(`[{"type":"text","text":"~/out.png"},{"type":"tool-Bash","result":"wrote ~/out.png. and ~/sent.txt, ~/dir.d /no/such.csv"}]`), map[string]bool{sent: true})
	if err != nil || len(got) != 1 || got[0] != f {
		t.Fatalf("%v %v", got, err)
	}
	if _, err := filesInParts(parse(`[{"type":"tool-Bash","text":{"x":1}}]`), nil); err != ErrNode {
		t.Fatalf("non-string text: %v", err)
	}
	got, err = filesInParts(parse(`[{"type":"tool-Bash","result":"nothing here"},{"type":"tool-Read","result":""}]`), nil)
	if err != nil || len(got) != 0 {
		t.Fatalf("%v %v", got, err)
	}
}

func TestAssistantMessageSkipsSubagentRows(t *testing.T) {
	const msgSchema = `CREATE TABLE chat_messages (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, parent_id TEXT, slot_id TEXT,
 depth INTEGER NOT NULL DEFAULT 0, parent_tool_call_id TEXT, message TEXT NOT NULL, timestamp TEXT NOT NULL, metadata TEXT DEFAULT '{}',
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`
	db := routetest.DB(t, msgSchema)
	add := func(id, role, text, ts, ptc string) {
		t.Helper()
		msg := `{"id":"` + id + `","role":"` + role + `","parts":[{"type":"text","text":"` + text + `"}]}`
		var p any
		if ptc != "" {
			p = ptc
		}
		if _, err := db.Exec(`INSERT INTO chat_messages (id, thread_id, parent_tool_call_id, message, timestamp, created_at, updated_at) VALUES (?, 't1', ?, ?, ?, ?, ?)`, id, p, msg, ts, ts, ts); err != nil {
			t.Fatal(err)
		}
	}
	add("a1", "assistant", "First main", "2026-12-12T01:00:00.000Z", "")
	add("a2", "assistant", "Second main", "2026-12-12T01:01:00.000Z", "")
	add("sub1", "assistant", "Subagent", "2026-12-12T01:05:00.000Z", "tc_1")

	ctx := context.Background()
	last, err := LastAssistant(ctx, db, "t1")
	if err != nil || last == nil || last.Val("id") != "a2" {
		t.Fatalf("LastAssistant: %v %v", last, err)
	}
	byID, err := AssistantMessage(ctx, db, "t1", "a1")
	if err != nil || byID == nil || byID.Val("id") != "a1" {
		t.Fatalf("AssistantMessage(a1): %v %v", byID, err)
	}
	subID, err := AssistantMessage(ctx, db, "t1", "sub1")
	if err != nil || subID == nil || subID.Val("id") != "a2" {
		t.Fatalf("AssistantMessage(sub1) should skip subagent row: %v %v", subID, err)
	}
}

func TestResolvePersonalThreadEffort(t *testing.T) {
	const effortSchema = `
CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT, path TEXT, is_temporary INTEGER NOT NULL DEFAULT 0, project_config TEXT);
CREATE TABLE chat_threads (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, model TEXT, tools TEXT, tools_compact_view INTEGER,
 prompt_app_id TEXT, workspace_id TEXT, artifact_workspace_id TEXT,
 is_generating INTEGER DEFAULT 0, is_favorited INTEGER DEFAULT 0, is_favorite_pinned INTEGER DEFAULT 0, favorite_pinned_order INTEGER,
 sidebar_pin_slot INTEGER, is_incognito INTEGER DEFAULT 0, enable_artifacts INTEGER DEFAULT 0, parent_thread_id TEXT,
 reasoning_effort TEXT DEFAULT 'medium', fast_mode INTEGER, skill_ids TEXT, metadata TEXT DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE app_settings (id TEXT PRIMARY KEY, settings_data TEXT NOT NULL);
`
	db := routetest.DB(t, effortSchema)
	for _, q := range []string{
		`INSERT INTO workspaces (id, name, path, is_temporary, project_config) VALUES ('ws-proj', 'Proj', '/p', 0, '{"defaultReasoningEffort":"xhigh"}')`,
		`INSERT INTO workspaces (id, name, path, is_temporary, project_config) VALUES ('ws-plain', 'Plain', '/q', 0, NULL)`,
		`INSERT INTO chat_threads (id, title, workspace_id, reasoning_effort, created_at, updated_at) VALUES ('main', 'Main', 'ws-plain', 'high', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		`INSERT INTO app_settings VALUES ('default', '{"chat":{"newChatReasoningEffort":"low"}}')`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	ctx := context.Background()

	// 1. Explicit wins over project default, global setting, and parent thread.
	if got := ResolvePersonalThreadEffort(ctx, db, "max", "ws-proj", "main"); got != "max" {
		t.Fatalf("explicit = %q, want max", got)
	}
	// 2. Project default wins over global setting and parent thread.
	if got := ResolvePersonalThreadEffort(ctx, db, "", "ws-proj", "main"); got != "xhigh" {
		t.Fatalf("project = %q, want xhigh", got)
	}
	// 3. Global chat.newChatReasoningEffort wins over parent thread.
	if got := ResolvePersonalThreadEffort(ctx, db, "", "ws-plain", "main"); got != "low" {
		t.Fatalf("global = %q, want low", got)
	}
	// 4. Parent thread effort wins when global chat.newChatReasoningEffort is unset.
	if _, err := db.Exec(`UPDATE app_settings SET settings_data = '{"chat":{}}' WHERE id = 'default'`); err != nil {
		t.Fatal(err)
	}
	if got := ResolvePersonalThreadEffort(ctx, db, "", "ws-plain", "main"); got != "high" {
		t.Fatalf("parent = %q, want high", got)
	}
	// 5. Fallback to medium when nothing is configured.
	if got := ResolvePersonalThreadEffort(ctx, db, "", "ws-plain", ""); got != "medium" {
		t.Fatalf("fallback = %q, want medium", got)
	}

	// CreateThreadWithEffortTx writes the requested effort and falls back to medium on bogus values.
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	id1, err := CreateThreadWithEffortTx(ctx, tx, "Low", "p:m", "ws-plain", nil, "low")
	if err != nil {
		t.Fatal(err)
	}
	id2, err := CreateThreadWithEffortTx(ctx, tx, "Bogus", "p:m", "ws-plain", nil, "bogus")
	if err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var e1, e2 string
	if err := db.QueryRow(`SELECT reasoning_effort FROM chat_threads WHERE id = ?`, id1).Scan(&e1); err != nil || e1 != "low" {
		t.Fatalf("id1 effort = %q err = %v", e1, err)
	}
	if err := db.QueryRow(`SELECT reasoning_effort FROM chat_threads WHERE id = ?`, id2).Scan(&e2); err != nil || e2 != "medium" {
		t.Fatalf("id2 effort = %q err = %v", e2, err)
	}
}
