package feishubridge

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/feishu"
	"github.com/yetone/alma/server-go/internal/jsonx"
)

// ownedService is a Service holding the bot (Config.BotInGo) over the fake
// lark-cli, its settings settable.
func ownedService(t *testing.T, f *fakeRT, configured bool) (*Service, func(string)) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	var mu sync.Mutex
	settings := `{"feishu":{"enabled":true}}`
	var logs []string
	s := New(Config{
		RT: f.rt,
		Settings: func(context.Context) (*jsonx.Object, error) {
			mu.Lock()
			defer mu.Unlock()
			return parseObj(t, settings), nil
		},
		Logf: func(format string, a ...any) {
			mu.Lock()
			logs = append(logs, format)
			mu.Unlock()
			t.Logf(format, a...)
		},
		CLI:       &feishu.CLI{Home: t.TempDir()},
		BotInGo:   true,
		StatePath: func(p string) string { return "" },
		Profile: func(brand string) (bool, []string) {
			return configured, []string{"--profile", "alma-" + brand}
		},
	})
	t.Cleanup(s.Close)
	return s, func(v string) {
		mu.Lock()
		settings = v
		mu.Unlock()
	}
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func countArgs(log func() []string, sub string) int {
	n := 0
	for _, l := range log() {
		if strings.Contains(l, sub) {
			n++
		}
	}
	return n
}

// Boot starts an enabled brand's bot here: bot info, then lark-cli's event
// consumer, with no call to Node; Stop ends both; a settings write that
// changes the section restarts it, one that leaves it alone does not.
func TestOwnedLifecycle(t *testing.T) {
	_, log := fakeLark(t)
	f := &fakeRT{}
	s, set := ownedService(t, f, true)

	s.Boot()
	waitFor(t, "the event consumer", func() bool { return countArgs(log, "event consume") == 1 })
	waitFor(t, "a running bot", func() bool {
		st := s.Status("feishu")
		return st != nil && st.Val("running") == true && st.Val("wsConnected") == true
	})
	if st := s.Status("lark"); st != nil {
		t.Errorf("lark bridge without lark.enabled: %s", jsonx.MarshalString(st))
	}
	if present, hasBot, profile := s.Bridge("feishu"); !present || !hasBot || strings.Join(profile, " ") != "--profile alma-feishu" {
		t.Errorf("bridge %v %v %v", present, hasBot, profile)
	}
	if n := countArgs(log, "/open-apis/bot/v3/info"); n != 1 {
		t.Errorf("bot info calls %d", n)
	}
	want := "--profile alma-feishu event consume im.message.receive_v1 --as bot --quiet"
	if countArgs(log, want) != 1 {
		t.Errorf("consumer args: %v", log())
	}

	// The same section: nothing; a changed one: a restart (a second consumer).
	prev := parseObj(t, `{"feishu":{"enabled":true}}`)
	s.SettingsWritten(prev, parseObj(t, `{"feishu":{"enabled":true}}`))
	time.Sleep(200 * time.Millisecond)
	if n := countArgs(log, "event consume"); n != 1 {
		t.Errorf("an unchanged section restarted the bot (%d consumers)", n)
	}
	set(`{"feishu":{"enabled":true,"defaultModel":"p:m"}}`)
	s.SettingsWritten(prev, parseObj(t, `{"feishu":{"enabled":true,"defaultModel":"p:m"}}`))
	waitFor(t, "the restarted consumer", func() bool { return countArgs(log, "event consume") == 2 })

	// Disabled: the next restart leaves no bridge (Node's initialize returns).
	set(`{"feishu":{"enabled":false}}`)
	s.Restart("feishu")
	waitFor(t, "no bridge", func() bool { return s.Status("feishu") == nil })

	set(`{"feishu":{"enabled":true}}`)
	s.Restart("feishu")
	waitFor(t, "the bridge again", func() bool { return s.Status("feishu") != nil })
	stops := countArgs(log, "event stop")
	s.Stop("feishu")
	if s.Status("feishu") != nil {
		t.Error("a bridge after Stop")
	}
	// Node bd5050160: a stopped bot ends lark-cli's event bus.
	if n := countArgs(log, "event stop"); n != stops+1 {
		t.Errorf("event stop on Stop: %d, want %d", n, stops+1)
	}
	if c := f.take(); len(c) != 0 {
		t.Errorf("calls to Node: %v", c)
	}
}

// Not connected: the bridge is there (getStatus answers), with no bot and no
// lark-cli call; ChatSend answers sent with no message id, as Node's
// this.bot?.sendPhoto(…) ?? null.
func TestOwnedNotConnected(t *testing.T) {
	_, log := fakeLark(t)
	f := &fakeRT{}
	s, _ := ownedService(t, f, false)
	s.Boot()
	waitFor(t, "the bridge", func() bool { return s.Status("feishu") != nil })
	if st := s.Status("feishu"); st.Val("running") != false {
		t.Errorf("status %s", jsonx.MarshalString(st))
	}
	res, ok := s.ChatSend(context.Background(), "feishu", parseObj(t, `{"chatId":"oc_1","filePath":"/x.png","kind":"photo"}`))
	if !ok || jsonx.MarshalString(res) != `{"sent":true,"messageId":null}` {
		t.Errorf("chat send %v %s", ok, jsonx.MarshalString(res))
	}
	res, ok = s.ChatSend(context.Background(), "lark", parseObj(t, `{"chatId":"oc_1","filePath":"/x.png","kind":"photo"}`))
	if !ok || jsonx.MarshalString(res) != `{"inactive":true}` {
		t.Errorf("lark chat send %v %s", ok, jsonx.MarshalString(res))
	}
	if l := log(); len(l) != 0 {
		t.Errorf("lark-cli calls: %v", l)
	}
}

// The photo and file sends: lark-cli's +messages-send / +messages-reply
// with the base name, run in the file's directory; a caption follows as
// text; a failed file upload is sent as its name.
func TestOwnedMediaSends(t *testing.T) {
	f := &fakeRT{}
	b := goSendBot(t, f)
	b.owned = true
	b.tr = newTransport(b)
	dir, log := fakeLark(t)
	media := t.TempDir()
	png := filepath.Join(media, "a.png")
	doc := filepath.Join(media, "b.pdf")

	if id := b.sendPhoto("oc_1", png, "look", "", false); id != "om_media" {
		t.Errorf("photo id %q", id)
	}
	if id := b.sendFile("oc_1", doc, "", "om_in", true); id != "om_media" {
		t.Errorf("file id %q", id)
	}
	os.WriteFile(filepath.Join(dir, "media-fails"), nil, 0o644)
	if id := b.sendFile("oc_1", doc, "cap", "", false); id != "om_2" {
		t.Errorf("fallback id %q", id)
	}
	want := []string{
		`--profile alma-feishu im +messages-send --chat-id oc_1 --image a.png --as bot`,
		`--profile alma-feishu api POST /open-apis/im/v1/messages --as bot --params {"receive_id_type":"chat_id"} --data {"receive_id":"oc_1","msg_type":"post","content":"{\"zh_cn\":{\"content\":[[{\"tag\":\"md\",\"text\":\"look\"}]]}}"}`,
		`--profile alma-feishu im +messages-reply --message-id om_in --reply-in-thread --file b.pdf --as bot`,
		`--profile alma-feishu im +messages-send --chat-id oc_1 --file b.pdf --as bot`,
		`--profile alma-feishu api POST /open-apis/im/v1/messages --as bot --params {"receive_id_type":"chat_id"} --data {"receive_id":"oc_1","msg_type":"post","content":"{\"zh_cn\":{\"content\":[[{\"tag\":\"md\",\"text\":\"cap\\n📎 b.pdf\"}]]}}"}`,
	}
	if got := log(); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("lark-cli calls:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "log"))
	for _, l := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.Contains(l, "+messages-") {
			cwd, _, _ := strings.Cut(l, "|")
			if r1, _ := filepath.EvalSymlinks(cwd); r1 != mustEval(t, media) {
				t.Errorf("media send cwd %q, want %q", cwd, media)
			}
		}
	}
	var texts []string
	for _, h := range b.ledger.recent("oc_1", 10) {
		texts = append(texts, str(h.Val("text")))
	}
	if strings.Join(texts, "|") != "look|look|[file: b.pdf]|cap\n📎 b.pdf" {
		t.Errorf("ledger %q", texts)
	}
	if c := f.take(); len(c) != 0 {
		t.Errorf("calls to Node: %v", c)
	}
}

func mustEval(t *testing.T, p string) string {
	t.Helper()
	r, err := filepath.EvalSymlinks(p)
	if err != nil {
		t.Fatal(err)
	}
	return r
}
