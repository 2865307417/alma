package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"math"
	"strconv"
	"strings"

	"github.com/egoist/mygo/ui"
	xdraw "golang.org/x/image/draw"
	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/gobold"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"
	"golang.org/x/image/vector"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// Annotate & Edit (LightboxWindow's annotate overlay + ImageAnnotator):
// boxes, circles, strokes and arrows in normalized image coordinates,
// each with a numbered badge and a "what to change here?" note; Apply
// flattens them onto the image, uploads it and sends the edit request to
// the image's thread.

var gwAnnoColors = []string{"#ef4444", "#f59e0b", "#84cc16", "#06b6d4", "#d946ef", "#ffffff"}

const gwAnnoCanvasCap = 2200

type gwRegion struct {
	id    int
	index int
	tool  string // rect, ellipse, brush, arrow
	color string
	pts   [][2]float32 // a, b; brush: every point
	label string
}

type gwAnno struct {
	url      string
	herdr    bool    // marking a herdr chat's image (hdcLbChat)
	cw, ch   float32 // the canvas: the image, capped at 2200
	tool     string
	color    string
	regions  []*gwRegion
	redo     []*gwRegion
	drawing  *gwRegion
	sel      int
	moving   bool
	last     [2]float32
	nextID   int
	note     string
	applying bool
	blur     bool
	err      string
}

func gwNewAnno(u string, pic *gwPic) *gwAnno {
	w, h := pic.w, pic.h
	if s := float32(gwAnnoCanvasCap) / max(w, h, 1); s < 1 {
		w, h = float32(math.Round(float64(w*s))), float32(math.Round(float64(h*s)))
	}
	return &gwAnno{url: u, cw: max(w, 1), ch: max(h, 1), tool: "brush", color: gwAnnoColors[0]}
}

// stroke and badge are lineWidth and the badge radius in canvas pixels.
func (an *gwAnno) stroke() float32 {
	return max(2, float32(math.Round(float64(min(an.cw, an.ch)*0.006))))
}

func (an *gwAnno) badge() float32 {
	return max(10, float32(math.Round(float64(min(an.cw, an.ch)*0.022))))
}

func (an *gwAnno) renumber() {
	for i, r := range an.regions {
		r.index = i + 1
	}
}

func (an *gwAnno) labeled() int {
	n := 0
	for _, r := range an.regions {
		if strings.TrimSpace(r.label) != "" {
			n++
		}
	}
	return n
}

func (r *gwRegion) bbox() (x0, y0, x1, y1 float32) {
	x0, y0, x1, y1 = 1, 1, 0, 0
	for _, p := range r.pts {
		x0, y0 = min(x0, p[0]), min(y0, p[1])
		x1, y1 = max(x1, p[0]), max(y1, p[1])
	}
	return
}

// anchor is the badge's spot: a stroke's first point, an arrow's tail, a
// shape's top-left corner.
func (r *gwRegion) anchor() [2]float32 {
	if r.tool == "brush" || r.tool == "arrow" {
		return r.pts[0]
	}
	x0, y0, _, _ := r.bbox()
	return [2]float32{x0, y0}
}

func (an *gwAnno) hit(pt [2]float32) *gwRegion {
	const pad = 0.015
	for i := len(an.regions) - 1; i >= 0; i-- {
		x0, y0, x1, y1 := an.regions[i].bbox()
		if pt[0] >= x0-pad && pt[0] <= x1+pad && pt[1] >= y0-pad && pt[1] <= y1+pad {
			return an.regions[i]
		}
	}
	return nil
}

func (an *gwAnno) remove(id int) {
	for i, r := range an.regions {
		if r.id == id {
			// removeRegion: no redo step, the chip's X is not an undo.
			an.regions = append(an.regions[:i], an.regions[i+1:]...)
			break
		}
	}
	if an.sel == id {
		an.sel = 0
	}
	an.renumber()
}

func (an *gwAnno) undo() {
	if n := len(an.regions); n > 0 {
		an.redo = append(an.redo, an.regions[n-1])
		an.regions = an.regions[:n-1]
		an.sel = 0
		an.renumber()
	}
}

func (an *gwAnno) redoOne() {
	if n := len(an.redo); n > 0 {
		an.regions = append(an.regions, an.redo[n-1])
		an.redo = an.redo[:n-1]
		an.renumber()
	}
}

func (an *gwAnno) clear() {
	for i := len(an.regions) - 1; i >= 0; i-- {
		an.redo = append(an.redo, an.regions[i])
	}
	an.regions = nil
	an.sel = 0
}

func gwClamp01(v float32) float32 { return min(max(v, 0), 1) }

// pointer is the canvas's pointer handling, in normalized coordinates.
func (an *gwAnno) pointer(ev ui.InputEvent, w, h float32) bool {
	if w <= 0 || h <= 0 {
		return false
	}
	pt := [2]float32{gwClamp01(ev.X / w), gwClamp01(ev.Y / h)}
	switch ev.Kind {
	case ui.InputPointerDown:
		if ev.Button != 0 {
			return false
		}
		an.blur = true
		if an.tool == "select" {
			an.sel = 0
			if r := an.hit(pt); r != nil {
				an.sel, an.moving, an.last = r.id, true, pt
			}
			return true
		}
		an.nextID++
		r := &gwRegion{id: an.nextID, tool: an.tool, color: an.color, pts: [][2]float32{pt}}
		if an.tool != "brush" {
			r.pts = append(r.pts, pt)
		}
		an.drawing = r
		return true
	case ui.InputPointerMove:
		if an.moving {
			for _, r := range an.regions {
				if r.id != an.sel {
					continue
				}
				x0, y0, x1, y1 := r.bbox()
				dx := min(max(pt[0]-an.last[0], -x0), 1-x1)
				dy := min(max(pt[1]-an.last[1], -y0), 1-y1)
				for i := range r.pts {
					r.pts[i][0] += dx
					r.pts[i][1] += dy
				}
			}
			an.last = pt
			return true
		}
		if r := an.drawing; r != nil {
			if r.tool == "brush" {
				l := r.pts[len(r.pts)-1]
				if math.Hypot(float64(pt[0]-l[0]), float64(pt[1]-l[1])) > 0.002 {
					r.pts = append(r.pts, pt)
				}
			} else {
				r.pts[1] = pt
			}
			return true
		}
	case ui.InputPointerUp:
		an.moving = false
		if r := an.drawing; r != nil {
			an.drawing = nil
			x0, y0, x1, y1 := r.bbox()
			tiny := r.tool != "brush" && x1-x0 < 0.01 && y1-y0 < 0.01
			if tiny || (r.tool == "brush" && len(r.pts) < 2) {
				return true
			}
			an.regions = append(an.regions, r)
			an.redo = nil
			an.renumber()
			an.blur = false
			return true
		}
	}
	return false
}

func (a *App) gwAnnotateView(c *ui.Context, p *theme.Palette, lb *gwLb, cur *api.GwImage) {
	an := lb.anno
	an.herdr = false         // fb1_annotate.go: the lightbox keeps its own words and ⌘↵
	hdLb := a.hdcLbChat(cur) // a herdr chat's image: herdr.annotate.add
	white := ui.RGB(255, 255, 255)
	pic := a.gwFull(an.url)
	root := ui.Column(c.Key("gw-anno")).Fill().Background(ui.RGBA(0, 0, 0, 0.95))
	if root.OverlayShortcut(0, ui.KeyEscape) {
		if an.sel != 0 {
			an.sel = 0
		} else if lb.annoDirect {
			// Opened straight into Annotate & Edit: Esc closes, one step.
			gwLbClose(a)
			return
		} else {
			lb.annotate = false
			lb.anno = nil
			return
		}
	}
	// Typing in a note (a chip's or the overall one) keeps its keys:
	// Backspace deletes a character, not the selected mark, and ⌘Z undoes
	// the typing, not the last mark.
	if !c.TextFocused() {
		if an.sel != 0 && (root.OverlayShortcut(0, ui.KeyBackspace) || root.OverlayShortcut(0, ui.KeyDelete)) {
			an.remove(an.sel)
		}
		if root.OverlayShortcut(ui.Cmd, ui.KeyZ) {
			an.undo()
		}
		if root.OverlayShortcut(ui.Cmd|ui.Shift, ui.KeyZ) {
			an.redoOne()
		}
	}
	labeled := an.labeled()
	canApply := !an.applying && (labeled > 0 || strings.TrimSpace(an.note) != "")
	apply := func() {
		if canApply {
			a.gwAnnoApply(lb, cur, pic)
		}
	}
	root.Children(func() {
		// Toolbar: px-4 py-2 bg-black/60, the drag region.
		ui.Row(c.Key("gw-anno-bar")).Padding(6.5, 13).Gap(6.5).Background(ui.RGBA(0, 0, 0, 0.6)).AlignItems(ui.Center).Shrink(0).FillWidth().DragWindow().Children(func() {
			tools := []struct {
				tool, label string
				icon        *ui.SVG
			}{
				{"select", i18n.T("chat.imageAnnotate.tool.select", "Select"), gwiMousePointer2},
				{"rect", i18n.T("chat.imageAnnotate.tool.rect", "Box"), gwiSquare},
				{"ellipse", i18n.T("chat.imageAnnotate.tool.ellipse", "Circle"), gwiCircle},
				{"brush", i18n.T("chat.imageAnnotate.tool.brush", "Draw"), gwiPencil},
				{"arrow", i18n.T("chat.imageAnnotate.tool.arrow", "Arrow"), gwiArrowUpRight},
			}
			for _, t := range tools {
				if gwAnnoTool(c.Key("t-"+t.tool), t.icon, t.label, an.tool == t.tool, false) {
					an.tool = t.tool
					if t.tool != "select" {
						an.sel = 0
					}
				}
			}
			ui.Box(c).Size(1, 16.25).Margin(0, 3.25).Background(white.Alpha(0.2)).Shrink(0)
			for _, col := range gwAnnoColors {
				b := ui.ButtonBase(c.Key("c-"+col)).Size(19.5, 19.5).Radius(9.75).Background(ui.Hex(col)).Label(i18n.T("chat.imageAnnotate.color", "Color")).Shrink(0)
				bc, s := white.Alpha(0.3), float32(1)
				if an.color == col {
					bc, s = white, 1.1
				}
				b.Border(2, bc).TransformOrigin(0.5, 0.5)
				if s != 1 {
					b.Scale(s, s)
				}
				if b.Clicked() {
					an.color = col
					if an.sel != 0 {
						for _, r := range an.regions {
							if r.id == an.sel {
								r.color = col
							}
						}
					}
				}
			}
			ui.Box(c).Size(1, 16.25).Margin(0, 3.25).Background(white.Alpha(0.2)).Shrink(0)
			if gwAnnoTool(c.Key("undo"), gwiUndo2, i18n.T("chat.imageAnnotate.undo", "Undo"), false, len(an.regions) == 0) {
				an.undo()
			}
			if gwAnnoTool(c.Key("redo"), gwiRedo2, i18n.T("chat.imageAnnotate.redo", "Redo"), false, len(an.redo) == 0) {
				an.redoOne()
			}
			if gwAnnoTool(c.Key("clear"), gwiTrash2, i18n.T("chat.imageAnnotate.clearAll", "Clear all"), false, len(an.regions) == 0) {
				an.clear()
			}
			ui.Spacer(c)
			if gwLbTextButton(c.Key("exit"), gwiX, i18n.T("chat.imageAnnotate.exit", "Exit"), i18n.T("chat.imageAnnotate.exit", "Exit")) {
				lb.annotate = false
				lb.anno = nil
			}
		})
		// The canvas: p-4, the image contained.
		area := ui.Box(c.Key("gw-anno-area")).Grow(1).MinHeight(0).FillWidth().Padding(13).Justify(ui.Center).AlignItems(ui.Center)
		ab := area.LayoutBounds()
		area.Children(func() {
			if pic == nil || pic.src == nil {
				gwBorderSpinner(c, 26, white)
				return
			}
			maxW, maxH := ab.W-26, ab.H-26
			if maxW <= 0 || maxH <= 0 {
				return
			}
			s := min(maxW/an.cw, maxH/an.ch)
			dw, dh := an.cw*s, an.ch*s
			cv := ui.Box(c.Key("gw-anno-canvas")).Size(dw, dh).Shrink(0).Focusable()
			if an.blur {
				an.blur = false
				cv.Focus()
			}
			cursor := ui.CursorCrosshair
			if an.tool == "select" {
				cursor = ui.CursorDefault
			}
			cv.Cursor(cursor)
			cv.HandleInput(func(ev ui.InputEvent) bool { return an.pointer(ev, dw, dh) })
			cv.Draw(func(pt *ui.Painter, r ui.Rect) {
				pt.Image(pic.src, r, ui.Contain)
				k := r.W / an.cw
				// The selection box goes under the marks: drawn over them, its
				// edge crossed the badge sitting on it, a white bar beside the
				// number that read as a text caret ("▌1").
				for _, rg := range an.regions {
					if rg.id != an.sel {
						continue
					}
					x0, y0, x1, y1 := rg.bbox()
					bw := max(2, an.badge()*0.18) * k
					pad := max(6, an.badge()*0.5) * k
					pt.StrokeDashed(ui.Rect{X: r.X + x0*r.W - pad, Y: r.Y + y0*r.H - pad, W: (x1-x0)*r.W + 2*pad, H: (y1-y0)*r.H + 2*pad}, white.Alpha(0.95), 0, bw)
				}
				for _, rg := range an.regions {
					gwPaintRegion(pt, r, an, rg, k, true)
				}
				if an.drawing != nil {
					gwPaintRegion(pt, r, an, an.drawing, k, false)
				}
			})
			cv.Children(func() {
				for _, rg := range an.regions {
					a.gwAnnoChip(c, an, rg, dw, dh)
				}
				if len(an.regions) == 0 && an.drawing == nil {
					ui.Box(c).Absolute().Left(0).Right(0).Bottom(9.75).AlignItems(ui.Center).PassThrough().Children(func() {
						ui.Box(c).Radius(999).Background(ui.RGBA(0, 0, 0, 0.55)).BackdropBlur(8).Padding(4.875, 11.375).Children(func() {
							ui.Text(c, gwAnnoT(an, "herdr.annotate.hint", "Draw on the image where you mean, then say what each spot is about", "chat.imageAnnotate.canvasHint", "Draw the spots to change — a note box appears at each; write what to change.")).
								FontSize(textXs).LineHeight(lhXs).TextColor(white.Alpha(0.7))
						})
					})
				}
			})
		})
		// The action bar: px-4 py-3 bg-black/70.
		ui.Row(c.Key("gw-anno-act")).Padding(9.75, 13).Gap(9.75).Background(ui.RGBA(0, 0, 0, 0.7)).AlignItems(ui.Center).Shrink(0).FillWidth().Children(func() {
			in := ui.TextInputBase(c.Key("note"), &an.note).Grow(1).MinWidth(0).Height(32.5).Radius(8.125).
				Background(white.Alpha(0.08)).Border(1, white.Alpha(0.1)).Padding(0, 9.75).
				FontSize(textSm).LineHeight(lhSm).TextColor(white).
				Placeholder(gwAnnoT(an, "herdr.annotate.notePlaceholder", "Anything else to say (optional)", "chat.imageAnnotate.overallNotePlaceholder", "Overall note (optional): style / lighting / keep unchanged…")).
				PlaceholderColor(white.Alpha(0.4)).Label(i18n.T("chat.imageAnnotate.overallNotePlaceholder", "Overall note"))
			if in.Focused() {
				in.BorderColor(white.Alpha(0.25))
			}
			in.OnTextKey(func(k ui.TextKey) bool {
				if k.Key == ui.KeyEnter && (k.Mods&ui.Cmd != 0 || k.Mods&ui.Ctrl != 0 || an.herdr && !k.Composing()) {
					apply()
					return true
				}
				return false
			})
			title := strings.Replace(i18n.T("chat.imageAnnotate.applyShortcut", "⌘↵"), "⌘", ux3Mod(), 1) // Ctrl+↵ off macOS
			if !canApply && !an.applying {
				title = i18n.T("chat.imageAnnotate.applyDisabledHint", "Mark a spot and describe it first")
			}
			b := ui.ButtonBase(c.Key("apply")).Height(32.5).Padding(0, 13).Gap(6.5).Radius(radiusMd).AlignItems(ui.Center).
				Background(white).Label(title).Shrink(0).Disabled(!canApply)
			if !canApply {
				b.Opacity(0.5)
			} else if b.Hovered() {
				b.Background(white.Alpha(0.9))
			}
			if b.Clicked() {
				apply()
			}
			black := ui.RGB(0, 0, 0)
			b.Children(func() {
				if an.applying {
					gwBorderSpinner(c, 13, black)
				} else {
					ui.Icon(c, gwiWand2).Size(13, 13).TextColor(black)
				}
				lbl := fb1LbApplyLabel(hdLb) // fb1_annotate.go
				if labeled > 0 {
					lbl += " (" + strconv.Itoa(labeled) + ")"
				}
				ui.Text(c, lbl).FontSize(textSm).LineHeight(lhSm).FontWeight(500).TextColor(black).NoWrap()
			})
		})
		if an.err != "" {
			ui.Row(c).Padding(0, 13, 6.5, 13).Background(ui.RGBA(0, 0, 0, 0.7)).FillWidth().Children(func() {
				ui.Text(c, an.err).FontSize(textXs).LineHeight(lhXs).TextColor(p.Destructive)
			})
		}
	})
}

// gwAnnoTool is a 32px rounded-md toolbar button; active is bg-white/90
// text-black, disabled opacity-30.
func gwAnnoTool(c *ui.Context, icon *ui.SVG, label string, active, disabled bool) bool {
	white := ui.RGB(255, 255, 255)
	b := ui.ButtonBase(c).Size(26, 26).Radius(radiusMd).Justify(ui.Center).AlignItems(ui.Center).Label(label).Shrink(0).Disabled(disabled)
	fg := white.Alpha(0.8)
	switch {
	case active:
		b.Background(white.Alpha(0.9))
		fg = ui.RGB(0, 0, 0)
	case disabled:
		b.Opacity(0.3)
	case b.Hovered():
		b.Background(white.Alpha(0.1))
		fg = white
	}
	b.Transition(colorFade(hoverDuration))
	b.Children(func() { ui.Icon(c, icon).Size(14.625, 14.625).TextColor(fg) })
	return b.Clicked() && !disabled
}

// gwAnnoChip is a region's note: under its box (over it near the bottom
// edge), the number, the input and, on hover, the remove button.
func (a *App) gwAnnoChip(c *ui.Context, an *gwAnno, rg *gwRegion, dw, dh float32) {
	white := ui.RGB(255, 255, 255)
	col := ui.Hex(rg.color)
	x0, y0, _, y1 := rg.bbox()
	const chipH = 28
	x := min(max(x0*dw, 0), max(dw-60, 0)) // lz_annotate.go: content-sized, as Electron clamps
	y := y1*dh + 8
	if y1 >= 0.84 {
		y = y0*dh - 8 - chipH
	}
	chip := ui.Row(c.Key([2]any{"chip", rg.id})).Absolute().Left(x).Top(y).Height(chipH).Padding(0, 4, 0, 4).Gap(6).AlignItems(ui.Center).
		Radius(999).Background(ui.RGBA(10, 10, 12, 0.72)).Border(1, col).BackdropBlur(12)
	lzAnnoChip(chip, dw) // lz_annotate.go
	// The chip sits inside the canvas, whose handler takes every press to
	// start a mark (and focuses the canvas): one on the chip would never
	// reach its input, which could then not be clicked into to type. The
	// chip's own handler takes nothing, so a press on it goes to the
	// input or the remove button as it would anywhere else.
	chip.HandleInput(func(ui.InputEvent) bool { return false })
	hover := chip.Hovered()
	chip.Children(func() {
		ui.Box(c).Size(20, 20).Radius(10).Background(col).Justify(ui.Center).AlignItems(ui.Center).Shrink(0).Children(func() {
			ui.Text(c, strconv.Itoa(rg.index)).FontSize(11).FontWeight(700).TextColor(gwOnColor(rg.color))
		})
		in := ui.TextInputBase(c.Key("in"), &rg.label).Width(176).Height(20).FontSize(13).TextColor(white).
			MaxWidth(lzAnnoInputMax(c)).MinWidth(0).Shrink(1). // lz_annotate.go: max-w-[40vw]
			Placeholder(gwAnnoT(an, "herdr.annotate.regionPlaceholder", "What about this spot?", "chat.imageAnnotate.regionPlaceholder", "What to change here?")).PlaceholderColor(white.Alpha(0.45)).
			Label(gwAnnoT(an, "herdr.annotate.regionPlaceholder", "What about this spot?", "chat.imageAnnotate.regionPlaceholder", "What to change here?")).AutoFocus()
		in.OnTextKey(func(k ui.TextKey) bool {
			if (k.Key == ui.KeyEnter || k.Key == ui.KeyEscape) && k.Mods == 0 {
				an.blur = true
				return true
			}
			return false
		})
		rm := ui.ButtonBase(c.Key("rm")).Size(18, 18).Radius(9).Justify(ui.Center).AlignItems(ui.Center).
			Label(i18n.T("chat.imageAnnotate.removeRegion", "Remove this region")).Shrink(0)
		if !hover {
			rm.Opacity(0)
		} else if rm.Hovered() {
			rm.Background(white.Alpha(0.15))
		}
		if rm.Clicked() {
			an.remove(rg.id)
		}
		rm.Children(func() { ui.Icon(c, gwiX).Size(11, 11).TextColor(white.Alpha(0.8)) })
	})
}

// gwOnColor is the badge digit's colour: #111 on light colours.
func gwOnColor(hex string) ui.Color {
	if gwLuma(hex) > 160 {
		return ui.Hex("#111111")
	}
	return ui.RGB(255, 255, 255)
}

func gwLuma(hex string) float64 {
	r, g, b := gwRGB(hex)
	return 0.299*float64(r) + 0.587*float64(g) + 0.114*float64(b)
}

func gwRGB(hex string) (r, g, b uint8) {
	h := strings.TrimPrefix(hex, "#")
	if len(h) != 6 {
		return 255, 255, 255
	}
	v, _ := strconv.ParseUint(h, 16, 32)
	return uint8(v >> 16), uint8(v >> 8), uint8(v)
}

// gwPaintRegion draws a region on screen: k is screen pixels per canvas
// pixel.
func gwPaintRegion(pt *ui.Painter, r ui.Rect, an *gwAnno, rg *gwRegion, k float32, badge bool) {
	col := ui.Hex(rg.color)
	sw := an.stroke() * k
	at := func(p [2]float32) (float32, float32) { return r.X + p[0]*r.W, r.Y + p[1]*r.H }
	var path ui.Path
	switch rg.tool {
	case "rect":
		x0, y0, x1, y1 := rg.bbox()
		lzAnnoRect(pt, ui.Rect{X: r.X + x0*r.W, Y: r.Y + y0*r.H, W: (x1 - x0) * r.W, H: (y1 - y0) * r.H}, col, sw) // lz_annotate.go
	case "ellipse":
		x0, y0, x1, y1 := rg.bbox()
		gwEllipse(&path, r.X+(x0+x1)/2*r.W, r.Y+(y0+y1)/2*r.H, (x1-x0)/2*r.W, (y1-y0)/2*r.H)
		pt.StrokePath(&path, sw, col)
	case "brush":
		for i, p := range rg.pts {
			x, y := at(p)
			if i == 0 {
				path.MoveTo(x, y)
			} else {
				path.LineTo(x, y)
			}
		}
		pt.StrokePath(&path, sw, col)
	case "arrow":
		ax, ay := at(rg.pts[0])
		bx, by := at(rg.pts[1])
		path.MoveTo(ax, ay).LineTo(bx, by)
		pt.StrokePath(&path, sw, col)
		var head ui.Path
		for i, q := range gwArrowHead(ax, ay, bx, by, max(sw*3.5, 10*k)) {
			if i == 0 {
				head.MoveTo(q[0], q[1])
			} else {
				head.LineTo(q[0], q[1])
			}
		}
		head.Close()
		pt.FillPath(&head, col)
	}
	if !badge || rg.index == 0 {
		return
	}
	br := an.badge()
	an0 := rg.anchor()
	cx := min(max(an0[0]*an.cw, br), an.cw-br)*k + r.X
	cy := min(max(an0[1]*an.ch, br), an.ch-br)*k + r.Y
	var c ui.Path
	c.Circle(cx, cy, br*k)
	pt.FillPath(&c, col)
	pt.StrokePath(&c, max(2, br*0.12)*k, ui.RGBA(0, 0, 0, 0.35))
	sp := ui.Span{Text: strconv.Itoa(rg.index), Size: float32(math.Round(float64(br*1.25))) * k, Weight: 700, Color: gwOnColor(rg.color)}
	w, h := pt.MeasureText(0, sp)
	pt.RichText(cx-w/2, cy-h/2+lzAnnoBadgeDY(br*k), w+1, sp) // lz_annotate.go
}

// gwArrowHead is the arrow's filled head at b: ±30° from the shaft.
func gwArrowHead(ax, ay, bx, by, size float32) [][2]float32 {
	ang := math.Atan2(float64(by-ay), float64(bx-ax))
	pts := [][2]float32{{bx, by}}
	for _, d := range []float64{-math.Pi / 6, math.Pi / 6} {
		pts = append(pts, [2]float32{bx - size*float32(math.Cos(ang+d)), by - size*float32(math.Sin(ang+d))})
	}
	return pts
}

// gwEllipse adds an ellipse of four cubic beziers.
func gwEllipse(p *ui.Path, cx, cy, rx, ry float32) {
	const k = 0.5522847
	p.MoveTo(cx+rx, cy)
	p.CubeTo(cx+rx, cy+ry*k, cx+rx*k, cy+ry, cx, cy+ry)
	p.CubeTo(cx-rx*k, cy+ry, cx-rx, cy+ry*k, cx-rx, cy)
	p.CubeTo(cx-rx, cy-ry*k, cx-rx*k, cy-ry, cx, cy-ry)
	p.CubeTo(cx+rx*k, cy-ry, cx+rx, cy-ry*k, cx+rx, cy)
	p.Close()
}

// gwArc adds a circular arc from start to end degrees (clockwise, 0 at
// three o'clock) as cubic beziers of at most 90° each.
func gwArc(p *ui.Path, cx, cy, r float32, start, end float64) {
	rad := func(d float64) float64 { return d * math.Pi / 180 }
	a0 := rad(start)
	p.MoveTo(cx+r*float32(math.Cos(a0)), cy+r*float32(math.Sin(a0)))
	total := rad(end) - a0
	n := int(math.Ceil(math.Abs(total) / (math.Pi / 2)))
	if n == 0 {
		return
	}
	step := total / float64(n)
	k := 4.0 / 3 * math.Tan(step/4)
	for i := 0; i < n; i++ {
		t0, t1 := a0+step*float64(i), a0+step*float64(i+1)
		c0, s0, c1, s1 := math.Cos(t0), math.Sin(t0), math.Cos(t1), math.Sin(t1)
		p.CubeTo(
			cx+r*float32(c0-k*s0), cy+r*float32(s0+k*c0),
			cx+r*float32(c1+k*s1), cy+r*float32(s1-k*c1),
			cx+r*float32(c1), cy+r*float32(s1))
	}
}

// gwAnnoApply is handleApplyEdit: flatten, upload, send to the thread,
// close.
func (a *App) gwAnnoApply(lb *gwLb, cur *api.GwImage, pic *gwPic) {
	if a.hdcLbAnnotated(lb, cur, pic) { // a herdr chat's image (hdc_annotate.go)
		return
	}
	an := lb.anno
	client := a.client
	if an == nil || pic == nil || pic.data == nil || client == nil || cur.ThreadID == "" {
		return
	}
	an.applying, an.err = true, ""
	regions := make([]gwRegion, len(an.regions))
	for i, r := range an.regions {
		regions[i] = *r
		regions[i].pts = append([][2]float32(nil), r.pts...)
	}
	snap := *an
	note := an.note
	data := pic.data
	img := *cur
	go func() {
		out, err := gwFlatten(data, &snap, regions)
		var up api.GwUploaded
		if err == nil {
			up, err = client.GwUploadImage(a.ctx, out, "image/png")
		}
		a.update(func() {
			if err != nil {
				if lb.anno == an {
					an.applying = false
					an.err = err.Error()
				}
				return
			}
			var text string
			if img.MermaidSource != "" {
				text = gwMermaidInstruction(regions, note, img.MermaidSource)
			} else {
				text = gwEditInstruction(regions, note, up.FilePath)
			}
			mt := up.MediaType
			if mt == "" {
				mt = "image/png"
			}
			a.navigate(img.ThreadID)
			a.menusShowWindow() // restore + show + focus, as main does
			a.gwCloseGallery()  // lightbox-edit-image-in-thread closes the Gallery
			a.cmpSend(img.ThreadID, "generate_response", text, []*cmpAtt{{name: "annotated-edit.png", mediaType: mt, dataURL: up.URL}}, nil)
			a.gwCloseLightbox()
		})
	}()
}

func gwCircled(n int) string {
	const s = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳"
	if n >= 1 && n <= 20 {
		return string([]rune(s)[n-1])
	}
	return strconv.Itoa(n) + "."
}

// gwInstructionParts is the visible markdown and the card data line of
// buildEditInstruction / buildMermaidEditInstruction.
func gwInstructionParts(regions []gwRegion, note, header, kind string) (visible, card string) {
	type item struct {
		I int    `json:"i"`
		C string `json:"c"`
		L string `json:"l"`
	}
	var lines []string
	items := []item{}
	for _, r := range regions {
		if l := strings.TrimSpace(r.label); l != "" {
			lines = append(lines, gwCircled(r.index)+" "+l)
			items = append(items, item{r.index, r.color, l})
		}
	}
	var vis []string
	if len(lines) > 0 {
		vis = append(vis, "**"+header+"**\n\n"+strings.Join(lines, "  \n"))
	}
	note = strings.TrimSpace(note)
	if note != "" {
		vis = append(vis, i18n.T("chat.imageAnnotate.prompt.overallLabel", "Overall: ")+note)
	}
	cd := struct {
		R []item `json:"r"`
		N string `json:"n,omitempty"`
	}{items, note}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(cd)
	return strings.Join(vis, "\n\n"), kind + ":" + strings.TrimSpace(buf.String())
}

func gwEditInstruction(regions []gwRegion, note, sourcePath string) string {
	vis, card := gwInstructionParts(regions, note, i18n.T("chat.imageAnnotate.prompt.visibleHeader", "🖌️ Please edit this image per the marks below (numbers match the regions on the image):"), "alma-image-edit")
	rem := []string{card, i18n.T("chat.imageAnnotate.prompt.directive", "Please edit this annotated image directly (use image editing on the original — do NOT generate a new image).")}
	if sourcePath != "" {
		rem = append(rem, i18n.T("chat.imageAnnotate.prompt.sourcePathLabel", "Local path of the source image (use it as the edit input): ")+sourcePath)
	}
	return vis + "\n\n<system-reminder>\n" + strings.Join(rem, "\n") + "\n</system-reminder>"
}

func gwMermaidInstruction(regions []gwRegion, note, src string) string {
	vis, card := gwInstructionParts(regions, note, i18n.T("chat.mermaidAnnotate.prompt.visibleHeader", "🖌️ Please update this diagram per the marks below (numbers match the annotated preview):"), "alma-mermaid-edit")
	rem := []string{card,
		i18n.T("chat.mermaidAnnotate.prompt.directive", "The attached image is a rendered preview of a Mermaid diagram with numbered annotation marks. Update the diagram's Mermaid source per the numbered requests and reply with the complete updated diagram in a ```mermaid code block — do NOT generate or edit any image."),
		i18n.T("chat.mermaidAnnotate.prompt.sourceLabel", "Current Mermaid source of the diagram:") + "\n```mermaid\n" + src + "\n```"}
	return vis + "\n\n<system-reminder>\n" + strings.Join(rem, "\n") + "\n</system-reminder>"
}

// gwFlatten is ImageAnnotator.flatten: the image at canvas size with the
// marks and badges burnt in (no selection box), as a PNG.
func gwFlatten(data []byte, an *gwAnno, regions []gwRegion) ([]byte, error) {
	src, _, err := ui.DecodeUpright(data)
	if err != nil {
		return nil, errors.New("Failed to flatten annotations")
	}
	W, H := int(an.cw), int(an.ch)
	dst := image.NewRGBA(image.Rect(0, 0, W, H))
	xdraw.CatmullRom.Scale(dst, dst.Bounds(), src, src.Bounds(), xdraw.Src, nil)
	fw, fh := float32(W), float32(H)
	sw := an.stroke()
	br := an.badge()
	px := func(p [2]float32) [2]float32 { return [2]float32{p[0] * fw, p[1] * fh} }
	for i := range regions {
		rg := &regions[i]
		r, g, b := gwRGB(rg.color)
		col := image.NewUniform(color.RGBA{r, g, b, 255})
		z := vector.NewRasterizer(W, H)
		switch rg.tool {
		case "rect":
			x0, y0, x1, y1 := rg.bbox()
			gwStrokePoly(z, [][2]float32{{x0 * fw, y0 * fh}, {x1 * fw, y0 * fh}, {x1 * fw, y1 * fh}, {x0 * fw, y1 * fh}}, sw, true)
		case "ellipse":
			x0, y0, x1, y1 := rg.bbox()
			cx, cy, rx, ry := (x0+x1)/2*fw, (y0+y1)/2*fh, (x1-x0)/2*fw, (y1-y0)/2*fh
			gwStrokePoly(z, gwEllipsePts(cx, cy, rx, ry), sw, true)
		case "brush":
			pts := make([][2]float32, len(rg.pts))
			for j, p := range rg.pts {
				pts[j] = px(p)
			}
			gwStrokePoly(z, pts, sw, false)
		case "arrow":
			a0, b0 := px(rg.pts[0]), px(rg.pts[1])
			gwStrokePoly(z, [][2]float32{a0, b0}, sw, false)
			gwPoly(z, gwArrowHead(a0[0], a0[1], b0[0], b0[1], max(sw*3.5, 10)))
		}
		z.Draw(dst, dst.Bounds(), col, image.Point{})
	}
	face, _ := gwBoldFace()
	for i := range regions {
		rg := &regions[i]
		a0 := rg.anchor()
		cx := min(max(a0[0]*fw, br), fw-br)
		cy := min(max(a0[1]*fh, br), fh-br)
		r, g, b := gwRGB(rg.color)
		z := vector.NewRasterizer(W, H)
		gwPoly(z, gwEllipsePts(cx, cy, br, br))
		z.Draw(dst, dst.Bounds(), image.NewUniform(color.RGBA{r, g, b, 255}), image.Point{})
		z = vector.NewRasterizer(W, H)
		gwStrokePoly(z, gwEllipsePts(cx, cy, br, br), max(2, br*0.12), true)
		z.Draw(dst, dst.Bounds(), image.NewUniform(color.NRGBA{0, 0, 0, 89}), image.Point{})
		if face != nil {
			gwDrawNumber(dst, face(float64(math.Round(float64(br*1.25)))), strconv.Itoa(rg.index), cx, cy, gwLuma(rg.color) > 160)
		}
	}
	var out bytes.Buffer
	if err := png.Encode(&out, dst); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func gwEllipsePts(cx, cy, rx, ry float32) [][2]float32 {
	n := int(max(24, min(180, (rx+ry)/2)))
	pts := make([][2]float32, n)
	for i := range pts {
		t := 2 * math.Pi * float64(i) / float64(n)
		pts[i] = [2]float32{cx + rx*float32(math.Cos(t)), cy + ry*float32(math.Sin(t))}
	}
	return pts
}

// gwPoly adds a polygon, wound one way: the rasterizer sums coverage, so
// every polygon of one mark must turn alike for overlaps to stay solid.
func gwPoly(z *vector.Rasterizer, pts [][2]float32) {
	if len(pts) < 3 {
		return
	}
	var area float32
	for i := range pts {
		j := (i + 1) % len(pts)
		area += pts[i][0]*pts[j][1] - pts[j][0]*pts[i][1]
	}
	if area < 0 {
		rev := make([][2]float32, len(pts))
		for i := range pts {
			rev[i] = pts[len(pts)-1-i]
		}
		pts = rev
	}
	z.MoveTo(pts[0][0], pts[0][1])
	for _, p := range pts[1:] {
		z.LineTo(p[0], p[1])
	}
	z.ClosePath()
}

// gwStrokePoly strokes a polyline with round joins and caps: a quad per
// segment and a disc per vertex.
func gwStrokePoly(z *vector.Rasterizer, pts [][2]float32, width float32, closed bool) {
	hw := width / 2
	n := len(pts)
	segs := n - 1
	if closed {
		segs = n
	}
	for i := 0; i < segs; i++ {
		p, q := pts[i], pts[(i+1)%n]
		dx, dy := q[0]-p[0], q[1]-p[1]
		l := float32(math.Hypot(float64(dx), float64(dy)))
		if l == 0 {
			continue
		}
		nx, ny := -dy/l*hw, dx/l*hw
		gwPoly(z, [][2]float32{{p[0] + nx, p[1] + ny}, {q[0] + nx, q[1] + ny}, {q[0] - nx, q[1] - ny}, {p[0] - nx, p[1] - ny}})
	}
	if hw >= 1 {
		for _, p := range pts {
			gwPoly(z, gwEllipsePts(p[0], p[1], hw, hw)[:])
		}
	}
}

var gwBoldFont *opentype.Font

func gwBoldFace() (func(size float64) font.Face, error) {
	if gwBoldFont == nil {
		f, err := opentype.Parse(gobold.TTF)
		if err != nil {
			return nil, err
		}
		gwBoldFont = f
	}
	return func(size float64) font.Face {
		face, err := opentype.NewFace(gwBoldFont, &opentype.FaceOptions{Size: size, DPI: 72, Hinting: font.HintingFull})
		if err != nil {
			return nil
		}
		return face
	}, nil
}

func gwDrawNumber(dst *image.RGBA, face font.Face, s string, cx, cy float32, dark bool) {
	if face == nil {
		return
	}
	defer face.Close()
	col := color.RGBA{255, 255, 255, 255}
	if dark {
		col = color.RGBA{0x11, 0x11, 0x11, 255}
	}
	d := &font.Drawer{Dst: dst, Src: image.NewUniform(col), Face: face}
	w := d.MeasureString(s)
	m := face.Metrics()
	x := fixed.Int26_6(cx*64) - w/2
	y := fixed.Int26_6(cy*64) + m.CapHeight/2
	d.Dot = fixed.Point26_6{X: x, Y: y}
	d.DrawString(s)
}
