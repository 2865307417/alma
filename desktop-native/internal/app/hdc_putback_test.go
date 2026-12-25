package app

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/yetone/alma/desktop-native/internal/herdr"
)

// A message that didn't go comes back to the box ahead of what was typed
// while it was on its way: it was gone for good then (Discord: 8ugMak1r).
func TestHdcFailedSendComesBack(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"error":{"code":"not_submitted","message":"x"}}`))
	}))
	defer srv.Close()

	file, later := &hdcAtt{path: "/a.txt"}, &hdcAtt{path: "/b.txt"}
	for _, tc := range []struct {
		name, since, text string
		atts              []*hdcAtt
		caret, files      int
	}{
		{name: "nothing since", text: "fix the build", caret: 13, files: 1},
		{name: "typed since", since: "and 测试", text: "fix the build\n\nand 测试", caret: 21, files: 1},
		{name: "a file since", atts: []*hdcAtt{later}, text: "fix the build", caret: 13, files: 2},
	} {
		a := New()
		t.Cleanup(a.Close)
		done := make(chan func(), 4)
		a.post = func(fn func()) { done <- fn }
		ps := &hdcPaneSt{key: "k", sel: &hdcSel{Backend: herdr.NewChatBackend("local", srv.URL), Pane: herdr.ChatPane{ID: "p1", Agent: "pi", AgentStatus: "idle"}}}
		d := a.hdcSt().draft("k")
		d.text, d.atts = "fix the build", []*hdcAtt{file}
		a.hdcSend(ps, d, "/a.txt fix the build", func(string) { t.Error("sent") })
		d.text, d.atts, d.caret = tc.since, tc.atts, len([]rune(tc.since))
		for d.sending {
			select {
			case fn := <-done:
				fn()
			case <-time.After(10 * time.Second):
				t.Fatal("no answer")
			}
		}
		if d.text != tc.text || d.caret != tc.caret || len(d.atts) != tc.files || d.atts[0] != file || d.err == "" {
			t.Errorf("%s: text %q caret %d files %d err %q", tc.name, d.text, d.caret, len(d.atts), d.err)
		}
	}
}
