package herdr

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/yetone/alma/server-go/internal/herdrtranscript"
	"github.com/yetone/alma/server-go/internal/jsonx"
)

// mayMatch passes over lines unparsed, so it must never say no to a line
// whose message has the words.
func TestMessageFinder(t *testing.T) {
	claude := &herdrtranscript.Transcript{Format: herdrtranscript.Claude}
	for _, c := range []struct {
		query, text string
		match       bool
	}{
		{"flicker", "The Flickering sidebar", true},
		{"sidebar flicker", "Flicker in the SIDEBAR", true},
		{"sidebar flicker", "the sidebar is fine", false},
		{"cafe", "Le Café est fermé", true},
		{"café", "a cafe", true},
		{"viet nam", "Việt Nam", true},
		{"搜索", "以往的对话加了搜索。", true},
		{"搜索 对话", "以往的对话加了搜索。", true},
		{"索搜", "以往的对话加了搜索。", false},
		{"か", "これが", true},
		{"привет", "ПРИВЕТ", true},
		{`"quoted"`, `say "Quoted" now`, true},
		{`c:\dev`, `in C:\Dev\alma`, true},
		{"src/app", "see src/app/main.go", true},
		{"a<b&&c>d", "if a<b&&c>d {", true},
		{"two words", "two\n\twords", true},
		{"273k", "at 273\u212a", true},
		{"!!", "stop!!", true},
	} {
		line := []byte(js(obj("type", "user", "uuid", "u", "message", obj("role", "user", "content", c.text))))
		items, err := claude.Parse(line, nil)
		if err != nil || len(items) != 1 {
			t.Fatal(items, err)
		}
		f := newMessageFinder(c.query)
		if _, ok := f.newest(items); ok != c.match {
			t.Errorf("%q in %q: %v", c.query, c.text, ok)
		}
		if may := f.mayMatch(line); may != c.match {
			t.Errorf("%q in the line of %q: %v", c.query, c.text, may)
		}
	}
	if newMessageFinder("  ") != nil {
		t.Fatal("a finder of nothing")
	}
}

func TestSearchArchive(t *testing.T) {
	home, code := t.TempDir(), t.TempDir()
	dir := filepath.Join(home, ".claude", "projects", herdrtranscript.ClaudeProjectDir(code))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	r := &Runtime{Transcripts: NewPaneTranscripts(PaneTranscriptsOptions{Home: home, Getenv: func(string) string { return "" }})}
	chat := func(n byte, lines ...string) *jsonx.Object {
		id := strings.Repeat(string(n), 8) + "-1111-4111-8111-111111111111"
		if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return obj("id", string(n), "agent", "claude", "session", id, "cwd", code)
	}
	say := func(who, text string) string {
		return js(obj("type", who, "uuid", "u", "message", obj("role", who, "content", []any{obj("type", "text", "text", text)})))
	}
	big := `{"type":"user","uuid":"b","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"` + strings.Repeat("deploy ", 700_000) + `"}]}}`
	long := strings.Repeat("filler ", 1500)
	chats := []*jsonx.Object{
		chat('1', say("user", "deploy the old way"), big, say("assistant", "Deploy done the new way"), say("user", "thanks")),
		chat('2', say("user", "nothing here"), big),
		chat('3', say("assistant", long+"then deploy it")),
		obj("id", "4", "agent", "claude", "session", "44444444-1111-4111-8111-111111111111", "cwd", code), // gone
		chat('5', say("user", "deploy")+"\nnot json, deploy", `{"type":"user","isMeta":true,"message":{"role":"user","content":"deploy"}}`),
	}
	hits, cut := r.SearchArchive(context.Background(), chats, "deploy")
	if cut || len(hits) != 3 || hits[0] != (ArchiveHit{"1", "Deploy done the new way"}) || hits[1].ID != "3" || !strings.HasSuffix(hits[1].Snippet, "then deploy it") || hits[2] != (ArchiveHit{"5", "deploy"}) {
		t.Fatalf("%+v %v", hits, cut)
	}
	// Told to stop, it says what it has isn't all.
	ctx, stop := context.WithCancel(context.Background())
	stop()
	if hits, cut := r.SearchArchive(ctx, chats, "deploy"); len(hits) != 0 || !cut {
		t.Fatalf("%+v %v", hits, cut)
	}
	if len(archiveSearchSlots) != 0 {
		t.Fatal("a slot is still held")
	}
}

// BenchmarkSearchArchive is a session of 200 MB with the word at its start.
func BenchmarkSearchArchive(b *testing.B) {
	home, code := b.TempDir(), b.TempDir()
	dir := filepath.Join(home, ".claude", "projects", herdrtranscript.ClaudeProjectDir(code))
	os.MkdirAll(dir, 0o755)
	id := "11111111-1111-4111-8111-111111111111"
	line := func(who string, block *jsonx.Object) string {
		return js(obj("type", who, "uuid", "u", "message", obj("role", who, "content", []any{block}))) + "\n"
	}
	var turn strings.Builder
	turn.WriteString(line("user", obj("type", "text", "text", strings.Repeat("Please look at the sidebar. ", 20))))
	for range 20 {
		turn.WriteString(line("assistant", obj("type", "tool_use", "id", "t", "name", "Bash", "input", obj("command", "ls"))))
		turn.WriteString(line("user", obj("type", "tool_result", "tool_use_id", "t", "content", strings.Repeat("some output\n", 800))))
	}
	turn.WriteString(line("assistant", obj("type", "text", "text", strings.Repeat("The sidebar was fixed. ", 60))))
	text := line("user", obj("type", "text", "text", "zebra")) + strings.Repeat(turn.String(), (200<<20)/turn.Len())
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(text), 0o600); err != nil {
		b.Fatal(err)
	}
	r := &Runtime{Transcripts: NewPaneTranscripts(PaneTranscriptsOptions{Home: home, Getenv: func(string) string { return "" }})}
	chats := []*jsonx.Object{obj("id", "1", "agent", "claude", "session", id, "cwd", code)}
	b.SetBytes(int64(len(text)))
	for b.Loop() {
		if hits, cut := r.SearchArchive(context.Background(), chats, "zebra"); len(hits) != 1 || cut {
			b.Fatal(hits, cut)
		}
	}
}
