package herdr

import (
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

// TestArchiveGolden: archive.ts HerdrArchive (with resumableAgentOf) and
// its Go port answer the same and write the same file, for every case in
// testdata/archive-cases.json (archive.golden.test.ts writes the golden).
func TestArchiveGolden(t *testing.T) {
	raw, err := os.ReadFile("testdata/archive-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := jsonx.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	cases := asList(ccGet(doc, "cases"))
	goldenRaw, err := os.ReadFile("testdata/archive-golden.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	golden := strings.Split(strings.TrimSuffix(string(goldenRaw), "\n"), "\n")
	if len(golden) != len(cases) {
		t.Fatalf("golden has %d lines, cases %d", len(golden), len(cases))
	}
	for i, cv := range cases {
		c := objOf(cv)
		got := jsonx.MarshalString(obj("name", c.Val("name"), "out", runArchiveCase(t, c, t.TempDir())))
		if got != golden[i] {
			t.Errorf("case %d %v:\n go: %s\n ts: %s", i, c.Val("name"), got, golden[i])
		}
	}
}

// jsFraction36 is x.toString(36) without its "0." for an x in [0, 1) that
// base 36 writes out exactly (k/2^n).
func jsFraction36(x float64) string {
	var b strings.Builder
	for x > 0 {
		x *= 36
		d := math.Floor(x)
		b.WriteByte("0123456789abcdefghijklmnopqrstuvwxyz"[int(d)])
		x -= d
	}
	return b.String()
}

func runArchiveCase(t *testing.T, c *jsonx.Object, dir string) any {
	file := filepath.Join(dir, "sub", "archived-tabs.json")
	if s, ok := c.Val("file").(string); ok {
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	random := asAnyList(c.Val("random"))
	open := func() *HerdrArchive {
		a := NewHerdrArchive(file)
		a.Suffix = func() string {
			x := 0.5
			if len(random) > 0 {
				x, random = random[0].(float64), random[1:]
			}
			s := jsFraction36(x)
			if len(s) > 6 {
				s = s[:6]
			}
			return s
		}
		return a
	}
	read := func() any {
		b, err := os.ReadFile(file)
		if err != nil {
			return nil
		}
		return string(b)
	}
	a := open()
	out := []any{}
	for _, opv := range asList(c.Val("ops")) {
		op := objOf(opv)
		var r any
		switch name := op.Val("op"); name {
		case "list":
			l := []any{}
			for _, ch := range a.List() {
				l = append(l, ch)
			}
			r = l
		case "count":
			r = float64(a.Count())
		case "get":
			if ch := a.Get(jsonx.ToString(op.Val("id"))); ch != nil {
				r = ch
			}
		case "settings":
			r = a.Settings().Object()
		case "setSettings":
			r = a.SetSettings(objOf(op.Val("change"))).Object()
		case "add":
			r = a.Add(objOf(op.Val("chat")))
		case "remove":
			r = a.Remove(jsonx.ToString(op.Val("id")))
		case "forget":
			open := []OpenSession{}
			for _, p := range asAnyList(op.Val("open")) {
				l := asAnyList(p)
				open = append(open, OpenSession{Agent: jsonx.ToString(l[0]), Session: jsonx.ToString(l[1])})
			}
			r = a.ForgetSessions(open)
		case "hide":
			a.Hide(jsonx.ToString(op.Val("agent")), jsonx.ToString(op.Val("session")))
		case "hideMany":
			for i := 0; i < int(jsonx.ToNumber(op.Val("n"))); i++ {
				a.Hide("pi", "k"+jsonx.FormatNumber(float64(i)))
			}
		case "known":
			l := []any{}
			for _, k := range snKeys(a.KnownSessions()) {
				l = append(l, k)
			}
			r = l
		case "knownCount":
			r = float64(len(a.KnownSessions()))
		case "reload":
			a = open()
		case "file":
			r = read()
		case "fileSummary":
			s, _ := read().(string)
			f, _ := jsonx.Parse([]byte(s))
			hidden, ok := ccGet(f, "hidden").([]any)
			if !ok || len(hidden) == 0 {
				t.Fatalf("no hidden list in %s", s)
			}
			r = []any{float64(len(hidden)), hidden[0], hidden[len(hidden)-1]}
		case "resumable":
			if s := ResumableAgentOf(objOf(op.Val("pane"))); s != "" {
				r = s
			}
		default:
			t.Fatalf("unknown op %v", name)
		}
		frozen, err := jsonx.Parse([]byte(jsonx.MarshalString(r)))
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, []any{op.Val("op"), frozen})
	}
	return out
}

// TestArchiveMirrorsNode: the lines of archive.ts this port follows are
// still there (a change to them is a change to port).
func TestArchiveMirrorsNode(t *testing.T) {
	src := readNodeSource(t, "archive.ts")
	for _, want := range []string{
		"export const DEFAULT_ARCHIVE_SETTINGS: ArchiveSettings = { sleep_enabled: true, sleep_minutes: 30, reap_enabled: true, reap_minutes: 10 };",
		"this.chats = (f.chats ?? []).map(HerdrArchive.cleanChat).filter((c): c is ArchivedChat => !!c);",
		"this.hiddenKeys = [key, ...this.hiddenKeys].slice(0, 2_000);",
		"const entry: ArchivedChat = { ...chat, id: chat.id || `${chat.archived_at.toString(36)}-${Math.random().toString(36).slice(2, 8)}` };",
		"this.chats = [entry, ...this.chats.filter(c => !(c.agent === entry.agent && c.session === entry.session))];",
		"fs.writeFileSync(this.file, JSON.stringify({ settings: this.prefs, chats: this.chats, hidden: this.hiddenKeys }));",
		"sleep_minutes: Math.round(num(v?.sleep_minutes, 5, 24 * 60, d.sleep_minutes)),",
		"reap_minutes: Math.round(num(v?.reap_minutes, 1, 24 * 60, d.reap_minutes)),",
		"reason: o.reason === 'manual' || o.reason === 'room' ? o.reason : 'auto',",
		"args: Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === 'string') : [],",
		"const agent = p.agent === 'omp' ? 'omp' : (p.agent_session?.agent ?? p.agent ?? null);",
	} {
		if !strings.Contains(src, want) {
			t.Errorf("archive.ts no longer has %q", want)
		}
	}
}
