package herdrtranscript

import (
	"os"

	"golang.org/x/sys/unix"
)

// lockHeld is whether a process holds file locked (flock or fcntl), asked
// without taking the lock. ok false: it can't be told.
func lockHeld(file string) (held, ok bool) {
	f, err := os.Open(file)
	if err != nil {
		return false, os.IsNotExist(err)
	}
	defer f.Close()
	l := unix.Flock_t{Type: unix.F_WRLCK}
	if unix.FcntlFlock(f.Fd(), unix.F_GETLK, &l) != nil {
		return false, false
	}
	return l.Type != unix.F_UNLCK, true
}
