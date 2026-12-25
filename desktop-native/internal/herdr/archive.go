package herdr

// Archived chats (electron/herdr/archive.ts): herdr tabs the user archived.
// Each keeps what opens the same session again. Alma never archives a chat
// by itself (postmortem/356): idle chats go to sleep and keep their tab.
// The count comes on the events socket (`archived`); the list and the
// actions are /api/herdr/archive*.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"time"
)

// ArchivedChat is one archived chat.
type ArchivedChat struct {
	ID         string
	ArchivedAt time.Time
	// Manual: the user archived it, rather than the old idle sweep.
	Manual bool
	// WorkspaceID is the herdr workspace it was in; Workspace its label.
	WorkspaceID string
	Workspace   string
	Tab         string
	Title       string
	Agent       AgentKind
	Cwd         string
}

// Name is what a row calls the chat: its title, its tab, its agent.
func (c ArchivedChat) Name() string {
	switch {
	case c.Title != "":
		return c.Title
	case c.Tab != "":
		return c.Tab
	}
	return string(c.Agent)
}

// Archivable says whether an agent's chat can be archived (it can
// be opened again later).
func Archivable(agent AgentKind) bool {
	switch agent {
	case "claude", "codex", "pi", "omp", "agy":
		return true
	}
	return false
}

func parseArchived(v any) []ArchivedChat {
	l, _ := v.([]any)
	out := make([]ArchivedChat, 0, len(l))
	for _, x := range l {
		m := jobj(x)
		id := jstr(m, "id")
		if id == "" {
			continue
		}
		at, _ := m["archived_at"].(float64)
		out = append(out, ArchivedChat{
			ID:          id,
			ArchivedAt:  time.UnixMilli(int64(at)),
			Manual:      jstr(m, "reason") == "manual",
			WorkspaceID: jstr(m, "workspace_id"),
			Workspace:   jstr(m, "workspace"),
			Tab:         jstr(m, "tab"),
			Title:       jstr(m, "title"),
			Agent:       AgentKind(jstr(m, "agent")),
			Cwd:         jstr(m, "cwd"),
		})
	}
	return out
}

// archiveErr is the host's error in an answer, else a bad status.
func archiveErr(r Response) error {
	if e := jobj(jobj(r.JSON)["error"]); e != nil {
		msg, _ := e["message"].(string)
		if msg == "" {
			msg, _ = e["code"].(string)
		}
		return &AgentError{msg}
	}
	if r.Status == 404 && r.JSON == nil {
		return &AgentError{"Update Alma on that computer to archive chats."}
	}
	if !r.OK {
		return &AgentError{fmt.Sprintf("The computer answered with HTTP %d.", r.Status)}
	}
	return nil
}

// Archive reads the archived chats, newest first.
func (s *Store) Archive(ctx context.Context) ([]ArchivedChat, error) {
	r, err := s.Backend.Get(ctx, "/api/herdr/archive")
	if err != nil {
		return nil, err
	}
	if err := archiveErr(r); err != nil {
		return nil, err
	}
	chats := parseArchived(jobj(r.JSON)["chats"])
	s.update(func(st *State) { st.Archived = len(chats) })
	return chats, nil
}

// ErrNoArchiveSearch: the computer's Alma is from before past chats could
// be searched by what was said in them.
var ErrNoArchiveSearch = errors.New("herdr: that computer can't search past chats")

// SearchArchive looks for the words of q in what was said in the past chats
// with these ids: each found chat's id with its newest message that holds
// them all. cut says that not everything was read.
func (s *Store) SearchArchive(ctx context.Context, q string, ids []string) (said map[string]string, cut bool, err error) {
	r, err := s.Backend.Post(ctx, "/api/herdr/archive/search", map[string]any{"q": q, "ids": ids})
	if err != nil {
		return nil, false, err
	}
	if r.Status == http.StatusNotFound {
		return nil, false, ErrNoArchiveSearch
	}
	if err := archiveErr(r); err != nil {
		return nil, false, err
	}
	hits, _ := jobj(r.JSON)["hits"].([]any)
	said = make(map[string]string, len(hits))
	for _, h := range hits {
		if m := jobj(h); jstr(m, "id") != "" {
			said[jstr(m, "id")] = jstr(m, "snippet")
		}
	}
	cut, _ = jobj(r.JSON)["cut"].(bool)
	return said, cut, nil
}

// ArchivePane archives the chat in a pane: its tab closes, and it goes on
// the list.
func (s *Store) ArchivePane(ctx context.Context, paneID string) error {
	r, err := s.Backend.Post(ctx, "/api/herdr/archive", map[string]any{"pane": paneID})
	if err != nil {
		return err
	}
	if err := archiveErr(r); err != nil {
		return err
	}
	s.Kick()
	return nil
}

// ReopenArchived opens an archived chat again in a new tab and returns its
// pane.
func (s *Store) ReopenArchived(ctx context.Context, id string) (string, error) {
	r, err := s.Backend.Post(ctx, "/api/herdr/archive/reopen", map[string]any{"id": id})
	if err != nil {
		return "", err
	}
	if err := archiveErr(r); err != nil {
		return "", err
	}
	s.Kick()
	return jstr(jobj(r.JSON), "pane_id"), nil
}

// ForgetArchived takes a chat off the list; its session stays on the
// computer.
func (s *Store) ForgetArchived(ctx context.Context, id string) error {
	r, err := s.Backend.Request(ctx, http.MethodDelete, "/api/herdr/archive/"+url.PathEscape(id), nil, nil)
	if err != nil {
		return err
	}
	return archiveErr(r)
}

// HasSessionRecord reports whether deleting a chat may also delete the
// agent's own record of its session (the server's herdr/delete-chat.ts):
// Claude Code, Antigravity and pi, never Codex.
func HasSessionRecord(p Pane) bool {
	a := p.SessionAgent
	if a == "" || p.Agent == "omp" {
		a = p.Agent
	}
	switch a {
	case "claude", "agy", "pi", "omp":
		return p.SessionID != ""
	}
	return false
}

// DeletePane deletes a chat: its pane closes and Alma forgets it; with
// record, the agent's own record of the session goes too.
func (s *Store) DeletePane(ctx context.Context, paneID string, record bool) error {
	r, err := s.Backend.Post(ctx, "/api/herdr/delete", map[string]any{"pane": paneID, "session_record": record})
	if err != nil {
		return err
	}
	if r.Status == 404 && r.JSON == nil {
		return &AgentError{"Update Alma on that computer to delete chats."}
	}
	if err := archiveErr(r); err != nil {
		return err
	}
	s.Kick()
	return nil
}
