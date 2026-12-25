package turns

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/yetone/alma/server-go/ai/provider"
	"github.com/yetone/alma/server-go/internal/nodebridge"
	"github.com/yetone/alma/server-go/internal/store"
)

// TestCustomChatTurnUsage: a chat turn on a custom OpenAI Chat provider (the
// Magpie preset's type, or any relay) asks for streamed usage.
// An OpenAI-compatible stream carries usage only when the request sets
// stream_options.include_usage, and the turn asked without it: the reply
// was saved with no usage, the context meter fell back to an estimate and
// a token counter plugin read "Tokens: 0" (Discord: tangcuyu). A proxy that
// rejects the field is asked once more without it, as ai-model.ts does.
func TestCustomChatTurnUsage(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(fmt.Sprintf("legacy=%v", legacy), func(t *testing.T) {
			var mu sync.Mutex
			var bodies []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				bodies = append(bodies, string(b))
				mu.Unlock()
				asked := strings.Contains(string(b), `"include_usage":true`)
				if legacy && strings.Contains(string(b), "stream_options") {
					w.WriteHeader(http.StatusBadRequest)
					fmt.Fprint(w, `{"error":{"message":"Unrecognized request argument supplied: stream_options"}}`)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				for _, c := range []string{
					`{"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-6.1-sol","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"}}]}`,
					`{"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-6.1-sol","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
				} {
					fmt.Fprintf(w, "data: %s\n\n", c)
				}
				if asked { // as OpenAI and the gateways do: usage only on request
					fmt.Fprint(w, `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-6.1-sol","choices":[],"usage":{"prompt_tokens":48213,"completion_tokens":321,"total_tokens":48534,"prompt_tokens_details":{"cached_tokens":40000}}}`+"\n\n")
				}
				fmt.Fprint(w, "data: [DONE]\n\n")
			}))
			defer srv.Close()

			db, err := store.Open(filepath.Join(t.TempDir(), "a.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err := db.Exec(`create table "providers" ("id" text primary key, "name" text, "api_key" text, "base_url" text, "custom_headers" text, "use_max_completion_tokens" integer, "is_response_api" integer, "api_format" text, "available_models" text)`); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(`insert into "providers" ("id","name","api_key","base_url") values (?,?,?,?)`, "magpie", "Magpie", "magpie-alma", srv.URL+"/v1"); err != nil {
				t.Fatal(err)
			}
			r := New(newFakeBridge(), func() *sqlDB { return db }, &fakeThreads{})
			p := &nodebridge.TurnPrepareResponse{ProviderID: "magpie", ModelID: "gpt-6.1-sol", Provider: &nodebridge.TurnProvider{Type: "custom"}}
			m, err := r.dbModelWith(p, http.DefaultClient.Do, func(string, string) string { return "" })
			if err != nil {
				t.Fatal(err)
			}
			prompt := provider.Prompt{{Role: provider.RoleUser, Content: []provider.Part{{Type: provider.PartText, Text: "hi"}}}}
			res, err := m.DoStream(context.Background(), provider.CallOptions{Prompt: prompt})
			if err != nil {
				t.Fatal(err)
			}
			var usage *provider.Usage
			for part := range res.Stream {
				if part.Type == "finish" {
					usage = part.Usage
				}
			}
			mu.Lock()
			defer mu.Unlock()
			if !strings.Contains(bodies[0], `"stream_options":{"include_usage":true}`) {
				t.Fatalf("request does not ask for usage: %s", bodies[0])
			}
			if legacy {
				if len(bodies) != 2 || strings.Contains(bodies[1], "stream_options") {
					t.Fatalf("a proxy that rejects stream_options is not asked again without it: %q", bodies)
				}
				return // such a stream has no usage, as before
			}
			if usage == nil || usage.InputTokens.Total == nil || *usage.InputTokens.Total != 48213 || usage.OutputTokens.Total == nil || *usage.OutputTokens.Total != 321 {
				t.Fatalf("finish usage = %+v, want 48213 in / 321 out", usage)
			}
		})
	}
}

// TestCustomResponsesNativeModel: a custom provider's model stored with
// apiFormat "openai-responses" (Magpie lists it as passing /v1/responses
// straight through) goes on Responses; the provider's other models stay on
// chat (X: @NotForPenny).
func TestCustomResponsesNativeModel(t *testing.T) {
	var mu sync.Mutex
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost { // not "which model server is this"
			mu.Lock()
			paths = append(paths, r.URL.Path)
			mu.Unlock()
		}
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprint(w, `{"error":{"message":"stop here"}}`)
	}))
	defer srv.Close()

	db, err := store.Open(filepath.Join(t.TempDir(), "a.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`create table "providers" ("id" text primary key, "name" text, "api_key" text, "base_url" text, "custom_headers" text, "use_max_completion_tokens" integer, "is_response_api" integer, "api_format" text, "available_models" text)`); err != nil {
		t.Fatal(err)
	}
	models := `[{"id":"gpt-5.5","name":"gpt-5.5","apiFormat":"openai-responses"},{"id":"glm-5","name":"glm-5"}]`
	if _, err := db.Exec(`insert into "providers" ("id","name","api_key","base_url","api_format","available_models") values (?,?,?,?,?,?)`, "magpie", "Magpie", "magpie-alma", srv.URL+"/v1", "openai-chat", models); err != nil {
		t.Fatal(err)
	}
	r := New(newFakeBridge(), func() *sqlDB { return db }, &fakeThreads{})
	prompt := provider.Prompt{{Role: provider.RoleUser, Content: []provider.Part{{Type: provider.PartText, Text: "hi"}}}}
	for _, c := range []struct{ model, path string }{
		{"gpt-5.5", "/v1/responses"},
		{"glm-5", "/v1/chat/completions"},
	} {
		p := &nodebridge.TurnPrepareResponse{ProviderID: "magpie", ModelID: c.model, Provider: &nodebridge.TurnProvider{Type: "custom"}}
		m, err := r.dbModelWith(p, http.DefaultClient.Do, func(string, string) string { return "" })
		if err != nil {
			t.Fatal(err)
		}
		if res, err := m.DoStream(context.Background(), provider.CallOptions{Prompt: prompt}); err == nil {
			for range res.Stream {
			}
		}
		mu.Lock()
		got := paths
		paths = nil
		mu.Unlock()
		if len(got) == 0 || got[0] != c.path {
			t.Fatalf("%s: requests %v, want %s", c.model, got, c.path)
		}
	}
}
