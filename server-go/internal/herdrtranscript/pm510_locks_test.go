package herdrtranscript

import (
	"slices"
	"strings"
	"testing"
)

// Which presence locks lsof is asked about (postmortem 510).
func TestAgyLocksToAsk(t *testing.T) {
	const a, b, c = "aaaaaaaa-1111-4222-8333-444444444444", "bbbbbbbb-1111-4222-8333-444444444444", "cccccccc-1111-4222-8333-444444444444"
	file := func(id string) string { return "/h/.gemini/antigravity-cli/presence/" + id + ".lock" }
	all := []string{file(a), file(b), file(c)}
	for _, x := range []struct {
		name string
		held string // the locks somebody holds
		mine string // the ones the known agy has open
		pids []string
		deaf bool
		want []string
	}{
		{name: "nobody holds one", want: nil},
		{name: "the known agy's own", held: a, mine: a, pids: []string{"7"}, want: nil},
		{name: "one more agy", held: a + b, mine: a, pids: []string{"7"}, want: []string{file(b)}},
		{name: "no agy known by name", held: c, want: []string{file(c)}},
		{name: "an agy that doesn't lock its file", held: "", mine: a, pids: []string{"7"}, want: all},
		{name: "nobody can tell", deaf: true, want: all},
	} {
		var ran []string
		s := AgyScan{
			Run: func(cmd string, args ...string) string {
				ran = append(ran, cmd+" "+strings.Join(args, " "))
				if x.mine == "" {
					return ""
				}
				return "p7\nn" + file(x.mine) + "\n"
			},
			Held: func(f string) (bool, bool) {
				id := agyPresenceRe.FindStringSubmatch(f)[1]
				return strings.Contains(x.held, id), !x.deaf
			},
		}
		if got := s.locksToAsk(all, x.pids); !slices.Equal(got, x.want) {
			t.Errorf("%s: %v, want %v", x.name, got, x.want)
		}
		if len(ran) != min(len(x.pids), 1) {
			t.Errorf("%s: ran %v", x.name, ran)
		}
	}
	// A scan with no way to ask (the other platforms, a fake Run) asks lsof
	// about all of them, as before.
	if got := (AgyScan{}).locksToAsk(all, nil); !slices.Equal(got, all) {
		t.Errorf("without Held: %v", got)
	}
}
