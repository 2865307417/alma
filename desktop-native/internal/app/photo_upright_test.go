package app

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"strconv"
	"testing"

	"github.com/egoist/mygo/ui"
)

// A photo taken with the phone held upright goes to the model upright: the
// composer writes a new JPEG, which has no EXIF to say how to turn it.
func TestPhotoSentUpright(t *testing.T) {
	decode := func(b []byte) image.Image {
		t.Helper()
		img, _, err := image.Decode(bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		return img
	}
	for o := 1; o <= 8; o++ {
		name := " at orientation " + strconv.Itoa(o)
		data := upPhoto(t, 480, 640, o)
		img, _, err := ui.DecodeUpright(data)
		if err != nil {
			t.Fatal(err)
		}
		upCheck(t, "decoded"+name, img, 480, 640)
		parts, err := d1CompressSlices(data)
		if err != nil || len(parts) != 1 {
			t.Fatal(len(parts), err)
		}
		upCheck(t, "sent"+name, decode(parts[0].Data), 480, 640)
		small, _, err := cmpCompress(data)
		if err != nil {
			t.Fatal(err)
		}
		upCheck(t, "appshot"+name, decode(small), 480, 640)
		team, err := cvTeamShrink(data)
		if err != nil {
			t.Fatal(err)
		}
		upCheck(t, "team"+name, decode(team), 480, 640)
		flat, err := gwFlatten(data, &gwAnno{cw: 480, ch: 640}, nil)
		if err != nil {
			t.Fatal(err)
		}
		upCheck(t, "annotated"+name, decode(flat), 480, 640)
		if _, w, h, err := gwShrink(data, 0, 0); err != nil || w != 480 || h != 640 {
			t.Errorf("gallery%s: %v×%v %v", name, w, h, err)
		}
	}
}

// upShownAt says where the stored quarters (top left, top right, bottom left,
// bottom right) show, by EXIF orientation: row 0 is the top, right, bottom or
// left side of the picture and column 0 one of the sides beside it.
var upShownAt = [9][4]int{
	1: {0, 1, 2, 3}, 2: {1, 0, 3, 2}, 3: {3, 2, 1, 0}, 4: {2, 3, 0, 1},
	5: {0, 2, 1, 3}, 6: {1, 3, 0, 2}, 7: {3, 1, 2, 0}, 8: {2, 0, 3, 1},
}

var upQuarters = [4]color.RGBA{{220, 30, 30, 255}, {30, 200, 30, 255}, {30, 30, 220, 255}, {230, 230, 230, 255}}

// upPhoto is a JPEG that shows red, green, blue and white quarters, w×h, kept
// as a camera held at orientation o keeps it.
func upPhoto(t testing.TB, w, h, o int) []byte {
	t.Helper()
	sw, sh := w, h
	if o >= 5 {
		sw, sh = h, w
	}
	img := image.NewRGBA(image.Rect(0, 0, sw, sh))
	for y := range sh {
		for x := range sw {
			img.SetRGBA(x, y, upQuarters[upShownAt[o][2*(2*y/sh)+2*x/sw]])
		}
	}
	var b bytes.Buffer
	if err := jpeg.Encode(&b, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	exif := []byte("Exif\x00\x00MM\x00*\x00\x00\x00\x08\x00\x01\x01\x12\x00\x03\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00\x00\x00")
	exif[6+8+2+9] = byte(o)
	out := append([]byte{0xff, 0xd8, 0xff, 0xe1, 0, byte(len(exif) + 2)}, exif...)
	return append(out, b.Bytes()[2:]...)
}

// upCheck checks the picture's sides are as w is to h, and its quarters.
func upCheck(t testing.TB, what string, img image.Image, w, h int) {
	t.Helper()
	b := img.Bounds()
	if b.Dx()*h != b.Dy()*w {
		t.Errorf("%s: %d×%d, want the shape of %d×%d", what, b.Dx(), b.Dy(), w, h)
		return
	}
	for q, want := range upQuarters {
		r, g, bl, _ := img.At(b.Min.X+b.Dx()*(1+2*(q%2))/4, b.Min.Y+b.Dy()*(1+2*(q/2))/4).RGBA()
		near := func(a uint32, b uint8) bool { d := int(a>>8) - int(b); return d > -24 && d < 24 }
		if !near(r, want.R) || !near(g, want.G) || !near(bl, want.B) {
			t.Errorf("%s: quarter %d is %d,%d,%d, want %v", what, q, r>>8, g>>8, bl>>8, want)
		}
	}
}
