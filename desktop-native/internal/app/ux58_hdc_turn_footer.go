package app

// ---- ux58: a herdr chat turn's footer ----
//
// T3Code ends an agent's reply with a copy button and when it was said,
// and the turn with how long it worked; Alma's own chat does the same. A
// herdr chat's text could only be selected by hand, its times weren't
// shown, and the stopwatch went with the working bar. Now the last reply
// of a finished turn carries "Worked for 4m 12s" and, on hover, Copy (the
// turn's whole reply) and the time; a sent message shows Copy and its
// time on hover too.

import (
	"strings"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/herdr"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// ux58End is a finished turn, at its last reply.
type ux58End struct {
	text   string           // the turn's replies, in order
	worked time.Duration    // from the message that started it to its last item
	at     time.Time        // the last reply's time
	files  []hdcChangedFile // what the turn changed (hdc_changed.go)
}

// ux58Ends maps the last reply of each finished turn to the turn. The turn
// still going (working) has none yet.
func ux58Ends(items []herdr.ChatItem, working bool) map[string]ux58End {
	ends := map[string]ux58End{}
	var start, last time.Time
	var texts []string
	lastID := ""
	var lastAt time.Time
	var chg hdcChanges
	flush := func() {
		if lastID != "" {
			e := ux58End{text: strings.Join(texts, "\n\n"), at: lastAt, files: chg.files}
			if !start.IsZero() && last.After(start) {
				e.worked = last.Sub(start)
			}
			ends[lastID] = e
		}
		texts, lastID, chg = nil, "", hdcChanges{}
	}
	for i := range items {
		it := &items[i]
		if it.Kind == herdr.KindUser && !it.Queued {
			flush()
			start, last = it.Time, time.Time{}
			continue
		}
		if !it.Time.IsZero() {
			last = it.Time
		}
		if it.Kind == herdr.KindTool {
			chg.add(it.Tool)
		}
		if it.Kind == herdr.KindAssistant && strings.TrimSpace(it.Text) != "" {
			texts = append(texts, it.Text)
			lastID, lastAt = it.ID, it.Time
		}
	}
	if !working {
		flush()
	}
	return ends
}

// ux58Copy is the copy button: a check and green for a moment once it has.
func (a *App) ux58Copy(c *ui.Context, p *theme.Palette, key, text string) {
	btn := ghostIcon{w: iconBtn, radius: radiusXl, icon: 9.8, fg: p.MutedForeground, hoverBg: p.Muted.Alpha(.5), dur: 200 * time.Millisecond}
	icon := luCopy
	if a.ux21Copied(c, key) {
		btn.fg, btn.scale, icon = ui.Hex("#16a34a"), 1.1, luCheck
		if p.Dark {
			btn.fg = ui.Hex("#4ade80")
		}
	}
	if btn.build(c.Key(key), p, icon, i18n.T("chat.messageMenu.copy", "Copy")).Clicked() {
		a.ux21Copy(c, key, text)
	}
}

// ux58Time is a message's time, the full date on hover.
func ux58Time(c *ui.Context, p *theme.Palette, t time.Time) {
	if t.IsZero() {
		return
	}
	at := t.UTC().Format(time.RFC3339Nano)
	ui.MarkBlock(ui.Text(c, clockTime(at)).FontSize(textXs).LineHeight(lhXs).TextColor(p.MutedForeground).Tooltip(fxSentAtFull(at)), true)
}

// ux58Footer is the line under a finished turn's last reply.
// reply, when set, is Reply among the hover actions (hdc_cite.go);
// changes, the turn's "+N −M" after Worked for (hdc_changed.go).
func (a *App) ux58Footer(c *ui.Context, p *theme.Palette, id string, e ux58End, hovered bool, reply, changes func()) {
	// The lasting part, Worked for, comes first: Copy and the time fade in
	// after it on hover, so nothing sits behind an empty gap or moves.
	ui.Row(c.Key("ux58-foot")).Height(iconBtn).Gap(3.25).AlignItems(ui.Center).Margin(-6.5, 0, 0, 0).Children(func() {
		if e.worked >= 10*time.Second {
			ui.Row(c.Key("worked")).Gap(4.875).AlignItems(ui.Center).Children(func() {
				ui.Icon(c, msgIcActivity).Size(11.375, 11.375).TextColor(p.MutedForeground)
				ui.Text(c, i18n.T("chat.workedFor", "Worked for {{duration}}", "duration", fmtElapsed(int64(e.worked.Round(time.Second)/time.Second)))).
					FontSize(textXs).LineHeight(lhXs).TextColor(p.MutedForeground)
			})
		}
		if changes != nil {
			changes()
		}
		acts := ui.Row(c.Key("acts")).Gap(3.25).AlignItems(ui.Center)
		if e.worked >= 10*time.Second || len(e.files) > 0 {
			acts.MarginStart(6.5)
		}
		toolbarFade(acts, hovered || a.ux21Copied(c, "ux58:"+id))
		acts.Children(func() {
			ux58Time(c, p, e.at)
			a.ux58Copy(c, p, "ux58:"+id, e.text)
			if reply != nil {
				btn := ghostIcon{w: iconBtn, radius: radiusXl, icon: 9.8, fg: p.MutedForeground, hoverBg: p.Muted.Alpha(.5)}
				if btn.build(c.Key("ux58-reply"), p, n3aIcReply, i18n.T("chat.reply.action", "Reply")).Clicked() {
					reply()
				}
			}
		})
	})
}

// ux58UserActs is a sent message's Copy and time, on hover, under it.
func (a *App) ux58UserActs(c *ui.Context, p *theme.Palette, it *herdr.ChatItem, hovered bool) {
	key := "ux58u:" + it.ID
	row := ui.Row(c.Key("ux58-user")).Height(iconBtn).Gap(3.25).AlignItems(ui.Center).Margin(-1.625, -3.25, 0, 0)
	toolbarFade(row, hovered || a.ux21Copied(c, key))
	row.Children(func() {
		ux58Time(c, p, it.Time)
		a.ux58Copy(c, p, key, hdcDisplayQueued(it.Text))
	})
}
