package app

// Port of origin herdr/ChatView.tsx: an agent pane as a conversation, its
// transcript followed live, with what the agent is doing and the composer
// below.

import (
	"context"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/herdr"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

const (
	// hdcBottomSlack: within this of the end, the view follows new items.
	hdcBottomSlack = 60
	// hdcEchoAfter: how long a slash command has to show up in the
	// transcript before the chat shows it itself.
	hdcEchoAfter = 2500 * time.Millisecond
)

type (
	hdcRiseKey    struct{}
	hdcRiseStKey  struct{}
	hdcToBottomK  struct{}
	hdcArrivalKey struct{}
)

// hdcRise plays in once when first built: opacity 0 and y dy to rest over d.
func hdcRise(c *ui.Context, key any, dy float32, d time.Duration, animate bool, fn func()) ui.Element {
	e := ui.Column(c.Key(key)).Shrink(0)
	first := ui.Local(e, hdcRiseStKey{}, func() bool { return true })
	if *first {
		*first = false
		if animate {
			e.Jump(hdcRiseKey{}, 0)
		} else {
			e.Jump(hdcRiseKey{}, 1)
		}
	}
	v := e.AnimateWith(hdcRiseKey{}, 1, d, hdcEaseOut)
	if v < 1 {
		e.Opacity(v).Translate(0, dy*(1-v))
	}
	e.Children(fn)
	return e
}

func (a *App) hdcChatView(c *ui.Context, p *theme.Palette, s *hdcState, ps *hdcPaneSt, restart *hdcRestart) {
	sel := ps.sel
	pane := sel.Pane
	st := s.store.State()
	showScreen := func() { ps.mode = "screen" }

	// Claude Code keeps /status, /cost and /help out of the transcript: the
	// chat shows such a command itself, until the transcript has it.
	if k := pane.ID + "\x00" + pane.SessionID; ps.effects["echo-session"] == nil || ps.effects["echo-session"].dep != k {
		ps.echoes = nil
		ps.effects["echo-session"] = &hdcEffect{dep: k}
	}
	items := herdr.WithCommandEchoes(st.Items, st.Queued, ps.echoes)

	var subagents []herdr.ChatItem
	for i := range items {
		if hdcIsRunningSubagent(&items[i]) {
			subagents = append(subagents, items[i])
		}
	}
	if len(subagents) == 0 {
		ps.subShown = false
	}

	// Anything that may mean a transcript now exists, or moved on.
	rph := ""
	if restart != nil {
		rph = string(restart.Phase)
	}
	if k := pane.AgentStatus + "|" + pane.SessionID + "|" + strconv.Itoa(ps.sent) + "|" + rph; ps.restartPh != k {
		ps.restartPh = k
		s.store.Nudge()
	}
	lastID := ""
	if len(items) > 0 {
		lastID = items[len(items)-1].ID
	}
	if restart != nil {
		a.hdcAnchorRestart(sel, lastID)
	}

	a.hdcSuggestionEffect(sel, ps)
	a.hdcStatusEffect(sel, ps)
	a.hdcScreenAskEffect(sel, ps)
	a.hdcFailureEffect(sel, ps, items) // hdc_failure.go
	showsWorking := pane.AgentStatus == "working" || (ps.statusLine != nil && ps.statusLine.Live)
	activity := ""
	if ps.statusLine != nil {
		activity = ps.statusLine.Text
	} else {
		for i := len(items) - 1; i >= 0; i-- {
			if items[i].Kind == herdr.KindTool {
				if t := items[i].Tool; t != nil && !t.Done {
					activity = strings.TrimSpace(t.Name + " " + t.Summary)
				}
				break
			}
		}
	}
	var lastUser time.Time
	for i := len(items) - 1; i >= 0; i-- {
		if items[i].Kind == herdr.KindUser && !items[i].Queued {
			lastUser = items[i].Time
			break
		}
	}
	turnStart := lastUser
	if ps.statusLine != nil && ps.statusLine.ElapsedMs >= 0 && !ps.elapsedFrom.IsZero() {
		turnStart = ps.elapsedFrom
	}

	ps.citeItems = items // hdc_cite.go
	// Only the end of a long session is built (hdc_window.go); all is
	// everything loaded, for find, cites and the turns' ends.
	all := items
	wStart, wEnd := a.hdcWindow(c, ps, all)
	items = items[wStart:wEnd]
	hasOlder := st.HasOlder || wStart > 0
	groups := hdcStepGroups(items)
	isStep := hdcIsStep
	// A new session is another history: it appears, it does not rise.
	if st.Generation != ps.gen {
		ps.gen = st.Generation
		ps.known = map[string]bool{}
		ps.arrivedAt = map[string]time.Time{}
		ps.following = true
		ps.queuedSeen = false
	}
	lastKnown := -1
	for i, g := range groups {
		if ps.known[g[0].ID] {
			lastKnown = i
		}
	}
	hadKnown := len(ps.known) > 0
	now := time.Now()
	for i, g := range groups {
		id := g[0].ID
		if hadKnown && i > lastKnown && !ps.known[id] {
			ps.arrivedAt[id] = now
		}
		ps.known[id] = true
	}

	agent := pane.AgentName()
	phase := st.Phase
	agentHasWorked := pane.AgentStatus == "working" || pane.AgentStatus == "done" || pane.AgentStatus == "blocked"
	unavailable := ""
	if phase.Kind == "unavailable" {
		switch {
		case phase.Code == "transcript_not_found" && agentHasWorked:
			unavailable = i18n.T("herdr.chat.transcriptMissing", "Alma can't find this session's transcript on this computer, so the chat can't show it. It keeps looking; until then the screen view shows the conversation. (A Claude running over SSH or in a container keeps its transcript elsewhere.)")
		case phase.Code == "transcript_not_found":
			unavailable = i18n.T("herdr.chat.noTranscriptYet", "The agent hasn't written anything in this session yet.")
		case phase.Code == "remote_unavailable":
			unavailable = i18n.T("herdr.chat.remoteUnavailable", "Alma can't read {{name}}'s chat on the computer it runs on. Use the screen view instead.", "name", agent)
		case phase.Code == "no_agent_session" && pane.OpensAsChat() && agentHasWorked && pane.Agent == "claude":
			unavailable = i18n.T("herdr.chat.sessionUnknown", "Alma can't tell which Claude session this pane is in yet, so the chat can't show it. It keeps looking; until then the screen view shows the conversation.")
		case phase.Code == "no_agent_session" && pane.OpensAsChat():
			unavailable = i18n.T("herdr.chat.noTranscriptYet", "The agent hasn't written anything in this session yet.")
		case phase.Code == "unsupported_agent":
			unavailable = i18n.T("herdr.chat.unsupportedAgent", "Update Alma on your computer to read {{name}}'s chats here. Use the screen view until then.", "name", agent)
		default:
			unavailable = i18n.T("herdr.chat.noTranscript", "This pane's agent doesn't share a transcript. Use the screen view instead.")
		}
	}

	// Follow the end while the reader is there; keep their place when older
	// history is put above.
	sc := &ps.scroll
	// The end of what is built is not the end while the window stops short.
	near := sc.MaxY-sc.Y <= hdcBottomSlack && wEnd == len(all)
	if !sc.Scrolling() {
		ps.following = near
	}
	ps.atBottom = near
	first := ""
	if len(items) > 0 {
		first = items[0].ID
	}
	// An older page is put in a frame after it is measured out of sight,
	// moving the scroll by its height then, so nothing on screen jumps.
	hold, cut := hdcOlderHold(ps, groups, first)
	if an := ps.anchor; an != nil && hold == 0 && cut == 0 && ps.oldHold == 0 {
		switch {
		case an[1] < 0: // the page is in: MaxY is the new one
			sc.Y = -an[1] - 1 + (sc.MaxY - an[0])
			ps.anchor = nil
		case first != ps.firstID && ps.firstID != "":
			an[1] = -an[1] - 1
		case !st.LoadingOlder && !hasOlder:
			ps.anchor = nil
		}
	}
	ps.firstID = first
	sig := m2HdcSigOf(items) // m2: pin in the frame the content grows (m2_hdc_pin.go)
	// p2: origin's ResizeObserver watches the scroller's own box, not its
	// content, so a card opened in place (the steps line, a tool's body)
	// does not pull the view to the end; only new items (m2Sig) and the
	// viewport resizing (the composer growing) do.
	viewH := sc.Bounds(c).H
	if ps.following && ps.anchor == nil && (viewH != ps.d2PinMaxY || !ps.d2Pinned || sig != ps.m2Sig) {
		sc.Y = math.MaxFloat32
	}
	ps.d2PinMaxY, ps.d2Pinned = viewH, ps.following && ps.anchor == nil // p2: the viewport height
	ps.m2Sig = sig
	if sc.Y < 200 && sc.MaxY > 0 && hasOlder && !st.LoadingOlder && ps.anchor == nil {
		ps.anchor = &[2]float32{sc.MaxY, sc.Y}
		if !hdcWinOlder(ps, all) {
			s.store.LoadOlder()
		}
	}

	bar := ""
	switch {
	case restart != nil && restart.Phase != hdcRestartDone:
		bar = "restart"
	case pane.AgentStatus == "blocked" || ps.screenAsk:
		bar = "prompt"
	case showsWorking || len(subagents) > 0:
		bar = "working"
	}

	if bar == "prompt" {
		hdcPendingCalls(ps, herdr.PendingCalls(all))
	}

	anchored := restart
	if anchored != nil && (!anchored.Anchored || anchored.Finished.IsZero()) {
		anchored = nil
	}

	ps.imgNow = ps.imgNow[:0]
	// The turns' ends of what is built, from the start of its first turn:
	// over the whole session they joined every reply each frame.
	from := wStart
	for from > 0 && from < len(all) && (all[from].Kind != herdr.KindUser || all[from].Queued) {
		from--
	}
	ends := ux58Ends(all[from:wEnd], showsWorking && wEnd == len(all))
	a.hdcTurnKeys(c, ps) // hdc_turnjump.go
	inScroll := false    // the held older page is measured out of sight
	renderGroupEl := func(g []herdr.ChatItem) (el ui.Element) {
		id := g[0].ID
		_, arrived := ps.arrivedAt[id]
		if inScroll && g[0].Kind == herdr.KindUser {
			defer func() { hdcTurnSeen(ps, id, el) }()
		}
		return hdcRise(c, "g-"+id, 10, 320*time.Millisecond, arrived, func() {
			col := ui.Column(c).FillWidth().Gap(13)
			hov := col.Hovered()
			hdcCiteRow(c, p, ps, id, col) // hdc_cite.go: a cite's jump lands here
			col.Children(func() {
				if isStep(g[0]) {
					a.hdcStepsGroup(c.Key("steps"), p, ps, g)
				} else {
					a.hdcItemView(c.Key("item"), p, ps, &g[0], showScreen)
				}
				if e, ok := ends[id]; ok {
					var reply func()
					if it := &g[0]; it.Kind == herdr.KindAssistant {
						reply = func() { a.hdcCiteReply(s, ps, it) } // hdc_cite.go
					}
					// ux58_hdc_turn_footer.go, its "+N −M" and the files it shows from hdc_changed.go
					a.ux58Footer(c, p, id, e, hov, reply, func() { a.hdcChangedStat(c, p, ps, id, e.files) })
					a.hdcChangedCard(c, p, ps, id, e.files)
				}
				if anchored != nil {
					for _, it := range g {
						if it.ID == anchored.AfterItemID {
							hdcRestartLine(c, p, anchored)
							break
						}
					}
				}
			})
		})
	}
	renderGroup := func(g []herdr.ChatItem) { renderGroupEl(g) }

	// pl-3 pb-3: the conversation and the composer fill the pane.
	ui.Column(c.Key("hdc-chat")).Grow(1).MinHeight(0).FillWidth().Padding(0, 0, 9.75, 9.75).Children(func() {
		wrap := ui.Box(c.Key("hdc-scroll-wrap")).Grow(1).MinHeight(0).FillWidth().Children(func() {
			held, rest := groups[:hold], groups[hold:]
			if cut > 0 {
				held = groups[:hold+1]
			}
			hdcOlderMeasure(c, ps, held, renderGroup, hasOlder)
			ui.Scroll(c.Key("hdc-scroll")).TrackScroll(sc).Absolute().Left(0).Top(0).Right(0).Bottom(0).Children(func() {
				inScroll = true
				// p1: the page's leading (1.4, body's) for every item text without its own
				ui.Column(c.Key("hdc-rows")).FillWidth().Gap(18).Padding(19.5+a.hdcFindRoom(ps), 39, 19.5, 19.5).LineHeight(1.4).Children(func() {
					ps.olderShown = hasOlder || hold > 0 || cut > 0
					if ps.olderShown {
						b := ui.ButtonBase(c.Key("hdc-older")).Height(22.75).AlignSelf(ui.Center).AlignItems(ui.Center).
							Label(i18n.T("herdr.chat.loadEarlier", "Load earlier messages"))
						b.Children(func() {
							if st.LoadingOlder || hold > 0 || cut > 0 {
								hdcSpin(c, 11.375, p.MutedForeground)
							} else {
								fg := p.MutedForeground
								if b.Hovered() {
									fg = p.Foreground
								}
								ui.Text(c, i18n.T("herdr.chat.loadEarlier", "Load earlier messages")).FontSize(12).TextColor(fg)
							}
						})
						if b.Clicked() && ps.anchor == nil {
							ps.anchor = &[2]float32{sc.MaxY, sc.Y}
							if !hdcWinOlder(ps, all) {
								s.store.LoadOlder()
							}
						}
					}
					if phase.Kind == "loading" && len(items) == 0 {
						ui.Row(c.Key("hdc-loading")).Justify(ui.Center).Padding(52, 0, 0, 0).Children(func() {
							hdcSpin(c, 16.25, p.MutedForeground)
						})
					}
					if (unavailable != "" || phase.Kind == "failed") && len(items) == 0 {
						msg := unavailable
						if msg == "" {
							msg = phase.Message
						}
						ui.Column(c.Key("hdc-unavail")).AlignItems(ui.Center).Gap(6.5).Padding(52, 0, 0, 0).Children(func() {
							ui.Icon(c, hdcs3MessageSquareDashed).Size(19.5, 19.5).TextColor(p.MutedForeground.Alpha(.7))
							ui.Text(c, msg).FontSize(13).TextColor(p.MutedForeground).TextAlign(ui.Center).MaxWidth(340)
							if hdcOutlineBtn(c.Key("hdc-show-screen"), p, hdciSquareTerminal, i18n.T("herdr.pane.showScreen", "Show terminal")).
								Margin(3.25, 0, 0, 0).Clicked() {
								showScreen()
							}
						})
					}
					if cut > 0 {
						// The old first group, as it was, stands in for the
						// one it folded into until that is measured.
						ps.oldStandH = renderGroupEl(groups[hold][cut:]).LayoutBounds().H
						rest = groups[hold+1:]
					}
					hdcNewPlace(ps, items)
					for _, g := range rest {
						if hdcNewIn(ps, g) {
							hdcNewLine(c, p)
						}
						renderGroup(g)
					}
					if wEnd == len(all) {
						hdcFailureRow(c, p, ps.failure) // hdc_failure.go
						a.hdcQueuedStack(c, p, ps, st.Queued)
					}
				})
				a.hdcCiteTick(c, ps) // hdc_cite.go
			})
			a.hdcToBottom(c, p, ps)
			a.hdcFindBar(c, p, ps, all) // hdc_find.go
		})
		a.hdcQuoteBar(c, p, s, ps, wrap.Bounds()) // hdc_quote.go
		ui.Column(c.Key("hdc-bottom")).FillWidth().Shrink(0).PaddingEnd(8.125).Children(func() {
			a.hdcBarArea(c, p, s, ps, restart, bar, subagents, showsWorking, activity, turnStart, showScreen)
			a.hdcComposer(c, p, s, ps, st, showScreen)
			hdcSessionInfo(c, p, st.Settings, st.Home)
		})
	})
	ps.imgList = append(ps.imgList[:0], ps.imgNow...)
}

// hdcToBottom is the glass circle that takes the reader back to the end.
func (a *App) hdcToBottom(c *ui.Context, p *theme.Palette, ps *hdcPaneSt) {
	open := !ps.atBottom
	if !ps.toBottom.shown(open) {
		return
	}
	wrap := ui.Box(c.Key("hdc-to-bottom")).Absolute().Bottom(9.75).LeftPercent(50).Margin(0, 0, 0, -13)
	var v float32
	if open {
		v = ps.toBottom.progress(wrap, open, hdcEnterD, hdcEaseOut)
	} else {
		v = ps.toBottom.progress(wrap, open, hdcLeaveD, hdcEaseOut)
	}
	sc := .9 + .1*v
	wrap.Opacity(v).Scale(sc, sc).Translate(0, 6*(1-v))
	wrap.Children(func() {
		label := i18n.T("herdr.chat.toBottom", "Scroll to bottom")
		b := ui.ButtonBase(c.Key("btn")).Size(26, 26).Radius(13).Justify(ui.Center).AlignItems(ui.Center).Label(label).
			BackdropBlur(12).TransformOrigin(.5, .5)
		bg, hbg, fg, hfg, ring := p.Popover.Alpha(.9), p.Popover, p.MutedForeground, p.Foreground, p.Border.Alpha(.7)
		shadow := ui.RGBA(0, 0, 0, .12)
		if p.Dark {
			bg, hbg, fg, hfg, ring = p.Muted.Alpha(.9), p.Muted, p.Foreground.Alpha(.75), p.Foreground, p.Input.Alpha(.7)
			shadow = ui.RGBA(0, 0, 0, .45)
		}
		if b.Hovered() {
			bg, fg = hbg, hfg
		}
		b.Background(bg).Border(1, ring).Shadow(0, 2, 10, 0, shadow).Transition(colorFade(150 * time.Millisecond))
		k := b.AnimateWith(scaleKey{}, 1-.08*boolf(b.Pressed()), 150*time.Millisecond, twEaseOut)
		b.Scale(k, k)
		fg = fadeColor(b, fgKey{}, fg, 150*time.Millisecond)
		b.Children(func() { ui.Icon(c, hdcsArrowDown).Size(15, 15).TextColor(fg) })
		if b.Clicked() && open {
			ps.following = true
			ps.scroll.ScrollTo(0, math.MaxFloat32, ui.Animation{Duration: 320 * time.Millisecond, Ease: hdcEaseOut})
		}
	})
}

// hdcRestartLine is RestartLine: "Restarted · 14:02" across the chat.
func hdcRestartLine(c *ui.Context, p *theme.Palette, r *hdcRestart) {
	at := r.Finished
	if at.IsZero() {
		at = time.Now()
	}
	ui.Row(c.Key("hdc-restarted")).AlignItems(ui.Center).Gap(6.5).Padding(3.25, 0).Children(func() {
		ui.Box(c).Height(1).Grow(1).Background(p.Border)
		ui.Icon(c, hdciRotateCw).Size(9.75, 9.75).TextColor(p.MutedForeground)
		ui.Text(c, i18n.T("herdr.restart.line", "Restarted · {{time}}", "time", at.Format("15:04"))).FontSize(11.5).TextColor(p.MutedForeground)
		ui.Box(c).Height(1).Grow(1).Background(p.Border)
	})
}

// hdcOutlineBtn is Button variant="outline" size="sm" with an icon.
func hdcOutlineBtn(c *ui.Context, p *theme.Palette, icon *ui.SVG, label string) ui.Element {
	b := ui.ButtonBase(c).Height(26).Radius(radiusXl).Padding(0, 8.125).Gap(4.875).AlignItems(ui.Center).Label(label)
	border, bg := p.Border, p.Background
	if p.Dark {
		border, bg = p.Input, p.Input.Alpha(.3)
	}
	if b.Hovered() {
		bg = p.Muted
		if p.Dark {
			bg = p.Input.Alpha(.5)
		}
	}
	b.Border(1, border).Background(bg).Shadow(0, 1, 2, 0, ui.RGBA(0, 0, 0, .05)).Transition(colorFade(hoverDuration))
	b.Children(func() {
		if icon != nil {
			ui.Icon(c, icon).Size(11.375, 11.375).TextColor(p.Foreground)
		}
		ui.Text(c, label).FontSize(textSm).FontWeight(500).TextColor(p.Foreground)
	})
	return b
}

// ---- the background reads (useEffect + async loops) ----

// hdcSuggestionEffect: Claude Code thinks up its suggestion a moment after
// a turn ends: read the prompt line a few times then, and not while it works.
func (a *App) hdcSuggestionEffect(sel *hdcSel, ps *hdcPaneSt) {
	pane := sel.Pane
	dep := pane.ID + "|" + pane.Agent + "|" + pane.AgentStatus
	if pane.Agent != "claude" || pane.AgentStatus == "working" || pane.AgentStatus == "blocked" {
		ps.suggestion = ""
		ps.effect("suggestion", dep, func(context.Context) {})
		return
	}
	b, id := sel.Backend, pane.ID
	ps.effect("suggestion", dep, func(ctx context.Context) {
		for _, d := range []time.Duration{300, 1200, 2000, 4500} {
			if !hdcSleep(ctx, d*time.Millisecond) {
				return
			}
			screen, err := b.Screen(ctx, id, true)
			if ctx.Err() != nil {
				return
			}
			if err != nil {
				continue
			}
			next := herdr.ClaudeSuggestion(screen)
			a.update(func() {
				if ctx.Err() == nil {
					ps.suggestion = next
				}
			})
			if next != "" {
				return
			}
		}
	})
}

// hdcStatusEffect reads what the terminal says the agent is doing while it
// works (compacting, running hooks…), and for a moment after it stops.
func (a *App) hdcStatusEffect(sel *hdcSel, ps *hdcPaneSt) {
	pane := sel.Pane
	working := pane.AgentStatus == "working"
	dep := pane.ID + "|" + pane.Agent + "|" + pane.AgentStatus
	if !working {
		if e := ps.effects["status"]; e == nil || e.dep != dep {
			ps.statusLine = nil
		}
	}
	if !working && (pane.Agent != "claude" || pane.AgentStatus == "blocked") {
		ps.effect("status", dep, func(context.Context) {})
		return
	}
	b, id := sel.Backend, pane.ID
	ps.effect("status", dep, func(ctx context.Context) {
		since := time.Now()
		for ctx.Err() == nil {
			var next *herdr.StatusLine
			if screen, err := b.Screen(ctx, id, false); err == nil {
				next = herdr.AgentStatusLineOf(screen)
			}
			if ctx.Err() != nil {
				return
			}
			if !working && (next == nil || !next.Live) {
				next = nil
			}
			got := next
			a.update(func() {
				if ctx.Err() != nil {
					return
				}
				ps.statusLine = got
				if got != nil && got.ElapsedMs >= 0 {
					from := time.Now().Add(-time.Duration(got.ElapsedMs) * time.Millisecond)
					// Whole seconds on a 2s poll: move only when it really jumps.
					if ps.elapsedFrom.IsZero() || ps.elapsedFrom.Sub(from).Abs() >= 3*time.Second {
						ps.elapsedFrom = from
					}
				}
			})
			el := time.Since(since)
			if !working && ((next == nil && el > 2500*time.Millisecond) || el > time.Minute) {
				return
			}
			d := 600 * time.Millisecond
			switch {
			case working:
				d = 2 * time.Second
			case next != nil:
				d = time.Second
			}
			if !hdcSleep(ctx, d) {
				return
			}
		}
	})
}

// hdcEchoIfUnrecorded shows a Claude Code command that keeps out of the
// transcript (/status, /cost…) unless it shows up there in a moment.
func (a *App) hdcEchoIfUnrecorded(s *hdcState, ps *hdcPaneSt, message string) {
	pane := ps.sel.Pane
	name := pane.ClaudeLocalCommand(message)
	if name == "" {
		return
	}
	st := s.store.State()
	after := ""
	if n := len(st.Items); n > 0 {
		after = st.Items[n-1].ID
	}
	echo := herdr.LocalCommandEcho{
		ID: "local-command:" + strconv.FormatInt(time.Now().UnixMilli(), 10) + ":" + name, Name: name,
		Text: strings.TrimSpace(message), AfterID: after, CountAtSend: herdr.CommandCount(st.Items, st.Queued, name), Time: time.Now(),
	}
	store := s.store
	session := pane.ID + "\x00" + pane.SessionID
	time.AfterFunc(hdcEchoAfter, func() {
		a.update(func() {
			now := store.State()
			if herdr.CommandCount(now.Items, now.Queued, name) > echo.CountAtSend {
				return
			}
			// The pane moved to another session meanwhile (/resume): the
			// command is the old session's, and an echo placed in the new
			// one stayed below everything said there.
			if p := ps.sel.Pane; now.Generation != st.Generation || p.ID+"\x00"+p.SessionID != session {
				return
			}
			ps.echoes = append(ps.echoes, echo)
		})
	})
}
