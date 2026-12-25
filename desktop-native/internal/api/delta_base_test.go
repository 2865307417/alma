package api

import (
	"encoding/json"
	"testing"
)

func baseDelta(t *testing.T, s string) Delta {
	t.Helper()
	var d Delta
	if err := json.Unmarshal([]byte(s), &d); err != nil {
		t.Fatal(err)
	}
	return d
}

func baseMsg(texts ...string) Message {
	m := Message{ID: "s1", Message: UIMessage{ID: "s1", Role: "assistant"}}
	for _, x := range texts {
		m.Message.Parts = append(m.Message.Parts, Part{Type: "text", Text: x, State: "streaming"})
	}
	return m
}

func baseTexts(a *Accumulator) (out []string) {
	for _, p := range a.Msg.Message.Parts {
		out = append(out, p.Text)
	}
	return
}

// TestAccumulatorAwaitsItsBase: deltas held while waiting are added behind
// the base; those it already has are not added twice.
func TestAccumulatorAwaitsItsBase(t *testing.T) {
	add := func(seq, part, text string) Delta {
		return baseDelta(t, `{"type":"text_append","seq":`+seq+`,"partIndex":`+part+`,"text":"`+text+`"}`)
	}
	a := NewAccumulator(baseMsg())
	a.AwaitBase()
	if a.Apply([]Delta{add("41", "1", "b"), add("42", "1", "c")}) || a.LastSeq != 0 || !a.Waiting() || a.PendingCount() != 2 {
		t.Fatalf("held: seq %d, waiting %v, %d pending", a.LastSeq, a.Waiting(), a.PendingCount())
	}
	a.Show(baseMsg("one"))
	if got := baseTexts(a); len(got) != 1 || got[0] != "one" || !a.Waiting() {
		t.Fatalf("shown meanwhile: %q", got)
	}
	if !a.Rebase(baseMsg("one", "a b"), 41) || a.LastSeq != 42 || a.Waiting() || a.HasGap() {
		t.Fatalf("rebased: seq %d, gap %v", a.LastSeq, a.HasGap())
	}
	if got := baseTexts(a); got[1] != "a bc" {
		t.Fatalf("text %q", got)
	}
	a.Show(baseMsg("old"))
	if a.Rebase(baseMsg("old"), 42) || a.Rebase(baseMsg("old"), 7) || len(baseTexts(a)) != 2 {
		t.Fatalf("a copy no newer than the stream was used: %q", baseTexts(a))
	}
	// A hole: the next copy that covers it lets the rest through.
	a.Apply([]Delta{add("45", "1", "f")})
	if !a.HasGap() || !a.Rebase(baseMsg("one", "a bcde"), 44) || baseTexts(a)[1] != "a bcdef" || a.LastSeq != 45 {
		t.Fatalf("after the hole: %q, seq %d", baseTexts(a), a.LastSeq)
	}

	// The start of a stream needs no base.
	b := NewAccumulator(baseMsg())
	b.AwaitBase()
	b.Apply([]Delta{baseDelta(t, `{"type":"part_add","seq":1,"partIndex":0,"part":{"type":"text","text":"x"}}`), add("2", "0", "y")})
	if got := baseTexts(b); b.Waiting() || len(got) != 1 || got[0] != "xy" {
		t.Fatalf("from the start: %q, waiting %v", got, b.Waiting())
	}

	// A long wait keeps the newest: the base will be newer than the oldest.
	c := NewAccumulator(baseMsg())
	c.AwaitBase()
	for i := range int64(MaxPendingDeltas + 100) {
		c.Apply([]Delta{{Type: "text_append", Seq: 1000 + i, Text: "."}})
	}
	last := int64(1000 + MaxPendingDeltas + 99)
	if !c.Rebase(baseMsg("t"), 1200) || c.LastSeq != last || c.HasGap() {
		t.Fatalf("after a long wait: seq %d, want %d", c.LastSeq, last)
	}
}
