package turns

// go-bridge(turnhummingbird): a QuickChat turn's Hummingbird context — the
// <hummingbird_context_guidance> section prepareTurnRequest appends to the
// system prompt, and renderHummingbirdContext (electron/services/
// focusedWindowProbe.ts), which prepareTurn prepends to the last user
// message's first text part — ported from Node 6d4b0f76e.
// POST /__alma_go/turn/hummingbird {context?: {frontApp, traversal}} answers
// {"result": {"guidance", "snippet"}} (snippet null when nothing renders) or
// {"fallback": reason}. Whether to inject (the setting), the pre-warm check,
// the macOS probe and the permission ping stay in Node.
// ALMA_NODE_TURN_HUMMINGBIRD=1 keeps it all in Node.

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"unicode/utf16"

	"github.com/yetone/alma/server-go/ai/jsjson"
	"github.com/yetone/alma/server-go/internal/jsonx"
)

const (
	HummingbirdPath = "/__alma_go/turn/hummingbird"
	HummingbirdEnv  = "ALMA_GO_TURN_HUMMINGBIRD_URL"
)

// HummingbirdChildEnv points the Node child at HummingbirdPath;
// ALMA_NODE_TURN_HUMMINGBIRD=1 keeps the guidance and the rendering in Node.
func HummingbirdChildEnv(env []string, url string) []string {
	out := env[:0:0]
	for _, kv := range env {
		if !strings.HasPrefix(kv, HummingbirdEnv+"=") {
			out = append(out, kv)
		}
	}
	if os.Getenv("ALMA_NODE_TURN_HUMMINGBIRD") != "1" {
		out = append(out, HummingbirdEnv+"="+url)
	}
	return out
}

// HummingbirdGuidance is the system prompt's QuickChat section (with the
// two newlines that join it).
const HummingbirdGuidance = "\n\n<hummingbird_context_guidance>\n" +
	"QuickChat messages may be prefixed with XML tags capturing what was on the user's screen the moment they summoned you. Read but do not echo them back.\n" +
	"\n" +
	"- `<front-app name=\"...\" bundle-id=\"...\" window=\"...\" url=\"...\"/>`: which app was frontmost and the active window title / URL. Use to ground the scene.\n" +
	"- `<text-selection>...</text-selection>`: text the user had HIGHLIGHTED at summon time. Treat this as the most likely target of their question — it's almost always what \"this\", \"it\", \"that\" refers to. Quote short spans when confirming you're looking at the right thing.\n" +
	"- `<context>...raw AX-tree dump...</context>`: everything else visible in the focused window. Noisy and may contain UI chrome. Use only when the user's question can't be answered from the front-app attrs or text selection alone.\n" +
	"\n" +
	"Priority for resolving pronouns / deictic references: text-selection > front-app window+url > context dump > nothing.\n" +
	"\n" +
	"Never:\n" +
	"- Quote the entire context block back to the user.\n" +
	"- Mention these tags as \"tags\" or \"XML\" — refer to what they describe (\"your Chrome window\", \"the highlighted text\").\n" +
	"- Assume the captured snapshot is current after tool calls; if you navigate / edit / scroll via tools, the snapshot becomes stale.\n" +
	"</hummingbird_context_guidance>"

var errHummingbirdFallback = errors.New("hummingbird")

// hbProp is JS `v.k` for a JSON value: undefined (nil) unless v is an object.
func hbProp(v any, k string) any {
	if m, ok := v.(map[string]any); ok {
		return m[k]
	}
	return nil
}

// hbString is a truthy value the JS passes to String.prototype methods: a
// non-string would throw there, so Go leaves it to Node.
func hbString(v any) (string, error) {
	s, ok := v.(string)
	if !ok {
		return "", errHummingbirdFallback
	}
	return s, nil
}

func hbQuoteAttr(s string) string {
	return `"` + strings.NewReplacer("&", "&amp;", `"`, "&quot;", "<", "&lt;", ">", "&gt;").Replace(s) + `"`
}

func hbEscapeXML(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
}

// RenderHummingbirdContext is renderHummingbirdContext over the decoded
// {frontApp, traversal}: "" with ok when nothing renders (JS null).
func RenderHummingbirdContext(frontApp, traversal any) (string, error) {
	var parts []string
	if jsonx.Truthy(frontApp) {
		var attrs []string
		for _, a := range [...]struct{ key, name string }{
			{"appName", "name"}, {"bundleId", "bundle-id"}, {"windowTitle", "window"}, {"url", "url"},
		} {
			v := hbProp(frontApp, a.key)
			if !jsonx.Truthy(v) {
				continue
			}
			s, err := hbString(v)
			if err != nil {
				return "", err
			}
			attrs = append(attrs, a.name+"="+hbQuoteAttr(s))
		}
		if len(attrs) > 0 {
			parts = append(parts, "<front-app "+strings.Join(attrs, " ")+"/>")
		}
		if sel := hbProp(hbProp(frontApp, "focusedElement"), "textSelection"); jsonx.Truthy(sel) {
			s, err := hbString(sel)
			if err != nil {
				return "", err
			}
			if jsTrim(s) != "" {
				if u := utf16.Encode([]rune(s)); len(u) > 1500 {
					if utf16.IsSurrogate(rune(u[1499])) && u[1499] < 0xdc00 {
						return "", errHummingbirdFallback // the slice would cut a surrogate pair
					}
					s = string(utf16.Decode(u[:1500])) + "…"
				}
				parts = append(parts, "<text-selection>"+hbEscapeXML(s)+"</text-selection>")
			}
		}
	}
	if content := hbProp(traversal, "content"); jsonx.Truthy(traversal) && jsonx.Truthy(content) {
		s, err := hbString(content)
		if err != nil {
			return "", err
		}
		parts = append(parts, "<context>\n"+hbEscapeXML(s)+"\n</context>")
	}
	return strings.Join(parts, "\n"), nil
}

// HummingbirdRequest is the bridge body; Context is absent for the guidance
// alone.
type HummingbirdRequest struct {
	Context *struct {
		FrontApp  any `json:"frontApp"`
		Traversal any `json:"traversal"`
	} `json:"context"`
}

func ServeHummingbird(w http.ResponseWriter, r *http.Request) {
	var req HummingbirdRequest
	raw, err := io.ReadAll(r.Body)
	if err == nil {
		err = json.Unmarshal(raw, &req)
	}
	if err != nil {
		http.Error(w, `{"error":"bad turn hummingbird request"}`, http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	var snippet any // JS null
	if req.Context != nil {
		s, err := RenderHummingbirdContext(req.Context.FrontApp, req.Context.Traversal)
		if err != nil {
			_, _ = w.Write([]byte(`{"fallback":"turnhummingbird: a value the JS would throw on or cut mid-pair"}`))
			return
		}
		if s != "" {
			snippet = s
		}
		log.Printf("[turnhummingbird] rendered the QuickChat context in Go")
	}
	body := jsjson.Obj("result", jsjson.Obj("guidance", HummingbirdGuidance, "snippet", snippet))
	b, err := jsjson.Marshal(body)
	if err != nil {
		b, _ = jsjson.Marshal(jsjson.Obj("fallback", "turnhummingbird: marshal: "+err.Error()))
	}
	_, _ = w.Write(b)
}
