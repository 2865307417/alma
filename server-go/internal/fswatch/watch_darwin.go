//go:build darwin

package fswatch

import (
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// macOS: Node's fs.watch(recursive) is FSEvents, which Go cannot reach
// without cgo. kqueue stands in for it:
//   - every folder (not ignored, up to darwinDirCap) is watched for writes;
//     a write rescans it, and a name that appeared, went or now names
//     another file is a "rename" (a new folder's contents are reported
//     too, as FSEvents reports what was created in it);
//   - files are a "change" when written or their attributes change. Only
//     the darwinHotFiles most recently active hold a descriptor (files
//     that appeared since the watch began, or were seen changing); the
//     rest (up to darwinFileCap) are stat'ed when an FSEvents stream over
//     the tree names them (fsevents_darwin.go), or every darwinPoll when
//     no stream could start, and one that changed is promoted. Holding one
//     for every file kept 3000+ descriptors open for a single workspace,
//     and a few workspaces ran the server out of them (Discord:
//     INNOKSADK);
//   - events are gathered for darwinBatch per path and a rename stays a
//     rename, as FSEvents' coalesced flags keep "created".
//
// Not the same: FSEvents also flags a write to a file made shortly before
// as created (Node then sends "add"), where this sends "change"; a write
// to a file not among the hot ones is seen up to darwinPoll late without
// FSEvents; and past
// the file cap, writes to the rest are not seen until a rename touches
// them.
const (
	darwinDirCap   = 4096
	darwinFileCap  = 4096
	darwinHotFiles = 128
	darwinPoll     = 2 * time.Second
	darwinBatch    = 50 * time.Millisecond
	vnodeFlags     = unix.NOTE_WRITE | unix.NOTE_EXTEND | unix.NOTE_ATTRIB | unix.NOTE_DELETE | unix.NOTE_RENAME
)

type kqEntry struct {
	ino uint64
	dir bool
}

type kqNode struct {
	rel     string
	fd      int
	dir     bool
	entries map[string]kqEntry // folders: what the last scan saw
	active  time.Time          // files: when it last appeared or changed
}

// coldFile is what a file without a descriptor looked like when last stat'ed.
type coldFile struct {
	size  int64
	mtime int64
	ctime int64
}

type darwinTree struct {
	root      string
	ignore    []*regexp.Regexp // the workspace's ignorePatterns, see loadIgnore
	kq        int
	wakeR     int
	wakeW     int
	fseR      int
	fseW      int
	fse       *fseStream
	polls     atomic.Int32 // timed or full stats of every cold file
	l         Listener
	onErr     func(error)
	byFD      map[int]*kqNode
	byRel     map[string]*kqNode
	dirs      int
	files     int
	cold      map[string]coldFile
	pollAt    time.Time
	capWarned bool
	lastErr   error
	pend      map[string]string
	order     []string
	flushAt   time.Time
	done      chan struct{}
	closeOnce sync.Once
}

// WatchTree watches root and everything under it that is not ignored.
func WatchTree(root string, l Listener, onErr func(error)) (io.Closer, error) {
	st, err := os.Stat(root)
	if err != nil {
		return nil, err
	}
	kq, err := unix.Kqueue()
	if err != nil {
		return nil, err
	}
	unix.CloseOnExec(kq)
	var p [2]int
	if err := unix.Pipe(p[:]); err != nil {
		unix.Close(kq)
		return nil, err
	}
	unix.CloseOnExec(p[0])
	unix.CloseOnExec(p[1])
	t := &darwinTree{root: root, ignore: loadIgnore(root), kq: kq, wakeR: p[0], wakeW: p[1], fseR: -1, fseW: -1, l: l, onErr: onErr,
		byFD: map[int]*kqNode{}, byRel: map[string]*kqNode{}, cold: map[string]coldFile{}, pollAt: time.Now().Add(darwinPoll), pend: map[string]string{}, done: make(chan struct{})}
	var ev unix.Kevent_t
	unix.SetKevent(&ev, t.wakeR, unix.EVFILT_READ, unix.EV_ADD)
	if _, err := unix.Kevent(kq, []unix.Kevent_t{ev}, nil, nil); err != nil {
		t.closeFDs()
		return nil, err
	}
	if ok := st.IsDir() && t.watchDir("", false) || !st.IsDir() && t.watch("", false); !ok {
		t.closeFDs()
		return nil, &os.PathError{Op: "watch", Path: root, Err: t.lastErr}
	}
	if st.IsDir() {
		t.startFSEvents()
	}
	go t.run()
	return t, nil
}

// startFSEvents replaces the timed stat of files without a descriptor
// with an FSEvents stream, when one starts.
func (t *darwinTree) startFSEvents() {
	var p [2]int
	if err := unix.Pipe(p[:]); err != nil {
		return
	}
	for _, fd := range p {
		unix.CloseOnExec(fd)
		_ = unix.SetNonblock(fd, true)
	}
	var ev unix.Kevent_t
	unix.SetKevent(&ev, p[0], unix.EVFILT_READ, unix.EV_ADD)
	if _, err := unix.Kevent(t.kq, []unix.Kevent_t{ev}, nil, nil); err != nil {
		unix.Close(p[0])
		unix.Close(p[1])
		return
	}
	s, err := startFSEvents(t.root, p[1])
	if err != nil {
		log.Printf("[FileWatcher] %s: %v; files are stat'ed every %s", t.root, err, darwinPoll)
		unix.Close(p[0])
		unix.Close(p[1])
		return
	}
	t.fse, t.fseR, t.fseW = s, p[0], p[1]
}

// fseChanged stats the files FSEvents named, or every file when it
// dropped some.
func (t *darwinTree) fseChanged() {
	var buf [64]byte
	for {
		if n, err := unix.Read(t.fseR, buf[:]); n <= 0 || err != nil {
			break
		}
	}
	rels, all := t.fse.take()
	if all {
		t.poll()
		return
	}
	for _, rel := range rels {
		c, ok := t.cold[rel]
		if !ok {
			continue // a folder, a hot file, ignored, or gone
		}
		if now, ok := coldStat(t.abs(rel)); ok && now != c {
			t.queue(EventChange, rel)
			t.promote(rel)
		}
	}
}

func (t *darwinTree) abs(rel string) string {
	if rel == "" {
		return t.root
	}
	return filepath.Join(t.root, filepath.FromSlash(rel))
}

func join(rel, name string) string {
	if rel == "" {
		return name
	}
	return rel + "/" + name
}

// watch opens rel for events; false when it cannot be.
func (t *darwinTree) watch(rel string, dir bool) bool {
	if dir && t.dirs >= darwinDirCap {
		t.warnCap()
		t.lastErr = syscall.EMFILE
		return false
	}
	fd, err := unix.Open(t.abs(rel), unix.O_EVTONLY|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		t.lastErr = err
		return false
	}
	var ev unix.Kevent_t
	unix.SetKevent(&ev, fd, unix.EVFILT_VNODE, unix.EV_ADD|unix.EV_CLEAR)
	ev.Fflags = vnodeFlags
	if _, err := unix.Kevent(t.kq, []unix.Kevent_t{ev}, nil, nil); err != nil {
		unix.Close(fd)
		t.lastErr = err
		return false
	}
	n := &kqNode{rel: rel, fd: fd, dir: dir, active: time.Now()}
	t.byFD[fd] = n
	t.byRel[rel] = n
	if dir {
		t.dirs++
	} else {
		t.files++
	}
	return true
}

// watchDir watches the folder rel and what is in it; with emit, what is
// in it is reported as renames.
func (t *darwinTree) watchDir(rel string, emit bool) bool {
	if !t.watch(rel, true) {
		return false
	}
	n := t.byRel[rel]
	n.entries = t.scan(rel)
	for name, e := range n.entries {
		t.added(join(rel, name), e, emit)
	}
	return true
}

// ignores is ShouldIgnore plus the workspace's ignorePatterns: an excluded
// folder is not watched, so it costs nothing here.
func (t *darwinTree) ignores(rel string) bool { return ignoredBy(rel, t.ignore) }

func (t *darwinTree) added(rel string, e kqEntry, emit bool) {
	if emit {
		t.queue(EventRename, rel)
	}
	if t.ignores(rel) {
		return
	}
	if e.dir {
		t.watchDir(rel, emit)
	} else if emit {
		t.promote(rel) // new: likely to be written next
	} else {
		t.track(rel)
	}
}

func coldStat(path string) (coldFile, bool) {
	var st unix.Stat_t
	if err := unix.Lstat(path, &st); err != nil {
		return coldFile{}, false
	}
	return coldFile{size: st.Size, mtime: st.Mtim.Nano(), ctime: st.Ctim.Nano()}, true
}

// track adds a file to the polled ones.
func (t *darwinTree) track(rel string) {
	if _, ok := t.cold[rel]; ok || t.byRel[rel] != nil {
		return
	}
	if t.files+len(t.cold) >= darwinFileCap {
		t.warnCap()
		return
	}
	if c, ok := coldStat(t.abs(rel)); ok {
		t.cold[rel] = c
	}
}

// promote gives a file a descriptor, handing back the least recently
// active one's when darwinHotFiles are taken.
func (t *darwinTree) promote(rel string) {
	if n := t.byRel[rel]; n != nil {
		n.active = time.Now()
		return
	}
	delete(t.cold, rel)
	if t.files >= darwinHotFiles {
		var oldest *kqNode
		for _, n := range t.byRel {
			if !n.dir && (oldest == nil || n.active.Before(oldest.active)) {
				oldest = n
			}
		}
		if oldest != nil {
			t.closeNode(oldest)
			t.track(oldest.rel)
		}
	}
	if t.files+len(t.cold) >= darwinFileCap {
		t.warnCap()
		return
	}
	t.watch(rel, false)
}

// poll stats the files without a descriptor; one that changed is a
// "change" and becomes hot.
func (t *darwinTree) poll() {
	t.polls.Add(1)
	var changed []string
	for rel, c := range t.cold {
		now, ok := coldStat(t.abs(rel))
		if !ok {
			continue // its folder's rescan reports it gone
		}
		if now != c {
			changed = append(changed, rel)
		}
	}
	for _, rel := range changed {
		t.queue(EventChange, rel)
		t.promote(rel)
	}
}

func (t *darwinTree) warnCap() {
	if !t.capWarned {
		log.Printf("[FileWatcher] %s: over %d folders or %d files, the rest are not watched", t.root, darwinDirCap, darwinFileCap)
	}
	t.capWarned = true
}

func (t *darwinTree) closeNode(n *kqNode) {
	unix.Close(n.fd)
	delete(t.byFD, n.fd)
	delete(t.byRel, n.rel)
	if n.dir {
		t.dirs--
	} else {
		t.files--
	}
}

func (t *darwinTree) scan(rel string) map[string]kqEntry {
	out := map[string]kqEntry{}
	ents, err := os.ReadDir(t.abs(rel))
	if err != nil {
		return out
	}
	for _, de := range ents {
		var ino uint64
		if info, err := de.Info(); err == nil {
			if st, ok := info.Sys().(*syscall.Stat_t); ok {
				ino = st.Ino
			}
		}
		out[de.Name()] = kqEntry{ino: ino, dir: de.IsDir()}
	}
	return out
}

func (t *darwinTree) unwatch(rel string) {
	under := func(r string) bool {
		return r == rel || len(r) > len(rel) && r[:len(rel)] == rel && r[len(rel)] == '/'
	}
	for r, n := range t.byRel {
		if under(r) {
			t.closeNode(n)
		}
	}
	for r := range t.cold {
		if under(r) {
			delete(t.cold, r)
		}
	}
}

func (t *darwinTree) rescan(n *kqNode) {
	now := t.scan(n.rel)
	old := n.entries
	n.entries = now
	for name, o := range old {
		e, ok := now[name]
		if ok && e.ino == o.ino && e.dir == o.dir {
			continue
		}
		rel := join(n.rel, name)
		t.unwatch(rel)
		if !ok {
			t.queue(EventRename, rel)
		}
	}
	for name, e := range now {
		if o, ok := old[name]; ok && o.ino == e.ino && o.dir == e.dir {
			continue
		}
		t.added(join(n.rel, name), e, true)
	}
}

func (t *darwinTree) queue(eventType, rel string) {
	if rel == "" {
		return
	}
	prev, ok := t.pend[rel]
	if !ok {
		t.order = append(t.order, rel)
		if len(t.order) == 1 {
			t.flushAt = time.Now().Add(darwinBatch)
		}
	}
	if prev != EventRename {
		t.pend[rel] = eventType
	}
}

func (t *darwinTree) flush() {
	order, pend := t.order, t.pend
	t.order, t.pend = nil, map[string]string{}
	for _, rel := range order {
		t.l(pend[rel], rel)
	}
}

func (t *darwinTree) run() {
	defer close(t.done)
	events := make([]unix.Kevent_t, 256)
	for {
		wake := t.pollAt
		if t.fse != nil {
			wake = time.Now().Add(time.Hour)
		}
		if len(t.order) > 0 && t.flushAt.Before(wake) {
			wake = t.flushAt
		}
		ts := unix.NsecToTimespec(int64(max(time.Until(wake), 0)))
		timeout := &ts
		n, err := unix.Kevent(t.kq, nil, events, timeout)
		if err != nil {
			if errors.Is(err, unix.EINTR) {
				continue
			}
			t.onErr(err)
			return
		}
		for _, ev := range events[:n] {
			fd := int(ev.Ident)
			if ev.Filter == unix.EVFILT_READ && fd == t.wakeR {
				return
			}
			if ev.Filter == unix.EVFILT_READ && t.fse != nil && fd == t.fseR {
				t.fseChanged()
				continue
			}
			node := t.byFD[fd]
			if node == nil {
				continue
			}
			switch {
			case node.dir && ev.Fflags&unix.NOTE_WRITE != 0:
				t.rescan(node)
			case !node.dir && ev.Fflags&(unix.NOTE_WRITE|unix.NOTE_EXTEND|unix.NOTE_ATTRIB) != 0:
				node.active = time.Now()
				t.queue(EventChange, node.rel)
			case node.dir && ev.Fflags&unix.NOTE_ATTRIB != 0:
				t.queue(EventChange, node.rel)
			}
		}
		if t.fse == nil && !time.Now().Before(t.pollAt) {
			t.poll()
			t.pollAt = time.Now().Add(darwinPoll)
		}
		if len(t.order) > 0 && !time.Now().Before(t.flushAt) {
			t.flush()
		}
	}
}

func (t *darwinTree) closeFDs() {
	if t.fse != nil {
		t.fse.stop() // before its pipe closes
		t.fse = nil
		unix.Close(t.fseR)
		unix.Close(t.fseW)
	}
	for fd := range t.byFD {
		unix.Close(fd)
	}
	t.byFD, t.byRel = map[int]*kqNode{}, map[string]*kqNode{}
	unix.Close(t.wakeW)
	unix.Close(t.wakeR)
	unix.Close(t.kq)
}

func (t *darwinTree) Close() error {
	t.closeOnce.Do(func() {
		_, _ = unix.Write(t.wakeW, []byte{0})
		<-t.done
		t.closeFDs()
	})
	return nil
}
