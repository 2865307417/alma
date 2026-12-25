package turns

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/yetone/alma/server-go/ai/openai"
)

// An Ollama entered as an OpenAI provider is asked for a Responses model, and
// refused every turn: "request (18419 tokens) exceeds the available context
// size (4096 tokens)" (X: @FreedomAIG).
func TestResponsesModelOfALocalOllama(t *testing.T) {
	serve := func(root string) string {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/" {
				_, _ = w.Write([]byte(root))
				return
			}
			http.NotFound(w, r)
		}))
		t.Cleanup(s.Close)
		return s.URL
	}
	key := "k"
	for _, c := range []struct{ name, base, want string }{
		{"Ollama", serve("Ollama is running") + "/v1", "openai.chat"},
		{"Ollama, with a slash", serve("Ollama is running") + "/v1/", "openai.chat"},
		{"another local server", serve("hello") + "/v1", "openai.responses"},
		{"nothing there", "http://127.0.0.1:1/v1", "openai.responses"},
		{"OpenAI", "https://api.openai.com/v1", "openai.responses"},
		{"no address", "", "openai.responses"},
	} {
		if got := ResponsesModel(openai.Settings{APIKey: &key, BaseURL: c.base}, "m").Provider(); got != c.want {
			t.Errorf("%s: %s, want %s", c.name, got, c.want)
		}
	}
}
