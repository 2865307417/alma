// Package fsbrowse is the Go port of GET /api/fs/browse (browseLocalFolders
// in electron/server.ts, electron/localDirectoryBrowse.ts): the folders in
// one directory on this computer, for clients without a folder dialog.
//
// Go answers when it reproduces Node exactly and defers otherwise: names
// outside printable ASCII (Node sorts with ICU's localeCompare, whose
// tables Go's collator only matches on plain ASCII), homes that are not
// clean absolute paths, and stat or readdir errors other than ENOENT,
// EACCES, EPERM and ENOTDIR. Windows (G306, paths.go) follows path.win32
// and lists the drives as This PC; kill switch ALMA_NODE_WIN_FS=1.
package fsbrowse

import (
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/router"
)

// Group is the route group's kill-switch name.
const Group = "fs"

const limit = 2000

// Register adds the routes.
func Register(r *router.Registry) { RegisterIdle(r, nil) }

// RegisterIdle is Register with nodeIdle: while it says Node is idle, a
// folder with a name outside printable ASCII (or a digit run numericKey
// cannot hold) is sorted by SortNamesLoose here rather than starting Node
// for ICU's exact order (G441).
func RegisterIdle(r *router.Registry, nodeIdle func() bool) {
	r.Handle(http.MethodGet, "/api/fs/browse", Group, false, func(w http.ResponseWriter, r *http.Request, b []byte, x bool) error {
		return browse(w, r, b, x, nodeIdle != nil && nodeIdle())
	})
	r.Handle(http.MethodPost, "/api/fs/mkdir", Group, true, mkdir) // mkdir.go
}

// collator compares at ICU's base strength. Numeric ordering is done by
// numericKey, not collate.Numeric, which sorts leading zeros unlike ICU
// ("0da21" after "1.1-2").
var collator = collate.New(language.Und, collate.Loose)

// maxDigits is ICU's longest digit run collated as one number; a longer
// run is split there, which numericKey does not reproduce.
const maxDigits = 254

// numericKey rewrites each digit run of an ASCII name so that a plain
// collation orders it like ICU's numeric collation: leading zeros dropped
// (ICU gives "0" and "00" the same primary weight), then the digit count
// as a self-delimiting digit prefix, then the digits. Equal numbers give
// equal keys, a shorter number sorts first, and a run still collates as
// digits against the characters around it. ok is false for a run longer
// than maxDigits.
func numericKey(s string) (string, bool) {
	var b strings.Builder
	for i := 0; i < len(s); {
		if s[i] < '0' || s[i] > '9' {
			b.WriteByte(s[i])
			i++
			continue
		}
		j := i
		for j < len(s) && s[j] >= '0' && s[j] <= '9' {
			j++
		}
		if j-i > maxDigits {
			return "", false
		}
		n := strings.TrimLeft(s[i:j], "0")
		if n == "" {
			n = "0"
		}
		writeLen(&b, len(n))
		b.WriteString(n)
		i = j
	}
	return b.String(), true
}

// writeLen writes n (1..maxDigits) so that a larger n sorts after a
// smaller one digit by digit: 1-8 as one digit, else '9' and the rest.
func writeLen(b *strings.Builder, n int) {
	for n >= 9 {
		b.WriteByte('9')
		n -= 8
	}
	b.WriteByte(byte('0' + n))
}

// sortNames is a stable sort by localeCompare(b, undefined, {numeric:
// true, sensitivity: 'base'}) for printable-ASCII names; ok is false when
// a name is beyond what numericKey reproduces.
func sortNames(names []string) bool {
	keys := make(map[string]string, len(names))
	for _, n := range names {
		k, ok := numericKey(n)
		if !ok {
			return false
		}
		keys[n] = k
	}
	sort.SliceStable(names, func(i, j int) bool {
		return collator.CompareString(keys[names[i]], keys[names[j]]) < 0
	})
	return true
}

func query(r *http.Request) (url.Values, bool) {
	raw := r.URL.RawQuery
	if strings.Count(raw, "&") >= 999 || strings.Contains(raw, ";") {
		return nil, false
	}
	v, err := url.ParseQuery(raw)
	if err != nil {
		return nil, false
	}
	for k, vs := range v {
		// qs folds path[x] / showHidden[x] into objects next to a plain key.
		if !utf8.ValidString(k) || strings.HasPrefix(k, "path[") || strings.HasPrefix(k, "showHidden[") {
			return nil, false
		}
		for _, s := range vs {
			if !utf8.ValidString(s) {
				return nil, false
			}
		}
	}
	return v, true
}

// single is req.query[k] when it is one string.
func single(v url.Values, k string) (string, bool) {
	if vs := v[k]; len(vs) == 1 {
		return vs[0], true
	}
	return "", false
}

func plainASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

func browse(w http.ResponseWriter, r *http.Request, _ []byte, _ bool, loose bool) error {
	if winOff() {
		return httpx.ErrDefer
	}
	q, ok := query(r)
	if !ok {
		return httpx.ErrDefer
	}
	target, _ := single(q, "path")
	sh, _ := single(q, "showHidden")
	showHidden := sh == "true" || sh == "1"

	home, ok := homeDir()
	if !ok {
		return httpx.ErrDefer
	}
	raw := strings.TrimFunc(target, jsonx.IsJSSpace)
	if strings.ContainsRune(raw, 0) {
		return httpx.ErrDefer
	}
	if isWin && raw == thisPC {
		return browseDrives(w, r, home)
	}
	dir, ok := resolveTarget(home, raw)
	if !ok {
		return httpx.ErrDefer
	}

	ents, err := readDirs(dir)
	if err != nil {
		return browseError(w, r, err, dir)
	}
	names := make([]string, 0, len(ents))
	for _, e := range ents {
		name := e.Name()
		if !showHidden && strings.HasPrefix(name, ".") {
			continue
		}
		isDir, isLink, ok := entryKind(e)
		if !ok {
			return httpx.ErrDefer
		}
		switch {
		case isDir:
		case isLink:
			p, ok := joinName(dir, name)
			if !ok {
				return httpx.ErrDefer
			}
			st, err := os.Stat(p)
			if err != nil || !st.IsDir() {
				continue
			}
		default:
			continue
		}
		if !plainASCII(name) && !loose {
			return httpx.DeferBecause("folder name outside ascii")
		}
		names = append(names, name)
	}
	// os.ReadDir's byte order is libuv scandir's (strcmp), so the stable
	// sort leaves ties where Node's leaves them.
	if loose {
		SortNamesLoose(names)
	} else if !sortNames(names) {
		return httpx.DeferBecause("long digit run")
	}

	out := jsonx.NewObject()
	out.Set("path", dir)
	out.Set("parent", parentOf(dir))
	out.Set("home", home)
	entries := make([]any, 0, min(len(names), limit))
	for _, n := range names[:min(len(names), limit)] {
		e := jsonx.NewObject()
		e.Set("name", n)
		p, _ := joinName(dir, n) // output only: no file call takes it
		e.Set("path", p)
		entries = append(entries, e)
	}
	out.Set("entries", entries)
	out.Set("truncated", len(names) > limit)
	httpx.JSON(w, r, 200, out)
	return nil
}

// resolve is posix path.resolve(home, p).
func resolve(home, p string) string {
	if filepath.IsAbs(p) {
		return filepath.Clean(p)
	}
	return filepath.Join(home, p)
}

// WslRoots is the tops of the WSL distros This PC lists after the drives
// (workspaces.WslRoots, which imports this package).
var WslRoots func() []string

// browseDrives is the This PC listing: the drive roots and the WSL distros,
// never a folder to pick.
func browseDrives(w http.ResponseWriter, r *http.Request, home string) error {
	entries := []any{}
	for _, root := range listDrives() {
		e := jsonx.NewObject()
		e.Set("name", strings.TrimSuffix(root, `\`))
		e.Set("path", root)
		entries = append(entries, e)
	}
	if WslRoots != nil {
		for _, root := range WslRoots() {
			e := jsonx.NewObject()
			e.Set("name", wslName(root))
			e.Set("path", root)
			entries = append(entries, e)
		}
	}
	out := jsonx.NewObject()
	out.Set("path", thisPC)
	out.Set("parent", nil)
	out.Set("home", home)
	out.Set("entries", entries)
	out.Set("truncated", false)
	out.Set("drives", true)
	httpx.JSON(w, r, 200, out)
	return nil
}

func browseError(w http.ResponseWriter, r *http.Request, err error, dir string) error {
	code, ok := errCode(err, false)
	if !ok {
		return httpx.ErrDefer
	}
	var status int
	var msg string
	switch code {
	case "ENOENT":
		status, msg = 404, "Folder not found: "+dir
	case "EACCES", "EPERM":
		status, msg = 403, "No permission to read: "+dir
	case "ENOTDIR":
		status, msg = 400, "Not a folder: "+dir
	default:
		return httpx.ErrDefer
	}
	out := jsonx.NewObject()
	out.Set("error", msg)
	out.Set("code", code)
	httpx.JSON(w, r, status, out)
	return nil
}

// SortNamesLoose is SortNames for a listing with no Node to fall back
// on: a name outside printable ASCII is ordered by Go's root collator too
// (near ICU's, not always equal), and a digit run too long for numericKey
// compares as text.
func SortNamesLoose(names []string) {
	keys := make(map[string]string, len(names))
	for _, n := range names {
		k, ok := numericKey(n)
		if !ok {
			k = n
		}
		keys[n] = k
	}
	sort.SliceStable(names, func(i, j int) bool {
		return collator.CompareString(keys[names[i]], keys[names[j]]) < 0
	})
}

// ErrNotDir is the error a folder listing gives for a path that is a
// file; ErrCode names it ENOTDIR.
var ErrNotDir = errNotDir

// ErrCode is errCode for other packages: the libuv code Node's fs error
// carries for err (forMkdir: the mkdir call's own error).
func ErrCode(err error, forMkdir bool) (string, bool) { return errCode(err, forMkdir) }

// EntryKind is entryKind for other packages: the dirent type Node's
// readdir gives (on Windows any reparse point is a link).
func EntryKind(e fs.DirEntry) (dir, link, ok bool) { return entryKind(e) }

// SortNames is sortNames for other packages' folder listings: ok is false,
// and names untouched, when one is outside printable ASCII or beyond what
// numericKey reproduces.
func SortNames(names []string) bool {
	for _, n := range names {
		if !plainASCII(n) {
			return false
		}
	}
	return sortNames(names)
}
