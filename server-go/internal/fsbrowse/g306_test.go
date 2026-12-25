package fsbrowse

import (
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/router"
	"github.com/yetone/alma/server-go/internal/routetest"
)

// G306: browse and mkdir on Windows, in a temp home (USERPROFILE), with a
// fake drive list.
func winHome(t *testing.T) (*router.Registry, string) {
	if runtime.GOOS != "windows" {
		t.Skip("path.win32 and libuv's Windows errors")
	}
	t.Setenv("ALMA_NODE_WIN_FS", "")
	home := t.TempDir()
	t.Setenv("USERPROFILE", home)
	if r, ok := winResolve(home); !ok || r != home {
		t.Skipf("temp home %q does not resolve to itself", home)
	}
	reg := router.New("")
	Register(reg)
	return reg, home
}

func wantDefer(t *testing.T, reg *router.Registry, method, target, body string) {
	t.Helper()
	if _, err := routetest.Do(t, reg, method, target, body); !errors.Is(err, httpx.ErrDefer) {
		t.Fatalf("%s %s: want defer, got %v", method, target, err)
	}
}

func TestG306WinBrowse(t *testing.T) {
	reg, home := winHome(t)
	for _, d := range []string{"b10", "b9", "B2", ".hidden", "a_dir", "a-dir"} {
		os.Mkdir(filepath.Join(home, d), 0o755)
	}
	os.WriteFile(filepath.Join(home, "file.txt"), []byte("x"), 0o644)
	want := "a_dir,a-dir,B2,b9,b10"
	if os.Symlink(filepath.Join(home, "b9"), filepath.Join(home, "link-to-dir")) == nil {
		want += ",link-to-dir"
		os.Symlink(filepath.Join(home, "gone"), filepath.Join(home, "broken"))
	}

	w, err := routetest.Do(t, reg, "GET", "/api/fs/browse", "")
	if err != nil || !strings.HasPrefix(w.Body.String(), `{"path":`) {
		t.Fatalf("listing %v %s", err, w.Body)
	}
	o := routetest.Obj(t, reg, "GET", "/api/fs/browse?path=~", "", 200)
	if o.Val("path") != home || o.Val("home") != home || o.Val("parent") != filepath.Dir(home) || o.Has("drives") {
		t.Fatalf("home listing %v", o)
	}
	if got := names(o.Val("entries")); got != want {
		t.Fatalf("entries %s, want %s", got, want)
	}
	sub := routetest.Obj(t, reg, "GET", "/api/fs/browse?path="+url.QueryEscape(` ~\b9/../b10 `), "", 200)
	if sub.Val("path") != home+`\b10` || sub.Val("parent") != home {
		t.Fatalf("relative path %v", sub)
	}
	for _, c := range []struct {
		path, code, msg string
		status          int
	}{
		{"missing", "ENOENT", "Folder not found: ", 404},
		{"file.txt", "ENOTDIR", "Not a folder: ", 400},
		{`file.txt\x`, "ENOENT", "Folder not found: ", 404}, // stat says ERROR_PATH_NOT_FOUND there
		{"a<b", "ENOENT", "Folder not found: ", 404},
	} {
		e := routetest.Obj(t, reg, "GET", "/api/fs/browse?path="+url.QueryEscape(c.path), "", c.status)
		if e.Val("error") != c.msg+home+`\`+c.path || e.Val("code") != c.code {
			t.Fatalf("%s: %v", c.path, e)
		}
	}

	prev := listDrives
	listDrives = func() []string { return []string{`C:\`, `D:\`} }
	t.Cleanup(func() { listDrives = prev })
	d := routetest.Obj(t, reg, "GET", "/api/fs/browse?path=%20This%20PC%20", "", 200)
	if strings.Join(d.Keys(), ",") != "path,parent,home,entries,truncated,drives" || d.Val("path") != thisPC || d.Val("parent") != nil || d.Val("drives") != true || names(d.Val("entries")) != "C:,D:" {
		t.Fatalf("drives %v", d)
	}
	WslRoots = func() []string { return []string{`\\wsl.localhost\Ubuntu\`} }
	t.Cleanup(func() { WslRoots = nil })
	d = routetest.Obj(t, reg, "GET", "/api/fs/browse?path=This%20PC", "", 200)
	if es, _ := d.Val("entries").([]any); names(d.Val("entries")) != "C:,D:,Ubuntu (WSL)" || es[2].(*jsonx.Object).Val("path") != `\\wsl.localhost\Ubuntu\` {
		t.Fatalf("drives with WSL %v", d)
	}
	for in, want := range map[string]any{`\\wsl.localhost\Ubuntu\`: thisPC, `\\wsl$\Ubuntu\`: thisPC, `\\wsl.localhost\Ubuntu\home`: `\\wsl.localhost\Ubuntu\`, `C:\`: thisPC, `c:\x`: `c:\`, `\\srv\share\`: nil, `\\srv\share\a`: `\\srv\share\`} {
		if got := parentOf(in); got != want {
			t.Errorf("parent(%q) = %v, want %v", in, got, want)
		}
	}

	for _, p := range []string{"Q:x", `\\?\C:\x`, `\\.\pipe\x`, strings.Repeat("a", longPath)} {
		wantDefer(t, reg, "GET", "/api/fs/browse?path="+url.QueryEscape(p), "")
	}
	os.Mkdir(filepath.Join(home, "café"), 0o755)
	wantDefer(t, reg, "GET", "/api/fs/browse", "")
	os.Remove(filepath.Join(home, "café"))
	t.Setenv("ALMA_NODE_WIN_FS", "1")
	wantDefer(t, reg, "GET", "/api/fs/browse", "")
}

func TestG306WinMkdir(t *testing.T) {
	reg, home := winHome(t)
	os.WriteFile(filepath.Join(home, "file.txt"), []byte("x"), 0o644)
	want := func(body string, status int, out string) {
		t.Helper()
		w, err := routetest.Do(t, reg, "POST", "/api/fs/mkdir", body)
		if err != nil {
			t.Fatalf("%s: %v", body, err)
		}
		if w.Code != status || strings.TrimSpace(w.Body.String()) != out {
			t.Fatalf("%s: %d %s, want %d %s", body, w.Code, w.Body, status, out)
		}
	}
	js := jsonx.MarshalString
	for _, n := range []string{`a\b`, "a:b", "a*b", "a?b", `a"b`, "a<b", "a|b"} {
		want(`{"name":`+js(n)+`}`, 400, `{"error":`+js("Not a valid folder name: "+n)+`,"code":"EINVAL"}`)
	}
	want(`{"name":" new one "}`, 201, `{"path":`+js(home+`\new one`)+`}`)
	if st, err := os.Stat(filepath.Join(home, "new one")); err != nil || !st.IsDir() {
		t.Fatalf("not made: %v", err)
	}
	want(`{"name":"NEW ONE","parent":"~"}`, 409, `{"error":"Already exists: NEW ONE","code":"EEXIST"}`)
	want(`{"name":"x","parent":" ~/new one/../new one "}`, 201, `{"path":`+js(home+`\new one\x`)+`}`)
	want(`{"name":"x","parent":"gone"}`, 404, `{"error":"Folder not found: `+jsIn(home+`\gone`)+`","code":"ENOENT"}`)
	want(`{"name":"x","parent":"file.txt"}`, 400, `{"error":"Not a folder: `+jsIn(home+`\file.txt`)+`","code":"ENOTDIR"}`)
	want(`{"name":"x","parent":"This PC"}`, 400, `{"error":"Choose a drive or a folder in it.","code":"EINVAL"}`)
	for _, body := range []string{`{"name":"x","parent":"Q:y"}`, `{"name":"` + strings.Repeat("a", 250) + `"}`} {
		wantDefer(t, reg, "POST", "/api/fs/mkdir", body)
	}
	t.Setenv("ALMA_NODE_WIN_FS", "1")
	wantDefer(t, reg, "POST", "/api/fs/mkdir", `{"name":"y"}`)
}

// jsIn is s as it sits inside a JSON string.
func jsIn(s string) string { b := jsonx.MarshalString(s); return b[1 : len(b)-1] }
