//go:build linux

package fswatch

import (
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/unix"
)

// libuv's inotify mask for fs.watch, and its mapping: ATTRIB or MODIFY is
// a change, any other bit a rename (Node reports rename when both are set).
const (
	inotifyMask   = unix.IN_ATTRIB | unix.IN_CREATE | unix.IN_MODIFY | unix.IN_DELETE | unix.IN_DELETE_SELF | unix.IN_MOVE_SELF | unix.IN_MOVED_FROM | unix.IN_MOVED_TO
	inotifyChange = unix.IN_ATTRIB | unix.IN_MODIFY
)

// WatchTree is Node's LinuxTreeWatcher: one inotify watch per folder,
// added for the folders that are there and for each one a rename brings,
// dropped with everything under it when a rename leaves nothing there;
// ignored folders are not watched, and past 8192 folders the deeper ones
// are not either. An event without a name (the folder itself) is reported
// as the folder's base name, as libuv does.
func WatchTree(root string, l Listener, onErr func(error)) (io.Closer, error) {
	fd, err := unix.InotifyInit1(unix.IN_CLOEXEC | unix.IN_NONBLOCK)
	if err != nil {
		return nil, err
	}
	pr, pw, err := os.Pipe()
	if err != nil {
		unix.Close(fd)
		return nil, err
	}
	t := &linuxTree{root: root, fd: fd, l: l, onErr: onErr, ignore: loadIgnore(root), wake: pw, wakeR: pr,
		byWD: map[int]string{}, byRel: map[string]int{}, done: make(chan struct{})}
	if err := t.watchDir("", true); err != nil {
		t.closeFDs()
		return nil, err
	}
	go t.run()
	return t, nil
}

type linuxTree struct {
	root      string
	fd        int
	l         Listener
	onErr     func(error)
	ignore    []*regexp.Regexp // the workspace's ignorePatterns, see loadIgnore
	wake      *os.File
	wakeR     *os.File
	mu        sync.Mutex
	closed    bool
	capWarned bool
	byWD      map[int]string
	byRel     map[string]int
	done      chan struct{}
	closeOnce sync.Once
}

func (t *linuxTree) abs(rel string) string {
	if rel == "" {
		return t.root
	}
	return filepath.Join(t.root, rel)
}

// ignores is ShouldIgnore plus the workspace's ignorePatterns: an excluded
// folder gets no inotify watch, so it costs nothing here.
func (t *linuxTree) ignores(rel string) bool { return ignoredBy(rel, t.ignore) }

// watchDir is LinuxTreeWatcher.watchDir; called with t.mu held, except
// at start.
func (t *linuxTree) watchDir(rel string, isRoot bool) error {
	if t.closed {
		return nil
	}
	if _, ok := t.byRel[rel]; ok {
		return nil
	}
	if len(t.byRel) >= LinuxWatchDirCap {
		if !t.capWarned {
			log.Printf("[FileWatcher] %s: over %d directories, deeper ones are not watched", t.root, LinuxWatchDirCap)
		}
		t.capWarned = true
		return nil
	}
	abs := t.abs(rel)
	if isRoot {
		// fs.watch throws ENOENT for a missing root; inotify would too,
		// but a file root is watched by fs.watch, so match it.
		if _, err := os.Stat(abs); err != nil {
			return err
		}
	}
	wd, err := unix.InotifyAddWatch(t.fd, abs, inotifyMask)
	if err != nil {
		if isRoot {
			return &os.PathError{Op: "watch", Path: abs, Err: err}
		}
		return nil
	}
	// Two folders that are one (a hard-linked or bind-mounted folder) get
	// one descriptor; the later name wins, as one libuv handle would.
	if old, ok := t.byWD[wd]; ok {
		delete(t.byRel, old)
	}
	t.byWD[wd] = rel
	t.byRel[rel] = wd
	entries, err := os.ReadDir(abs)
	if err != nil {
		return nil
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		child := e.Name()
		if rel != "" {
			child = rel + "/" + e.Name()
		}
		if !t.ignores(child) {
			_ = t.watchDir(child, false)
		}
	}
	return nil
}

func (t *linuxTree) dropDir(rel string) {
	for dir, wd := range t.byRel {
		if dir == rel || strings.HasPrefix(dir, rel+"/") {
			_, _ = unix.InotifyRmWatch(t.fd, uint32(wd))
			delete(t.byRel, dir)
			delete(t.byWD, wd)
		}
	}
}

func (t *linuxTree) run() {
	defer close(t.done)
	buf := make([]byte, 64*1024)
	fds := []unix.PollFd{{Fd: int32(t.fd), Events: unix.POLLIN}, {Fd: int32(t.wakeR.Fd()), Events: unix.POLLIN}}
	for {
		fds[0].Revents, fds[1].Revents = 0, 0
		if _, err := unix.Poll(fds, -1); err != nil {
			if errors.Is(err, unix.EINTR) {
				continue
			}
			t.onErr(err)
			return
		}
		if fds[1].Revents != 0 {
			return
		}
		for {
			n, err := unix.Read(t.fd, buf)
			if err != nil {
				if errors.Is(err, unix.EINTR) {
					continue
				}
				if !errors.Is(err, unix.EAGAIN) {
					t.onErr(err)
					return
				}
				break
			}
			if n <= 0 {
				break
			}
			t.dispatch(buf[:n])
		}
	}
}

func (t *linuxTree) dispatch(buf []byte) {
	for off := 0; off+unix.SizeofInotifyEvent <= len(buf); {
		ev := (*unix.InotifyEvent)(unsafe.Pointer(&buf[off]))
		nameLen := int(ev.Len)
		end := off + unix.SizeofInotifyEvent + nameLen
		if end > len(buf) {
			return
		}
		name := ""
		if nameLen > 0 {
			raw := buf[off+unix.SizeofInotifyEvent : end]
			if i := strings.IndexByte(string(raw), 0); i >= 0 {
				raw = raw[:i]
			}
			name = string(raw)
		}
		off = end
		t.onEvent(int(ev.Wd), ev.Mask, name)
	}
}

func (t *linuxTree) onEvent(wd int, mask uint32, name string) {
	t.mu.Lock()
	rel, ok := t.byWD[wd]
	if !ok || t.closed {
		t.mu.Unlock()
		return
	}
	if mask&unix.IN_IGNORED != 0 {
		// The kernel dropped the watch (its folder is gone).
		delete(t.byWD, wd)
		if t.byRel[rel] == wd {
			delete(t.byRel, rel)
		}
	}
	if name == "" {
		name = filepath.Base(t.abs(rel))
	}
	eventType := EventChange
	if mask&^uint32(inotifyChange) != 0 {
		eventType = EventRename
	}
	relPath := name
	if rel != "" {
		relPath = rel + "/" + name
	}
	t.mu.Unlock()
	t.l(eventType, relPath)
	if eventType != EventRename || t.ignores(relPath) {
		return
	}
	st, err := os.Stat(filepath.Join(t.root, relPath))
	t.mu.Lock()
	defer t.mu.Unlock()
	if err == nil && st.IsDir() {
		_ = t.watchDir(relPath, false)
	} else if err != nil {
		t.dropDir(relPath)
	}
}

func (t *linuxTree) closeFDs() {
	unix.Close(t.fd)
	t.wake.Close()
	t.wakeR.Close()
}

func (t *linuxTree) Close() error {
	t.closeOnce.Do(func() {
		t.mu.Lock()
		t.closed = true
		t.mu.Unlock()
		_, _ = t.wake.Write([]byte{0})
		<-t.done
		t.closeFDs()
	})
	return nil
}
