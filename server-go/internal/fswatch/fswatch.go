// Package fswatch is the Go port of electron/fileWatcher.ts's
// WorkspaceFileWatcher: one recursive watcher per workspace, shared by
// every /ws/workspace/:id connection to it, that turns the platform's
// events into add / addDir / change / unlink for paths relative to the
// workspace root.
//
// Node's rules, kept here:
//   - a path with a segment that starts with "." or is one of the build
//     folders (ShouldIgnore) sends nothing;
//   - each event marks the workspace's file tree dirty (OnDirty);
//   - events are debounced per path for 100ms, the last event type wins,
//     and the path is then stat'ed: gone → unlink, a "rename" of something
//     there → addDir / add, anything else → change;
//   - at 500 paths waiting, the workspace is flooding: the waiting paths
//     are dropped and one {type: 'change', path: ""} goes out after 1s
//     without events, or 5s after the flood began at the latest;
//   - the watcher closes when the last callback is removed; a watcher that
//     failed to start (or hit EMFILE) is not retried until then.
//
// The platform watchers (watch_*.go) report Node's fs.watch event types:
// "rename" for a name that appeared, went or moved, "change" otherwise.
// Linux follows Node's LinuxTreeWatcher (one inotify watch per folder, up
// to 8192, ignored folders unwatched); Windows is ReadDirectoryChangesW
// over the subtree, as libuv does; macOS has no FSEvents without cgo, so
// it watches with kqueue (watch_darwin.go says what that changes).
package fswatch

import (
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/snapshots"
)

// Node's constants.
const (
	Debounce          = 100 * time.Millisecond
	FloodPendingCap   = 500
	FloodQuiet        = 1000 * time.Millisecond
	FloodMaxWait      = 5000 * time.Millisecond
	LinuxWatchDirCap  = 8192
	EventRename       = "rename"
	EventChange       = "change"
	eventQueueSize    = 4096
	isoMillis         = "2006-01-02T15:04:05.000Z"
	floodWarnTemplate = "[FileWatcher] %s: change flood, one coarse refresh once it settles"
)

var ignoredDirNames = map[string]bool{
	"node_modules": true, "dist": true, "build": true, "coverage": true, "vendor": true,
	"__pycache__": true, "venv": true, "target": true, "out": true,
}

// IsUNCPath reports whether p is a Windows UNC / network share path
// (including WSL2 9p paths like \\wsl.localhost\<distro>\... and
// \\wsl$\<distro>\..., extended \\?\UNC\... paths, and \\server\share\...).
// Forward-slash WSL UNC spellings (//wsl.localhost/..., //wsl$/...) are
// matched too. Device paths (\\.\...) and extended drive paths (\\?\C:\...)
// return false.
func IsUNCPath(p string) bool {
	if len(p) < 3 {
		return false
	}
	lower := strings.ToLower(p)
	if strings.HasPrefix(lower, `\\?\unc\`) || strings.HasPrefix(lower, `//?/unc/`) {
		return true
	}
	if strings.HasPrefix(lower, `\\wsl.localhost\`) || strings.HasPrefix(lower, `//wsl.localhost/`) ||
		strings.HasPrefix(lower, `\\wsl$\`) || strings.HasPrefix(lower, `//wsl$/`) {
		return true
	}
	// General Windows UNC: \\host\share (excluding \\?\ and \\.\).
	if strings.HasPrefix(p, `\\`) && p[2] != '?' && p[2] != '.' && p[2] != '\\' {
		rest := p[2:]
		if sep := strings.IndexAny(rest, `\/`); sep > 0 {
			return true
		}
	}
	return false
}

// isUnsupportedWatchErr reports whether err is a permanent watcher failure
// (e.g. EMFILE, or ReadDirectoryChangesW returning ERROR_INVALID_FUNCTION /
// "Incorrect function." on a 9p/UNC or network filesystem) where the watcher
// must be closed and disabled instead of left broken or noisy.
func isUnsupportedWatchErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.EMFILE) || errors.Is(err, syscall.ENOSYS) ||
		errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.EOPNOTSUPP) ||
		isPlatformUnsupportedWatchErr(err) {
		return true
	}
	var se *os.SyscallError
	if errors.As(err, &se) && se.Syscall == "ReadDirectoryChangesW" {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "incorrect function") || strings.Contains(msg, "not supported")
}

// ShouldIgnore is fileWatcher.ts's shouldIgnore: any segment (split on /
// or \) that starts with "." or is a build folder's name.
func ShouldIgnore(rel string) bool {
	for _, seg := range strings.FieldsFunc(rel, func(r rune) bool { return r == '/' || r == '\\' }) {
		if strings.HasPrefix(seg, ".") || ignoredDirNames[seg] {
			return true
		}
	}
	return false
}

// loadIgnore reads the workspace's snapshot config
// (.alma-snapshots/config.json ignorePatterns) as the globs the watcher
// leaves out too. The snapshot scan skips exactly these, so a workspace that
// excludes a generated folder there (say "projects/**") no longer gets
// change events for the files under it either. A missing or unreadable
// config is no excludes.
func loadIgnore(root string) []*regexp.Regexp {
	b, err := os.ReadFile(filepath.Join(root, ".alma-snapshots", "config.json"))
	if err != nil {
		return nil
	}
	v, err := jsonx.Parse(b)
	if err != nil {
		return nil
	}
	o, ok := jsonx.AsObject(v)
	if !ok {
		return nil
	}
	return snapshots.CompileIgnoreGlobs(o.Val("ignorePatterns"))
}

// ignoredBy is ShouldIgnore plus a workspace's own ignorePatterns globs.
func ignoredBy(rel string, globs []*regexp.Regexp) bool {
	if ShouldIgnore(rel) {
		return true
	}
	for _, re := range globs {
		if re.MatchString(rel) {
			return true
		}
	}
	return false
}

// ignores is ShouldIgnore plus the workspace's own ignorePatterns.
func (w *watch) ignores(rel string) bool { return ignoredBy(rel, w.ignore) }

// Event is a FileChangeEvent.
type Event struct {
	Type      string // add, change, unlink, addDir
	Path      string // relative to the workspace root, with /
	Timestamp string // toISOString()
}

// Listener gets fs.watch's (eventType, filename); filename is relative to
// the watched root.
type Listener func(eventType, name string)

// WatchFunc starts a recursive watcher on root. onErr is the watcher's
// 'error' event.
type WatchFunc func(root string, l Listener, onErr func(error)) (io.Closer, error)

// Sub is one callback's registration.
type Sub struct {
	fn func(Event)
}

// Manager is WorkspaceFileWatcher.
type Manager struct {
	// Watch starts a platform watcher (WatchTree when nil).
	Watch WatchFunc
	// OnDirty is markFileTreeDirty.
	OnDirty func(workspacePath string)
	// Now and the durations are Node's unless a test sets them.
	Now                      func() time.Time
	Debounce, Quiet, MaxWait time.Duration
	PendingCap               int

	mu        sync.Mutex
	workspace map[string]*watch
}

// Default is the process's watcher (workspaceFileWatcher).
var Default = &Manager{}

type watch struct {
	m      *Manager
	id     string
	root   string
	subs   []*Sub // a JS Set: insertion order
	closer io.Closer
	failed bool
	events chan rawEvent
	stop   chan struct{}
	done   chan struct{}
	// ignore are the workspace's own excludes: the snapshot config's
	// ignorePatterns (.alma-snapshots/config.json), read when the watcher
	// starts. Glob patterns, matched on the "/"-separated path relative to
	// root, the way snapshots.shouldIgnore matches them.
	ignore []*regexp.Regexp
}

type rawEvent struct {
	eventType, name string
	err             error
}

func (m *Manager) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

func (m *Manager) durations() (debounce, quiet, maxWait time.Duration, pendingCap int) {
	debounce, quiet, maxWait, pendingCap = Debounce, FloodQuiet, FloodMaxWait, FloodPendingCap
	if m.Debounce > 0 {
		debounce = m.Debounce
	}
	if m.Quiet > 0 {
		quiet = m.Quiet
	}
	if m.MaxWait > 0 {
		maxWait = m.MaxWait
	}
	if m.PendingCap > 0 {
		pendingCap = m.PendingCap
	}
	return
}

// Start is startWatching: fn joins the workspace's callbacks, and the
// first one starts the watcher.
func (m *Manager) Start(workspaceID, workspacePath string, fn func(Event)) *Sub {
	sub := &Sub{fn: fn}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.workspace == nil {
		m.workspace = map[string]*watch{}
	}
	w := m.workspace[workspaceID]
	if w == nil {
		w = &watch{m: m, id: workspaceID, root: workspacePath}
		m.workspace[workspaceID] = w
	}
	w.subs = append(w.subs, sub)
	if w.closer != nil {
		return sub
	}
	if w.failed {
		log.Printf("[FileWatcher] Skipping watcher for %s due to previous failure", workspaceID)
		return sub
	}
	// Windows ReadDirectoryChangesW does not support WSL2 9p / UNC paths
	// (fails with ERROR_INVALID_FUNCTION: "Incorrect function."). Skip
	// starting a recursive OS watcher cleanly with one informative log.
	if IsUNCPath(workspacePath) {
		w.root = workspacePath
		w.failed = true
		log.Printf("[FileWatcher] Skipping recursive OS file watcher for UNC/network path %s (workspace %s): unsupported by OS watcher", workspacePath, workspaceID)
		return sub
	}
	watchFn := m.Watch
	if watchFn == nil {
		watchFn = WatchTree
	}
	w.root = workspacePath
	w.ignore = loadIgnore(workspacePath)
	w.events = make(chan rawEvent, eventQueueSize)
	w.stop = make(chan struct{})
	w.done = make(chan struct{})
	events, stop := w.events, w.stop
	push := func(ev rawEvent) {
		select {
		case events <- ev:
		case <-stop:
		}
	}
	closer, err := watchFn(workspacePath,
		func(eventType, name string) { push(rawEvent{eventType: eventType, name: name}) },
		func(err error) { push(rawEvent{err: err}) })
	if err != nil {
		log.Printf("[FileWatcher] Failed to start watcher for %s: %v", workspaceID, err)
		w.failed = true
		close(w.done)
		return sub
	}
	w.closer = closer
	go w.loop()
	log.Printf("[FileWatcher] Started watching workspace %s at %s (single recursive watcher)", workspaceID, workspacePath)
	return sub
}

// Remove is removeCallback: the last one stops the watcher.
func (m *Manager) Remove(workspaceID string, sub *Sub) {
	m.mu.Lock()
	w := m.workspace[workspaceID]
	if w == nil {
		m.mu.Unlock()
		return
	}
	for i, s := range w.subs {
		if s == sub {
			w.subs = append(w.subs[:i:i], w.subs[i+1:]...)
			break
		}
	}
	if len(w.subs) > 0 {
		m.mu.Unlock()
		return
	}
	delete(m.workspace, workspaceID)
	closer, stop, done := w.closer, w.stop, w.done
	w.closer = nil
	m.mu.Unlock()
	// stop first: a platform watcher blocked handing over an event lets
	// go of it, and its Close can then wait for it.
	if stop != nil {
		close(stop)
	}
	if closer != nil {
		_ = closer.Close()
	}
	if done != nil {
		<-done
	}
	log.Printf("[FileWatcher] Stopped watching workspace %s", workspaceID)
}

// Watching is isWatching.
func (m *Manager) Watching(workspaceID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	w := m.workspace[workspaceID]
	return w != nil && w.closer != nil
}

func (w *watch) callbacks() []*Sub {
	w.m.mu.Lock()
	defer w.m.mu.Unlock()
	return append([]*Sub(nil), w.subs...)
}

type pendingPath struct {
	eventType string
	due       time.Time
	seq       uint64
}

// loop is the workspace's timers: per-path debounce timers fire in due
// order and, for equal dues, in the order they were set, as Node's do.
func (w *watch) loop() {
	defer close(w.done)
	m := w.m
	debounce, quiet, maxWait, pendingCap := m.durations()
	pending := map[string]*pendingPath{}
	var seq uint64
	var floodDue, floodStart time.Time
	flooding := false
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	defer timer.Stop()
	arm := func() {
		timer.Stop()
		var next time.Time
		if flooding {
			next = floodDue
		}
		for _, p := range pending {
			if next.IsZero() || p.due.Before(next) {
				next = p.due
			}
		}
		if !next.IsZero() {
			timer.Reset(max(next.Sub(m.now()), 0))
		}
	}
	for {
		select {
		case <-w.stop:
			return
		case ev := <-w.events:
			if ev.err != nil {
				if isUnsupportedWatchErr(ev.err) {
					log.Printf("[FileWatcher] Disabling file watcher for workspace %s: %v", w.id, ev.err)
					m.mu.Lock()
					w.failed = true
					closer := w.closer
					w.closer = nil
					m.mu.Unlock()
					if closer != nil {
						// Not here: its goroutine may be waiting on this loop.
						go closer.Close()
					}
					continue
				}
				log.Printf("[FileWatcher] Error for workspace %s: %v", w.id, ev.err)
				continue
			}
			rel := strings.ReplaceAll(ev.name, `\`, "/")
			if w.ignores(rel) {
				continue
			}
			if m.OnDirty != nil {
				m.OnDirty(w.root)
			}
			now := m.now()
			if flooding && !floodDue.After(now) {
				// Node's flood timer would have fired before this event.
				flooding = false
				w.emit(Event{Type: "change", Path: "", Timestamp: now.UTC().Format(isoMillis)})
			}
			if flooding || len(pending) >= pendingCap {
				if !flooding {
					flooding, floodStart = true, now
					log.Printf(floodWarnTemplate, w.id)
					clear(pending)
					floodDue = now.Add(quiet)
				} else if now.Sub(floodStart) < maxWait {
					floodDue = now.Add(quiet)
				}
				arm()
				continue
			}
			seq++
			pending[rel] = &pendingPath{eventType: ev.eventType, due: now.Add(debounce), seq: seq}
			arm()
		case <-timer.C:
			now := m.now()
			if flooding && !floodDue.After(now) {
				flooding = false
				w.emit(Event{Type: "change", Path: "", Timestamp: now.UTC().Format(isoMillis)})
			}
			var due []string
			for rel, p := range pending {
				if !p.due.After(now) {
					due = append(due, rel)
				}
			}
			sort.Slice(due, func(i, j int) bool {
				a, b := pending[due[i]], pending[due[j]]
				if !a.due.Equal(b.due) {
					return a.due.Before(b.due)
				}
				return a.seq < b.seq
			})
			for _, rel := range due {
				p := pending[rel]
				delete(pending, rel)
				w.emit(Event{Type: classify(w.root, rel, p.eventType), Path: rel, Timestamp: m.now().UTC().Format(isoMillis)})
			}
			arm()
		}
	}
}

// classify is handleFileChange's stat. Only "not there" is an unlink: a
// stat that fails otherwise (Windows' access denied on a file an atomic
// save is replacing) is a change.
func classify(root, rel, eventType string) string {
	st, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel)))
	switch {
	case err != nil && (errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR)):
		return "unlink"
	case err != nil:
		return "change"
	case eventType != EventRename:
		return "change"
	case st.IsDir():
		return "addDir"
	default:
		return "add"
	}
}

func (w *watch) emit(ev Event) {
	if ev.Path != "" {
		log.Printf("[FileWatcher] %s: %s - %s", w.id, ev.Type, ev.Path)
	}
	for _, s := range w.callbacks() {
		s.fn(ev)
	}
}
