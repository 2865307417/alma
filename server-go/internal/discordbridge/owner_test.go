package discordbridge

import (
	"os"
	"path/filepath"
	"testing"
)

// isOwner reads the owner's Discord id from USER.md.
func TestIsOwner(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if isOwner("901") {
		t.Error("an owner with no USER.md")
	}
	os.MkdirAll(filepath.Join(home, ".config", "alma"), 0o755)
	os.WriteFile(filepath.Join(home, ".config", "alma", "USER.md"), []byte("---\nname: Owner\ndiscord_id: \"901\"\n---\n"), 0o644)
	if !isOwner("901") || isOwner("902") || isOwner("") {
		t.Error("isOwner")
	}
}
