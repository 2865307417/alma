package app

// The past-chats list has a search field once it holds more than a few
// chats (X: @nomad223001): names are filtered as you type, and after a pause
// the computer looks for the words in what was said in the listed chats
// (server-go/internal/herdr/archive_search.go). A chat found by its messages
// shows the words under its name, and opens at them.

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/yetone/alma/desktop-native/internal/herdr"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

const (
	// hdsArchSearchFrom is how many past chats bring the search field.
	hdsArchSearchFrom = 4
	// hdsArchSeekPages is how many earlier pages a preview reads for the
	// words it was opened at.
	hdsArchSeekPages = 10
)

type hdsArchSearch struct {
	q      string
	focus  bool    // focus the field when it builds
	listH  float32 // the list's height without a search, kept through one
	typed  string  // the words said is for, or is being asked for
	askAt  time.Time
	cancel context.CancelFunc
	seq    int
	busy   bool              // typed and not yet answered
	said   map[string]string // chat id → the message with the words
	cut    bool              // not everything was read
	old    bool              // that computer's Alma can't search messages
	err    string
	// openQ is what the preview of openID finds when it opens.
	openID, openQ string
}

// stop drops the question in flight.
func (f *hdsArchSearch) stop() {
	if f.cancel != nil {
		f.cancel()
		f.cancel = nil
	}
	f.seq++
	f.askAt, f.busy = time.Time{}, false
}

// reset empties the field.
func (f *hdsArchSearch) reset() {
	f.stop()
	*f = hdsArchSearch{seq: f.seq, openID: f.openID, openQ: f.openQ}
}

// pause stops a search whose list closed; the same words are asked for
// again when it comes back.
func (f *hdsArchSearch) pause() {
	if f.busy {
		f.stop()
		f.typed = ""
	}
}

// hdsArchiveSearch follows the field: a new text is asked about in chats
// once the typing pauses.
func (a *App) hdsArchiveSearch(c *ui.Context, chats []herdr.ArchivedChat) {
	s := &a.hds.arch
	f := &s.find
	if q := strings.TrimSpace(f.q); q != f.typed {
		f.stop()
		f.typed, f.cut, f.old, f.err = q, false, false, ""
		if len([]rune(q)) < 2 {
			f.said = nil
		} else {
			f.said = palHitsStill(f.said, q)
			f.askAt, f.busy = c.Now().Add(palDebounce), true
		}
	}
	if f.askAt.IsZero() {
		return
	}
	if left := f.askAt.Sub(c.Now()); left > 0 {
		c.After(left)
		return
	}
	f.askAt = time.Time{}
	ids := make([]string, len(chats))
	for i := range chats {
		ids[i] = chats[i].ID
	}
	ctx, cancel := context.WithTimeout(a.ctxOrBg(), 20*time.Second)
	f.cancel = cancel
	st, q, seq := s.store, f.typed, f.seq
	go func() {
		defer cancel()
		said, cut, err := st.SearchArchive(ctx, q, ids)
		a.update(func() {
			if f.seq != seq {
				return
			}
			f.busy, f.said, f.cut = false, said, cut
			switch {
			case errors.Is(err, herdr.ErrNoArchiveSearch):
				f.old = true
			case err != nil:
				f.err, _ = uxSplitError(err.Error())
			}
		})
	}()
}

// has reports whether a chat is found: by its name, by its workspace where
// the list shows those, or by what was said in it.
func (f *hdsArchSearch) has(ch *herdr.ArchivedChat, workspaces bool) bool {
	if _, ok := f.said[ch.ID]; ok {
		return true
	}
	if workspaces {
		return hdsSearchMatch(f.typed, ch.Name(), ch.Workspace)
	}
	return hdsSearchMatch(f.typed, ch.Name())
}

// filter is the groups with only the found chats.
func (f *hdsArchSearch) filter(groups []hdsArchGroup, workspaces bool) []hdsArchGroup {
	if f.typed == "" {
		return groups
	}
	var out []hdsArchGroup
	for _, g := range groups {
		var in []herdr.ArchivedChat
		for i := range g.chats {
			if f.has(&g.chats[i], workspaces) {
				in = append(in, g.chats[i])
			}
		}
		if len(in) > 0 {
			out = append(out, hdsArchGroup{label: g.label, chats: in})
		}
	}
	return out
}

// hdsArchiveField is the search field over the list.
func (a *App) hdsArchiveField(c *ui.Context, p *theme.Palette) {
	f := &a.hds.arch.find
	ph := i18n.T("herdr.archive.search", "Search past chats")
	ui.Row(c.Key("arch-q")).FillWidth().Shrink(0).Height(28).Padding(0, 8.125).Gap(6.5).Radius(radiusMd).
		AlignItems(ui.Center).Background(p.Foreground.Alpha(.04)).Children(func() {
		ui.Icon(c, luSearch).Size(12, 12).Shrink(0).TextColor(p.MutedForeground)
		in := ui.TextInputBase(c.Key("q"), &f.q).PlainSelection().Placeholder(ph).PlaceholderColor(p.MutedForeground).Label(ph).
			TextColor(p.Foreground).FontSize(textSm).LineHeight(lhSm).
			Grow(1).MinWidth(0).Height(26).Padding(0).Background(ui.Transparent).BorderWidth(0)
		if f.focus {
			f.focus = false
			in.Focus()
		}
		in.OnTextKey(func(k ui.TextKey) bool {
			if k.Key == ui.KeyEscape && f.q != "" && !k.Composing() {
				f.q = ""
				return true
			}
			return false
		})
		if f.busy {
			hdcSpin(c, 11.375, p.MutedForeground)
		}
	})
}

// hdsArchiveNote says what a search could not read.
func (a *App) hdsArchiveNote(c *ui.Context, p *theme.Palette) {
	f := &a.hds.arch.find
	if f.typed == "" || f.busy {
		return
	}
	switch {
	case f.err != "":
		g4Xs(c, f.err, p.Destructive)
	case f.old:
		g4Xs(c, i18n.T("herdr.archive.searchOutdated", "Only names were searched. Update Alma on that computer to search what was said."), p.MutedForeground)
	case f.cut:
		g4Xs(c, i18n.T("herdr.archive.searchCut", "Not everything was read, so some chats may be missing."), p.MutedForeground)
	}
}

// hdsArchiveOpenHit opens a chat from the list, at the words when they were
// said in it. The chat's find bar looks for the words together.
func (a *App) hdsArchiveOpenHit(ch herdr.ArchivedChat) {
	f := &a.hds.arch.find
	f.openID, f.openQ = "", ""
	if said := f.said[ch.ID]; f.typed != "" && strings.Contains(hdsFold(said), hdsFold(f.typed)) {
		f.openID, f.openQ = ch.ID, f.typed
	}
	a.hdsArchiveOpenPreview(ch)
}

// hdsArchiveFindHit opens the find bar of a preview opened at a hit. It runs
// as the preview builds: hdcFindFrame closes a find with no chat drawn.
func (a *App) hdsArchiveFindHit(pv *hdsArchPreview) {
	f := &a.hds.arch.find
	if f.openQ == "" || f.openID != pv.id {
		return
	}
	q := f.openQ
	f.openID, f.openQ = "", ""
	a.ux48FindOn(hdcFindKey(pv.ps), q)
	pv.seek, pv.seekQ = hdsArchSeekPages, q
}

// hdsArchiveSeek reads earlier pages until the preview holds the words it
// was opened at. Without them it is a preview like any other, at its end.
func (a *App) hdsArchiveSeek(st *herdr.Store, pv *hdsArchPreview) {
	if pv.seek == 0 || pv.phase == "loading" || pv.loadingOlder {
		return
	}
	f := &a.find
	switch {
	case !f.open || f.thread != hdcFindKey(pv.ps) || strings.TrimSpace(f.query) != pv.seekQ || len(f.hits) > 0:
		pv.seek = 0
	case pv.hasOlder && pv.seek > 1:
		pv.seek--
		a.hdsArchivePreviewOlder(st)
	default:
		pv.seek = 0
		a.findClose()
	}
}
