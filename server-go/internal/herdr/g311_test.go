package herdr

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

// G311: folderFromInput with path.win32 (every OS).
func TestG311WinFolder(t *testing.T) {
	home, cwd := `C:\Users\t`, `C:\srv`
	for _, c := range []struct {
		in, want string
		ok       bool
	}{
		{"", home, true},
		{" ~ ", home, true},
		{`~\proj\`, `C:\Users\t\proj`, true},
		{"~/a/../b", `C:\Users\t\b`, true},
		{"D:", `D:\`, true},
		{"d:/work/../x", `d:\x`, true},
		{`\Users`, `C:\Users`, true},
		{"/", `C:\`, true},
		{`\\srv\share\dir`, `\\srv\share\dir`, true},
		{"rel", "", false},
		{"~other", "", false},
		{"C:x", "", false},
		{"1:", "", false},
	} {
		got, ok := winFolder(c.in, home, cwd)
		if got != c.want || ok != c.ok {
			t.Errorf("%q: %q %v, want %q %v", c.in, got, ok, c.want, c.ok)
		}
	}
}

// windowsDrives: A:\ to Z:\ in order, a drive slower than drivesWait left
// out, the answer kept for a while (every OS, a fake probe).
func TestG311WinDrives(t *testing.T) {
	probe, wait := drivesProbe, drivesWait
	release := make(chan struct{})
	t.Cleanup(func() {
		close(release)
		drivesProbe, drivesWait = probe, wait
		drivesSeen.drives = nil
	})
	drivesSeen.drives = nil
	drivesWait = 100 * time.Millisecond
	probes := make(chan string, 64)
	drivesProbe = func(root string) bool {
		probes <- root
		switch root {
		case `C:\`, `D:\`, `Z:\`:
			return true
		case `N:\`: // a network drive that is away
			<-release
			return true
		}
		return false
	}
	if got := windowsDrives(); !reflect.DeepEqual(got, []string{`C:\`, `D:\`, `Z:\`}) {
		t.Fatalf("drives %q", got)
	}
	if len(probes) != 26 {
		t.Fatalf("probed %d", len(probes))
	}
	if got := windowsDrives(); len(got) != 3 || len(probes) != 26 {
		t.Fatalf("not kept: %q, %d probes", got, len(probes))
	}
}

// The routes on Windows, with a real temp profile and a fake drive probe.
func TestG311WinDirs(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows only")
	}
	probe, wsl := drivesProbe, wslDrives
	t.Cleanup(func() { drivesProbe, wslDrives = probe, wsl; drivesSeen.drives = nil })
	wslDrives = func() []string { return []string{`\\wsl.localhost\Ubuntu\`} }
	drivesSeen.drives = nil
	drivesProbe = func(root string) bool { return root == `C:\` || root == `E:\` }

	home := t.TempDir()
	t.Setenv("USERPROFILE", home)
	for _, d := range []string{"b", "A", "a10", "a9", ".hidden", "$Recycle.Bin", "System Volume Information", "config.msi", "AppData/Roaming", "proj/src"} {
		if err := os.MkdirAll(filepath.Join(home, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	os.WriteFile(filepath.Join(home, "file.txt"), []byte("x"), 0o644)
	links := os.Symlink(filepath.Join(home, "proj"), filepath.Join(home, "link")) == nil &&
		os.Symlink(filepath.Join(home, "AppData", "Roaming"), filepath.Join(home, "Application Data")) == nil
	if !links {
		t.Log("no symlinks here: the link cases are left out")
	}

	s := &Service{}
	call := func(method, target string, body []byte) (int, *jsonx.Object) {
		t.Helper()
		r := httptest.NewRequest(method, target, bytes.NewReader(body))
		if body != nil {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		h := s.listDirs
		if method == http.MethodPost {
			h = s.makeDir
		}
		if err := h(w, r, body, false); err != nil {
			t.Fatalf("%s %s: %v", method, target, err)
		}
		v, err := jsonx.Parse(w.Body.Bytes())
		o, isObj := v.(*jsonx.Object)
		if err != nil || !isObj {
			t.Fatalf("%s %s: %s", method, target, w.Body.String())
		}
		return w.Code, o
	}
	names := func(o *jsonx.Object, k string) []string {
		var out []string
		for _, v := range o.Val(k).([]any) {
			out = append(out, v.(string))
		}
		return out
	}

	code, o := call("GET", "/api/herdr/dirs", nil)
	wantDirs := []string{"A", "a9", "a10", "AppData", "b", "proj"}
	if links {
		wantDirs = []string{"A", "a9", "a10", "AppData", "b", "link", "proj"}
	}
	if code != 200 || o.Val("path") != home || o.Val("home") != home || o.Val("parent") != filepath.Dir(home) ||
		!reflect.DeepEqual(names(o, "dirs"), wantDirs) || !reflect.DeepEqual(names(o, "drives"), []string{`C:\`, `E:\`, `\\wsl.localhost\Ubuntu\`}) {
		t.Fatalf("home: %d %s", code, jsonx.MarshalString(o))
	}
	_, o = call("GET", "/api/herdr/dirs?hidden=true", nil)
	all := names(o, "dirs")
	for _, n := range []string{".hidden", "$Recycle.Bin", "System Volume Information", "config.msi"} {
		if !slices.Contains(all, n) {
			t.Errorf("hidden: %q missing from %q", n, all)
		}
	}
	if links && !slices.Contains(all, "Application Data") {
		t.Errorf("hidden: the legacy junction missing from %q", all)
	}
	if _, o = call("GET", "/api/herdr/dirs?path=~/proj/", nil); o.Val("path") != filepath.Join(home, "proj") || !reflect.DeepEqual(names(o, "dirs"), []string{"src"}) {
		t.Fatalf("~/proj: %s", jsonx.MarshalString(o))
	}
	vol := filepath.VolumeName(home)
	if _, o = call("GET", "/api/herdr/dirs?path="+vol, nil); o.Val("path") != vol+`\` || o.Val("parent") != nil {
		t.Fatalf("drive: %s", jsonx.MarshalString(o))
	}

	for _, c := range []struct {
		target string
		code   int
		msg    string
	}{
		{"/api/herdr/dirs?path=rel", 400, "absolute path required"},
		{"/api/herdr/dirs?path=~/missing", 404, "ENOENT: no such file or directory, scandir '" + filepath.Join(home, "missing") + "'"},
		{"/api/herdr/dirs?path=~/file.txt", 404, "ENOTDIR: not a directory, scandir '" + filepath.Join(home, "file.txt") + "'"},
	} {
		if code, o := call("GET", c.target, nil); code != c.code || o.Val("error") != c.msg {
			t.Errorf("%s: %d %s", c.target, code, jsonx.MarshalString(o))
		}
	}

	made := filepath.Join(home, "proj", "made")
	if code, o := call("POST", "/api/herdr/dirs", []byte(`{"path":"~\\proj","name":" made "}`)); code != 200 || o.Val("path") != made {
		t.Fatalf("make: %d %s", code, jsonx.MarshalString(o))
	}
	if st, err := os.Stat(made); err != nil || !st.IsDir() {
		t.Fatalf("not made: %v", err)
	}
	if code, o := call("POST", "/api/herdr/dirs", []byte(`{"path":"~\\proj","name":"made"}`)); code != 409 || o.Val("code") != "EEXIST" ||
		o.Val("error") != "EEXIST: file already exists, mkdir '"+made+"'" {
		t.Fatalf("again: %d %s", code, jsonx.MarshalString(o))
	}
	if code, _ := call("POST", "/api/herdr/dirs", []byte(`{"name":"a\\b"}`)); code != 400 {
		t.Fatalf("separator: %d", code)
	}
}
