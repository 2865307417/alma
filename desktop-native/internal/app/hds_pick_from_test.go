package app

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// Ray, Discord 12-25: with `\\wsl.localhost\` in New workspace's folder field
// the picker opened wherever Windows had been last, not in the distro.
func TestPickStart(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	there := []string{
		`\\wsl.localhost\Ubuntu\`, `\\wsl.localhost\Ubuntu\home`, `\\wsl.localhost\Ubuntu\home\ray`,
		`C:\`, `C:\Users`, `D:/code`, `D:/`, "/srv", "/srv/app", home,
	}
	for typed, want := range map[string]string{
		`\\wsl.localhost\Ubuntu\home\ray`:            `\\wsl.localhost\Ubuntu\home\ray`,
		`\\wsl.localhost\Ubuntu\home\ray\`:           `\\wsl.localhost\Ubuntu\home\ray`,
		`\\wsl.localhost\Ubuntu\home\ray\gone\there`: `\\wsl.localhost\Ubuntu\home\ray`,
		`//wsl.localhost/Ubuntu/home`:                `\\wsl.localhost\Ubuntu\home`,
		`\\wsl.localhost\Ubuntu`:                     `\\wsl.localhost\Ubuntu\`,
		`\\wsl.localhost\Debian\home`:                `\\wsl.localhost`, // no such distro
		`\\wsl.localhost\`:                           `\\wsl.localhost`,
		` \\wsl.localhost `:                          `\\wsl.localhost`,
		`\\`:                                         "",
		`C:\Users`:                                   `C:\Users`,
		`C:\Users\gone\x`:                            `C:\Users`,
		`C:\gone`:                                    `C:\`,
		`D:/code/new`:                                `D:/code`,
		`E:\gone`:                                    "",
		"/srv/app/new":                               "/srv/app",
		"/srv/app":                                   "/srv/app",
		"/gone":                                      "",
		"~":                                          home,
		"~/":                                         home + "/",
		"app":                                        "",
		"":                                           "",
	} {
		if got := pickStart(typed, func(p string) bool { return p == home+"/" || slices.Contains(there, p) }); got != want {
			t.Errorf("pickStart(%q) = %q, want %q", typed, got, want)
		}
	}
}

func TestHdsPickFrom(t *testing.T) {
	wsl := []string{"/home/ray/a", `\\wsl.localhost\Ubuntu\home\ray\app`, `C:\code\x`}
	for _, tt := range []struct {
		typed   string
		recent  []string
		windows bool
		want    string
	}{
		{`\\wsl.localhost\`, wsl, true, `\\wsl.localhost\`},
		{" ", wsl, true, `\\wsl.localhost\Ubuntu\home\ray`},
		{"", []string{`\\wsl.localhost\Ubuntu\`}, true, `\\wsl.localhost`},
		{"", []string{`C:\code\x\`}, true, `C:\code`},
		{"", []string{`C:\code`}, true, `C:\code`},
		{"", nil, true, ""},
		// macOS and Linux keep their own last place.
		{"", []string{"/srv/app"}, false, ""},
		{"~/app", nil, false, "~/app"},
	} {
		if got := hdsPickFrom(tt.typed, tt.recent, tt.windows); got != tt.want {
			t.Errorf("hdsPickFrom(%q, %q, %v) = %q, want %q", tt.typed, tt.recent, tt.windows, got, tt.want)
		}
	}
}

// Choose… opens the OS picker at the folder in the field.
func TestHdsChooseOpensAtTheTypedFolder(t *testing.T) {
	old := openFolderPicker
	t.Cleanup(func() { openFolderPicker = old })
	at := make(chan string, 1)
	picked := filepath.Join(t.TempDir(), "picked")
	openFolderPicker = func(from string) ([]string, error) {
		at <- from
		return []string{picked}, nil
	}
	a := New()
	t.Cleanup(a.Close)
	posted := make(chan func(), 1)
	a.post = func(fn func()) { posted <- fn }
	dir := t.TempDir()
	a.hds.newWsFolder = filepath.Join(dir, "not-there-yet")
	a.d1HdsPickFolder(nil)
	select {
	case got := <-at:
		if got != dir {
			t.Fatalf("the picker opened at %q, want %q", got, dir)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no picker")
	}
	select {
	case fn := <-posted:
		fn()
	case <-time.After(5 * time.Second):
		t.Fatal("nothing picked")
	}
	if a.hds.newWsFolder != picked {
		t.Fatalf("folder %q, want %q", a.hds.newWsFolder, picked)
	}
}
