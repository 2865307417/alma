package herdrtranscript

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestLockHeld(t *testing.T) {
	file := filepath.Join(t.TempDir(), "x.lock")
	if held, ok := lockHeld(file); held || !ok {
		t.Fatalf("no file: %v %v", held, ok)
	}
	f, err := os.Create(file)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if held, ok := lockHeld(file); held || !ok {
		t.Fatalf("open, not locked: %v %v", held, ok)
	}
	for _, how := range []int{unix.LOCK_EX, unix.LOCK_SH} {
		if err := unix.Flock(int(f.Fd()), how|unix.LOCK_NB); err != nil {
			t.Fatal(err)
		}
		for range 2 { // asking takes nothing: it answers the same again
			if held, ok := lockHeld(file); !held || !ok {
				t.Fatalf("flock %d: %v %v", how, held, ok)
			}
		}
		if err := unix.Flock(int(f.Fd()), unix.LOCK_UN); err != nil {
			t.Fatal(err)
		}
		if held, ok := lockHeld(file); held || !ok {
			t.Fatalf("let go: %v %v", held, ok)
		}
	}
}
