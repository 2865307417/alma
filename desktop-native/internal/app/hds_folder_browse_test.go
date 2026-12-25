package app

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/herdr"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// TestHdsFolderBrowse: a remembered computer's folder is chosen as in a
// Mac's Open panel: click selects, double-click or cmd-down opens, cmd-up
// and the path bar go up, Enter chooses, New Folder makes one.
func TestHdsFolderBrowse(t *testing.T) {
	tree := map[string][]string{
		"/home/me":                 {"Documents", "projects", "zeta"},
		"/home/me/projects":        {"alma", "magpie"},
		"/home/me/projects/alma":   nil,
		"/home/me/projects/magpie": {"src"},
	}
	parent := func(p string) string {
		if i := strings.LastIndex(p, "/"); i > 0 {
			return p[:i]
		}
		return "/"
	}
	hdsListFoldersHook = func(dir string) (hdsFolderListing, error) {
		if dir == "" {
			dir = "/home/me"
		}
		return hdsFolderListing{Path: dir, Parent: parent(dir), Home: "/home/me", Dirs: tree[dir]}, nil
	}
	defer func() { hdsListFoldersHook = nil }()

	made := map[string]bool{}
	hdsMakeFolderHook = func(dir, name string) error {
		tree[dir] = append([]string{name}, tree[dir]...)
		made[dir+"/"+name] = true
		return nil
	}
	defer func() { hdsMakeFolderHook = nil }()

	var mu sync.Mutex
	var queued []func()
	a := &App{ctx: context.Background()}
	a.post = func(fn func()) { mu.Lock(); queued = append(queued, fn); mu.Unlock() }
	st := &herdr.Store{}
	chosen := ""
	choose := func() { chosen = a.hds.browse.chosen() }
	tt := ui.NewTester(func(c *ui.Context) { a.hdsBrowseBody(c, theme.Light(), st, choose) }, 480, 400)
	settle := func() {
		for i := 0; i < 50; i++ {
			tt.Frame()
			mu.Lock()
			q := queued
			queued = nil
			mu.Unlock()
			for _, fn := range q {
				fn()
			}
			if len(q) == 0 && !a.hds.browse.loading && !a.hds.browse.newBusy {
				tt.Frame()
				return
			}
		}
		t.Fatal("listing never came")
	}
	b := &a.hds.browse

	a.hdsOpenBrowse(st)
	settle()
	if b.path != "/home/me" || !tt.HasText("projects") {
		t.Fatalf("home not listed: %q %v", b.path, tt.Texts())
	}
	// One click selects, as in Finder; it doesn't open.
	if err := tt.Click("projects"); err != nil {
		t.Fatal(err)
	}
	settle()
	if b.path != "/home/me" || b.sel != "projects" {
		t.Fatalf("click: path %q sel %q", b.path, b.sel)
	}
	// Enter chooses the selected folder.
	tt.Key(0, ui.KeyEnter)
	tt.Frame()
	if chosen != "/home/me/projects" {
		t.Errorf("Enter chose %q", chosen)
	}
	// A double click opens it.
	_ = tt.Click("projects")
	_ = tt.Click("projects")
	settle()
	if b.path != "/home/me/projects" || !tt.HasText("magpie") || b.sel != "" {
		t.Fatalf("double click: %q sel %q %v", b.path, b.sel, tt.Texts())
	}
	// Search, down selects the match, cmd-down opens it.
	tt.Type("mag")
	tt.Frame()
	if tt.HasText("alma") {
		t.Errorf("search kept alma: %v", tt.Texts())
	}
	tt.Key(0, ui.KeyDown)
	tt.Frame()
	if b.sel != "magpie" {
		t.Fatalf("down selected %q", b.sel)
	}
	tt.Key(ui.Super, ui.KeyDown)
	settle()
	if b.path != "/home/me/projects/magpie" {
		t.Fatalf("cmd-down didn't open magpie: %q", b.path)
	}
	// cmd-up goes up with the folder left selected.
	tt.Key(ui.Super, ui.KeyUp)
	settle()
	if b.path != "/home/me/projects" || b.sel != "magpie" {
		t.Fatalf("cmd-up: %q sel %q", b.path, b.sel)
	}
	// The path bar's ~ goes home.
	if err := tt.Click("~"); err != nil {
		t.Fatal(err)
	}
	settle()
	if b.path != "/home/me" {
		t.Fatalf("~ crumb: %q", b.path)
	}
	// New Folder: a name row, Enter makes it and selects it.
	a.hdsStartNewFolder()
	tt.Frame()
	tt.Frame()
	if !b.naming || b.newName != "untitled folder" {
		t.Fatalf("new folder row: %v %q", b.naming, b.newName)
	}
	tt.Type("work")
	tt.Key(0, ui.KeyEnter)
	settle()
	if !made["/home/me/work"] || b.sel != "work" || b.naming {
		t.Fatalf("new folder: made %v sel %q naming %v", made, b.sel, b.naming)
	}

	// Typed folder: the browser starts there.
	a.hds.newWsFolder = "/home/me/projects/alma"
	a.hdsOpenBrowse(st)
	settle()
	if b.path != "/home/me/projects/alma" || !tt.HasText("No folders here") {
		t.Errorf("didn't start at the typed folder: %q %v", b.path, tt.Texts())
	}
}

// TestHdsFolderBrowseWindows: on a Windows computer, up from the top of a
// disk lists the drives ("This PC"), a drive opens at its top, and a path
// typed in the search field (C:\..., D:/...) opens there on Enter.
func TestHdsFolderBrowseWindows(t *testing.T) {
	tree := map[string][]string{
		`C:\Users\me`: {"Desktop", "Documents"},
		`C:\Users`:    {"me", "Public"},
		`C:\`:         {"Program Files", "Users", "Windows"},
		`D:\`:         {"games", "work"},
		`D:\work`:     {"alma"},
	}
	var asked []string
	hdsListFoldersHook = func(dir string) (hdsFolderListing, error) {
		asked = append(asked, dir)
		// As alma-server answers: "" is home, either slash, the top of a
		// disk has no parent.
		d := strings.ReplaceAll(dir, "/", `\`)
		if d == "" {
			d = `C:\Users\me`
		}
		if len(d) == 2 && d[1] == ':' {
			d += `\`
		}
		if len(d) > 3 {
			d = strings.TrimRight(d, `\`)
		}
		d = strings.ToUpper(d[:1]) + d[1:]
		parent := ""
		if i := strings.LastIndex(d, `\`); len(d) > 3 && i >= 0 {
			parent = d[:i]
			if len(parent) == 2 {
				parent += `\`
			}
		}
		return hdsFolderListing{Path: d, Parent: parent, Home: `C:\Users\me`, Dirs: tree[d], Drives: []string{`C:\`, `D:\`}}, nil
	}
	defer func() { hdsListFoldersHook = nil }()

	var mu sync.Mutex
	var queued []func()
	a := &App{ctx: context.Background()}
	a.post = func(fn func()) { mu.Lock(); queued = append(queued, fn); mu.Unlock() }
	st := &herdr.Store{}
	chosen := ""
	choose := func() { chosen = a.hds.browse.chosen() }
	tt := ui.NewTester(func(c *ui.Context) { a.hdsBrowseBody(c, theme.Light(), st, choose) }, 480, 400)
	settle := func() {
		for i := 0; i < 50; i++ {
			tt.Frame()
			mu.Lock()
			q := queued
			queued = nil
			mu.Unlock()
			for _, fn := range q {
				fn()
			}
			if len(q) == 0 && !a.hds.browse.loading {
				tt.Frame()
				return
			}
		}
		t.Fatal("listing never came")
	}
	b := &a.hds.browse

	a.hdsOpenBrowse(st)
	settle()
	if b.path != `C:\Users\me` || !tt.HasText("This PC") || !tt.HasText("Documents") {
		t.Fatalf("home: %q %v", b.path, tt.Texts())
	}
	// Up, up, up: C:\Users, C:\, then the drives with C: selected.
	for _, want := range []string{`C:\Users`, `C:\`} {
		tt.Key(ui.Super, ui.KeyUp)
		settle()
		if b.path != want {
			t.Fatalf("cmd-up: %q, want %q", b.path, want)
		}
	}
	tt.Key(ui.Super, ui.KeyUp)
	settle()
	if !b.atDrives || b.sel != "C:" || !tt.HasText("D:") {
		t.Fatalf("up from C:\\: drives %v sel %q %v", b.atDrives, b.sel, tt.Texts())
	}
	// Nothing is above the drives, and a drive isn't a folder to choose.
	tt.Key(ui.Super, ui.KeyUp)
	settle()
	if !b.atDrives || chosen != "" {
		t.Fatalf("above the drives: %v chose %q", b.atDrives, chosen)
	}
	// Down selects D:, Enter opens it at its top.
	tt.Key(0, ui.KeyDown)
	tt.Frame()
	tt.Key(0, ui.KeyEnter)
	settle()
	if b.path != `D:\` || b.atDrives || !tt.HasText("work") || chosen != "" {
		t.Fatalf("Enter on D:: %q drives %v chose %q %v", b.path, b.atDrives, chosen, tt.Texts())
	}
	// The path bar's This PC goes back to the drives.
	if err := tt.Click("This PC"); err != nil {
		t.Fatal(err)
	}
	settle()
	if !b.atDrives {
		t.Fatalf("This PC crumb: %q", b.path)
	}
	// A path typed in the search field opens on Enter, with either slash,
	// and doesn't filter the list while it's typed.
	for _, typed := range []string{"D:/work", `C:\Users`, "d:"} {
		b.filter = ""
		tt.Type(typed)
		tt.Frame()
		if len(b.dirs) > 0 && !tt.HasText(b.dirs[0]) {
			t.Errorf("typing %q filtered the list: %v", typed, tt.Texts())
		}
		tt.Key(0, ui.KeyEnter)
		settle()
		if asked[len(asked)-1] != typed {
			t.Errorf("typed %q asked for %q", typed, asked[len(asked)-1])
		}
	}
	if b.path != `D:\` || chosen != "" {
		t.Fatalf("typed d:: %q chose %q", b.path, chosen)
	}
	// Enter with nothing typed chooses what's shown.
	tt.Key(0, ui.KeyEnter)
	tt.Frame()
	if chosen != `D:\` {
		t.Errorf("Enter chose %q", chosen)
	}
}

// A Windows computer's WSL distros stand after its drives and open like one
// (Discord: Ray).
func TestHdsFolderBrowseWSL(t *testing.T) {
	const top = `\\wsl.localhost\Ubuntu\`
	hdsListFoldersHook = func(dir string) (hdsFolderListing, error) {
		l := hdsFolderListing{Path: dir, Home: `C:\Users\me`, Drives: []string{`C:\`, top}}
		switch dir {
		case "":
			l.Path, l.Parent = `C:\Users\me`, `C:\Users`
		case top:
			l.Dirs = []string{"etc", "home"}
		case top + "home":
			l.Parent, l.Dirs = top, []string{"me"}
		default:
			t.Errorf("asked for %q", dir)
		}
		return l, nil
	}
	defer func() { hdsListFoldersHook = nil }()
	var mu sync.Mutex
	var queued []func()
	a := &App{ctx: context.Background()}
	a.post = func(fn func()) { mu.Lock(); queued = append(queued, fn); mu.Unlock() }
	st := &herdr.Store{}
	tt := ui.NewTester(func(c *ui.Context) { a.hdsBrowseBody(c, theme.Light(), st, func() {}) }, 480, 400)
	b := &a.hds.browse
	settle := func() {
		t.Helper()
		for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
			tt.Frame()
			mu.Lock()
			q := queued
			queued = nil
			mu.Unlock()
			for _, fn := range q {
				fn()
			}
			if !b.loading {
				tt.Frame()
				return
			}
		}
		t.Fatal("listing never came")
	}
	a.hdsOpenBrowse(st)
	settle()
	if err := tt.Click("This PC"); err != nil {
		t.Fatal(err)
	}
	settle()
	if !tt.HasText("Ubuntu (WSL)") || !tt.HasText("C:") {
		t.Fatalf("This PC: %v", tt.Texts())
	}
	a.hdsOpenDir(st, b.dirs[1])
	settle()
	if b.path != top || !tt.HasText("Ubuntu (WSL)") || !tt.HasText("home") {
		t.Fatalf("the distro's top: %q %v", b.path, tt.Texts())
	}
	a.hdsOpenDir(st, "home")
	settle()
	if b.path != top+"home" || b.chosen() != top+"home" {
		t.Fatalf("a folder in it: %q", b.path)
	}
	a.hdsBrowseUp(st)
	settle()
	a.hdsBrowseUp(st)
	settle()
	if !b.atDrives || b.sel != `\\wsl.localhost\Ubuntu` {
		t.Fatalf("above the distro: drives %v sel %q", b.atDrives, b.sel)
	}
}

func TestHdsTypedPath(t *testing.T) {
	for in, want := range map[string]string{
		"C:\\": `C:\`, "D:/foo": "D:/foo", " d: ": "d:", "~": "~", "~/src": "~/src", "/etc": "/etc",
		`\\nas\share`: `\\nas\share`, "projects": "", "c": "", "C:foo": "", "1:/": "",
	} {
		if got := hdsTypedPath(in); got != want {
			t.Errorf("hdsTypedPath(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestHdsJoin(t *testing.T) {
	for _, c := range [][3]string{{"/", "a", "/a"}, {"/home/me", "x", "/home/me/x"}, {`C:\Users\me`, "x", `C:\Users\me\x`}, {`C:\`, "x", `C:\x`}} {
		if got := hdsJoin(c[0], c[1]); got != c[2] {
			t.Errorf("hdsJoin(%q,%q)=%q want %q", c[0], c[1], got, c[2])
		}
	}
}

func TestHdsCrumbs(t *testing.T) {
	got := func(cs []hdsCrumb) string {
		var out []string
		for _, c := range cs {
			out = append(out, c.label+"="+c.path)
		}
		return strings.Join(out, " ")
	}
	for _, c := range [][3]string{
		{"/home/me/a/b", "/home/me", "~=/home/me a=/home/me/a b=/home/me/a/b"},
		{"/home/me", "/home/me", "~=/home/me"},
		{"/etc/x", "/home/me", "/=/ etc=/etc x=/etc/x"},
		{"/", "/home/me", "/=/"},
		{`C:\Users\me\src`, `C:\Users\me`, `~=C:\Users\me src=C:\Users\me\src`},
		{`D:\w`, `C:\Users\me`, `D:=D:\ w=D:\w`},
		{`\\wsl.localhost\Ubuntu\`, `C:\Users\me`, `Ubuntu (WSL)=\\wsl.localhost\Ubuntu\`},
		{`\\wsl.localhost\Ubuntu\home\me`, `C:\Users\me`, `Ubuntu (WSL)=\\wsl.localhost\Ubuntu\ home=\\wsl.localhost\Ubuntu\home me=\\wsl.localhost\Ubuntu\home\me`},
		{`\\nas\work\a`, `C:\Users\me`, `\\nas\work=\\nas\work\ a=\\nas\work\a`},
	} {
		if g := got(hdsCrumbs(c[0], c[1])); g != c[2] {
			t.Errorf("hdsCrumbs(%q) = %s, want %s", c[0], g, c[2])
		}
	}
}
