package store

import (
	"encoding/json"
	"errors"
)

// BigMessage is the size (octet_length, which SQLite reads off the row's
// header) from which a chat message is taken apart in Go, with MessageText,
// not with SQLite's JSON functions: those hold several copies of a message,
// of the last few they saw too, in a connection's own memory (MaxMemory).
// One message of 48 MB, a tool's output or pictures sent inline, went over
// it (postmortem 506). Below it SQLite is the faster way.
const BigMessage = 8 << 20

// MessageText is a stored message's role (a string, a number or nil, as
// json_extract gives it) and the text of its text parts, in order; nothing
// for what is no JSON.
func MessageText(raw []byte) (role any, texts []string) {
	var m struct {
		Role  any `json:"role"`
		Parts []struct {
			Type any `json:"type"`
			Text any `json:"text"`
		} `json:"parts"`
	}
	// Parts that are no list, or a part that is no object, only stay empty.
	var wrongType *json.UnmarshalTypeError
	if err := json.Unmarshal(raw, &m); err != nil && !errors.As(err, &wrongType) {
		return nil, nil
	}
	switch m.Role.(type) {
	case string, float64:
		role = m.Role
	}
	for _, p := range m.Parts {
		if t, ok := p.Text.(string); ok && p.Type == "text" {
			texts = append(texts, t)
		}
	}
	return role, texts
}
