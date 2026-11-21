package app

import (
	"testing"

	"github.com/yetone/alma/desktop-native/internal/herdr"
)

func TestHdcChanges(t *testing.T) {
	var h hdcChanges
	h.add(&herdr.ToolCall{Name: "Edit", Input: map[string]any{"file_path": "/r/a.go", "old_string": "a\nb", "new_string": "a\nc\nd"}})
	h.add(&herdr.ToolCall{Name: "Write", Input: map[string]any{"file_path": "/r/b.go", "content": "1\n2\n3\n"}})
	h.add(&herdr.ToolCall{Name: "Edit", IsError: true, Input: map[string]any{"file_path": "/r/c.go", "old_string": "a", "new_string": "b"}})
	h.add(&herdr.ToolCall{Name: "Bash", Input: map[string]any{"command": "ls"}})
	h.add(&herdr.ToolCall{Name: "apply_patch", Input: map[string]any{"input": "*** Begin Patch\n*** Update File: x/y.ts\n@@\n-old\n+new\n+more\n*** Add File: z.md\n+hi\n*** End Patch"}})
	h.add(&herdr.ToolCall{Name: "Edit", Input: map[string]any{"file_path": "/r/a.go", "old_string": "d", "new_string": ""}})
	want := []hdcChangedFile{{path: "/r/a.go", add: 2, del: 2, line: 2}, {path: "/r/b.go", add: 3}, {path: "x/y.ts", add: 2, del: 1}, {path: "z.md", add: 1}}
	if len(h.files) != len(want) {
		t.Fatalf("files %+v", h.files)
	}
	for i, w := range want {
		g := h.files[i]
		if g.path != w.path || g.add != w.add || g.del != w.del || g.line != w.line {
			t.Errorf("file %d = %+v, want %+v", i, g, w)
		}
	}
	// Each change keeps its text, for the diff the card shows.
	changes := map[string][]hdcChange{
		"/r/a.go": {{"a\nb", "a\nc\nd"}, {"d", ""}},
		"/r/b.go": {{"", "1\n2\n3\n"}},
		"x/y.ts":  {{"old", "new\nmore"}},
		"z.md":    {{"", "hi"}},
	}
	for _, f := range h.files {
		w := changes[f.path]
		if len(f.changes) != len(w) {
			t.Errorf("%s changes %q, want %q", f.path, f.changes, w)
			continue
		}
		for i := range w {
			if f.changes[i] != w[i] {
				t.Errorf("%s change %d = %q, want %q", f.path, i, f.changes[i], w[i])
			}
		}
	}
	// A patch's hunks split at @@, context lines on both sides.
	var hp hdcChanges
	hp.add(&herdr.ToolCall{Name: "apply_patch", Input: map[string]any{"input": "*** Begin Patch\n*** Update File: a.go\n@@ func a\n keep\n-x\n+y\n@@ func b\n-p\n+q\n*** End Patch"}})
	if got := hp.files[0].changes; len(got) != 2 || got[0] != (hdcChange{"keep\nx", "keep\ny"}) || got[1] != (hdcChange{"p", "q"}) {
		t.Errorf("patch hunks %q", got)
	}
	if got := hdcRelPath("/r/x/a.go", "/r"); got != "x/a.go" {
		t.Errorf("rel %q", got)
	}
	if got := hdcRelPath("/q/a.go", "/r"); got != "/q/a.go" {
		t.Errorf("rel outside %q", got)
	}
}

func TestHdcTurnTarget(t *testing.T) {
	// The view's top at 100 on screen, scrolled to 500; turns at 50, 300, 700 on screen.
	ys := []float32{50, 300, 700}
	if to, end, ok := hdcTurnTarget(ys, 100, 500, 10, -1); !ok || end || to != 440 {
		t.Errorf("up = %v %v %v; want 440", to, end, ok)
	}
	if to, end, ok := hdcTurnTarget(ys, 100, 500, 10, 1); !ok || end || to != 690 {
		t.Errorf("down = %v %v %v; want 690", to, end, ok)
	}
	if _, end, ok := hdcTurnTarget(ys[:1], 100, 500, 10, 1); !ok || !end {
		t.Errorf("down past the last should go to the end")
	}
	if to, _, ok := hdcTurnTarget(nil, 100, 500, 10, -1); !ok || to != 0 {
		t.Errorf("up with no turn above should go to the top")
	}
	if _, _, ok := hdcTurnTarget(nil, 100, 0, 10, -1); ok {
		t.Errorf("up at the top should do nothing")
	}
}
