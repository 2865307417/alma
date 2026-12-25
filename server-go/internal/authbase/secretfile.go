package authbase

import "os"

// WriteSecret writes a sign-in token's file so that only its owner can read
// it. A mode given to WriteFile counts for a new file alone, so a file an
// older version left readable by everyone is closed first.
func WriteSecret(path string, data []byte) error {
	CloseSecret(path)
	return os.WriteFile(path, data, 0o600)
}

// CloseSecret takes everyone else's access away from a token file written
// before WriteSecret; a missing file is fine.
func CloseSecret(path string) {
	if st, err := os.Stat(path); err == nil && st.Mode().Perm()&0o077 != 0 {
		_ = os.Chmod(path, 0o600)
	}
}
