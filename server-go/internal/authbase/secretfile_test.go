package authbase

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestSecretFilesAreTheOwnersAlone(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no POSIX modes")
	}
	mode := func(p string) os.FileMode {
		st, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		return st.Mode().Perm()
	}
	dir := t.TempDir()
	fresh := filepath.Join(dir, "fresh")
	if err := WriteSecret(fresh, []byte("a")); err != nil || mode(fresh) != 0o600 {
		t.Fatalf("new file: %v %o", err, mode(fresh))
	}
	// As 0.4.3044 and before left them.
	old := filepath.Join(dir, "old")
	if err := os.WriteFile(old, []byte("a"), 0o644); err != nil {
		t.Fatal(err)
	}
	if CloseSecret(old); mode(old) != 0o600 {
		t.Fatalf("read of an old file: %o", mode(old))
	}
	if err := os.Chmod(old, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := WriteSecret(old, []byte("b")); err != nil || mode(old) != 0o600 {
		t.Fatalf("write over an old file: %v %o", err, mode(old))
	}
	CloseSecret(filepath.Join(dir, "missing"))
}
