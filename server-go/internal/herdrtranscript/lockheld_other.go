//go:build !darwin

package herdrtranscript

// lockHeld is macOS's only: the locks are looked for there alone.
func lockHeld(string) (held, ok bool) { return false, false }
