package turns

// G414: Read of an image in a Go turn. readNeedsNode sent every image path
// to Node, so a vision model looking at a screenshot woke it ("go turn tool
// Read", 13 users in three days). Go now runs read.ts's image branch for a
// local JPEG, PNG, GIF, WebP or BMP: wrapToolExecute's vision gate first,
// then readImageForModel (a PNG under both caps passes through untouched;
// anything else is drawn on white at most 1600px on its longest side and
// encoded as JPEG at falling quality, then smaller, until it fits 320KB).
//
// Node keeps what Go cannot draw the way Skia does: HEIC and TIFF (sips on
// macOS), a JPEG or WebP whose EXIF turns it, a remote workspace's image, a
// file Go's decoders refuse, and a picture too big to decode here.
//
// Kill switch ALMA_NODE_READ_IMAGE=1.

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/draw"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"os"
	"strconv"

	_ "golang.org/x/image/bmp"
	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"github.com/yetone/alma/server-go/ai/jsjson"
	"github.com/yetone/alma/server-go/internal/upright"
)

const (
	maxImageLongestSide = 1600
	maxModelImageBytes  = 320 * 1024
	// maxReadImagePixels: a larger picture stays with Node rather than
	// taking gigabytes to decode here.
	maxReadImagePixels = 60_000_000
)

// readImageMimes is IMAGE_EXTENSIONS for the formats Go decodes.
var readImageMimes = map[string]string{
	".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
	".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
}

// readImageVisionBlock is visionToolBlockReason's Read branch.
func readImageVisionBlock(vision *bool) string {
	if vision != nil && *vision {
		return ""
	}
	capability := "is not confirmed to support"
	if vision != nil {
		capability = "does not support"
	}
	return "Image inspection is unavailable because the active model " + capability + " image input. Do not read or retry this image; use a configured vision-capable model or continue with textual evidence."
}

// readImageInGo: whether Go runs the image branch for this extension.
func readImageInGo(ext string) bool {
	return readImageMimes[ext] != "" && os.Getenv("ALMA_NODE_READ_IMAGE") != "1"
}

// readImageForModel is read.ts's readImageForModel (vision: the turn's).
func readImageForModel(resolved, originalMime string, vision *bool) (any, error) {
	src, err := os.ReadFile(resolved)
	if err != nil {
		return nil, errNativeFallback
	}
	if imageTurnedByExif(src) {
		return nil, errNativeFallback
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(src))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || int64(cfg.Width)*int64(cfg.Height) > maxReadImagePixels {
		return nil, errNativeFallback
	}
	img, _, err := image.Decode(bytes.NewReader(src))
	if err != nil {
		return nil, errNativeFallback
	}
	origW, origH := img.Bounds().Dx(), img.Bounds().Dy()
	longest := max(origW, origH)
	scale := 1.0
	if longest > maxImageLongestSide {
		scale = float64(maxImageLongestSide) / float64(longest)
	}
	finalW, finalH := max(1, roundPx(float64(origW)*scale)), max(1, roundPx(float64(origH)*scale))
	var out []byte

	losslessPng := originalMime == "image/png" && longest <= maxImageLongestSide && len(src) <= maxModelImageBytes
	for attempt := 0; !losslessPng && attempt < 5; attempt++ {
		canvas := image.NewRGBA(image.Rect(0, 0, finalW, finalH))
		draw.Draw(canvas, canvas.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
		xdraw.CatmullRom.Scale(canvas, canvas.Bounds(), img, img.Bounds(), xdraw.Over, nil)
		for _, q := range []int{84, 76, 68, 58} {
			var buf bytes.Buffer
			if err := jpeg.Encode(&buf, canvas, &jpeg.Options{Quality: q}); err != nil {
				return nil, errNativeFallback
			}
			out = buf.Bytes()
			if len(out) <= maxModelImageBytes {
				break
			}
		}
		if len(out) <= maxModelImageBytes {
			break
		}
		nextLongest := max(320, roundPx(float64(max(finalW, finalH))*0.78))
		scale = min(1, float64(nextLongest)/float64(longest))
		finalW, finalH = max(1, roundPx(float64(origW)*scale)), max(1, roundPx(float64(origH)*scale))
	}

	finalMime := "image/jpeg"
	if losslessPng {
		out, finalMime = src, "image/png"
	}
	resizeNote := ""
	if finalW != origW || finalH != origH || originalMime != finalMime {
		resizeNote = " (optimized from " + strconv.Itoa(origW) + "×" + strconv.Itoa(origH) + " " + originalMime + " for context budget)"
	}
	descriptor := "Image " + resolved + ": " + strconv.Itoa(finalW) + "×" + strconv.Itoa(finalH) + ", " + finalMime + ", " + kbFixed1(len(out)) + "KB" + resizeNote + "."

	if vision == nil || !*vision {
		return jsjson.Obj("content", descriptor+"\nNOT LOADED: the model running this turn has no vision capability (or its "+
			"capabilities could not be determined), so this image cannot enter the "+
			"conversation -- inlining it would send raw base64 as text and break the "+
			"thread. Work with the file programmatically instead (parse/inspect it with "+
			"Bash), or switch to a vision-capable model. If this model does support "+
			"images, set a vision capability override for it in Settings."), nil
	}
	if len(out) > maxModelImageBytes {
		return jsjson.Obj("content", descriptor+"\nNOT LOADED: could not be reduced below the 320KB per-image context cap. "+
			"Crop it into smaller regions and Read only the region needed for the current decision."), nil
	}
	return jsjson.Obj("content", descriptor, "is_image", true, "image_base64", base64.StdEncoding.EncodeToString(out),
		"mime_type", finalMime, "width", float64(finalW), "height", float64(finalH)), nil
}

// roundPx is Math.round of a pixel size.
func roundPx(x float64) int { return int(jsRound(x)) }

// kbFixed1 is (n / 1024).toFixed(1): a tie rounds up.
func kbFixed1(n int) string {
	t := (n*10 + 512) / 1024
	return strconv.Itoa(t/10) + "." + strconv.Itoa(t%10)
}

// imageTurnedByExif: an EXIF orientation other than 1 in a JPEG, or any
// EXIF in a WebP (Go's decoders draw the stored pixels as they are).
func imageTurnedByExif(b []byte) bool {
	if len(b) >= 12 && string(b[0:4]) == "RIFF" && string(b[8:12]) == "WEBP" {
		return bytes.Contains(b[12:], []byte("EXIF"))
	}
	return upright.Orientation(b) > 1
}
