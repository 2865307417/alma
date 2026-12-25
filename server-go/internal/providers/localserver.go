package providers

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// A model server on the user's own computer or network (Ollama, llama.cpp,
// vLLM, LM Studio) reads a long prompt at a few hundred tokens a second and
// says nothing until it is done: a turn's 17,000 tokens are minutes of
// silence, where a cloud provider's silence of a minute is a dead
// connection. So the limits made for the cloud don't hold for it
// (X: @FreedomAIG). The fetch is what knows where a request goes, so it
// finds out which server answers there and tells the turn
// (WithLocalModelNotice).

const (
	localOllama   = "ollama"
	localLlamaCpp = "llama.cpp"
	localVLLM     = "vllm"
	localLMStudio = "lmstudio"
)

const (
	localProbeTimeout = 1500 * time.Millisecond
	localProbeKeep    = 10 * time.Minute // what a server is
	localProbeOther   = 30 * time.Minute // it is none of them
	localProbeDown    = 5 * time.Second  // nothing answered
)

// localProbeClient asks a local server directly: a proxy never leads to it.
var localProbeClient = &http.Client{
	Transport:     &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 2, IdleConnTimeout: 30 * time.Second},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// mayBeLocalModelServer: only these hosts are asked what they are: this
// computer, the local network, a tailnet, a bare host name, or Ollama's own
// port anywhere.
func mayBeLocalModelServer(u *url.URL) bool {
	if u == nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	h := normalizeHostForBypass(u.Hostname())
	switch {
	case h == "":
		return false
	case isPrivateOrLocalHost(h), u.Port() == "11434":
		return true
	case !strings.ContainsAny(h, ".:"):
		return true
	case strings.HasSuffix(h, ".ts.net"), strings.HasSuffix(h, ".lan"):
		return true
	}
	return carrierGradeNAT(h) // a tailnet's addresses
}

func carrierGradeNAT(h string) bool {
	ip := net.ParseIP(h).To4()
	return ip != nil && ip[0] == 100 && ip[1]&0xc0 == 64
}

type localProbe struct {
	kind  string
	until time.Time
}

type localProbes struct {
	mu   sync.Mutex
	seen map[string]localProbe
}

var localServers localProbes

// kind is the model server at u's origin ("" for none of them, or no
// answer). auth is the request's Authorization, for a server behind one.
func (l *localProbes) kind(ctx context.Context, u *url.URL, auth string) string {
	origin := u.Scheme + "://" + u.Host
	l.mu.Lock()
	p, ok := l.seen[origin]
	l.mu.Unlock()
	if ok && time.Now().Before(p.until) {
		return p.kind
	}
	kind, up := probeLocalServer(ctx, origin, auth)
	if ctx.Err() != nil {
		return kind
	}
	keep := localProbeKeep
	switch {
	case !up:
		keep = localProbeDown
	case kind == "":
		keep = localProbeOther
	}
	l.mu.Lock()
	if l.seen == nil {
		l.seen = map[string]localProbe{}
	}
	l.seen[origin] = localProbe{kind, time.Now().Add(keep)}
	l.mu.Unlock()
	return kind
}

// OllamaAt reports whether baseURL is an Ollama on the user's own computer or
// network. Its Responses address only turns a request into a chat one, and
// has no twin that takes a context size, so a model there is asked in chat
// form whatever the provider's setting says.
func OllamaAt(baseURL, apiKey string) bool {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || !mayBeLocalModelServer(u) || !strings.HasSuffix(strings.TrimRight(u.Path, "/"), "/v1") {
		return false
	}
	auth := ""
	if apiKey != "" {
		auth = "Bearer " + apiKey
	}
	return localServers.kind(context.Background(), u, auth) == localOllama
}

// probeLocalServer: Ollama says so at its root, and nothing that only
// speaks its API does (a gateway answers /api/version and /api/tags too).
// llama.cpp and vLLM sign their model list, LM Studio has a list of its own.
func probeLocalServer(ctx context.Context, origin, auth string) (kind string, up bool) {
	ctx, cancel := context.WithTimeout(ctx, localProbeTimeout)
	defer cancel()
	status, body, err := localGet(ctx, origin+"/", auth)
	if err != nil {
		return "", false
	}
	if status == http.StatusOK && strings.HasPrefix(strings.TrimSpace(string(body)), "Ollama is running") {
		return localOllama, true
	}
	var list struct {
		Data []struct {
			OwnedBy string `json:"owned_by"`
			State   string `json:"state"`
			Arch    string `json:"arch"`
		} `json:"data"`
	}
	if status, body, err = localGet(ctx, origin+"/v1/models", auth); err == nil && status == http.StatusOK && json.Unmarshal(body, &list) == nil && len(list.Data) > 0 {
		owner := list.Data[0].OwnedBy
		for _, m := range list.Data {
			if m.OwnedBy != owner {
				owner = ""
			}
		}
		switch owner {
		case "llamacpp":
			return localLlamaCpp, true
		case "vllm":
			return localVLLM, true
		}
	}
	list.Data = nil
	if status, body, err = localGet(ctx, origin+"/api/v0/models", auth); err == nil && status == http.StatusOK && json.Unmarshal(body, &list) == nil && len(list.Data) > 0 && list.Data[0].State != "" && list.Data[0].Arch != "" {
		return localLMStudio, true
	}
	return "", true
}

func localGet(ctx context.Context, url, auth string) (int, []byte, error) {
	return localCall(ctx, http.MethodGet, url, auth, nil)
}

// localCall is one small request of our own to a local server.
func localCall(ctx context.Context, method, url, auth string, body []byte) (int, []byte, error) {
	var r io.Reader
	if body != nil {
		r = strings.NewReader(string(body))
	}
	req, err := http.NewRequestWithContext(ctx, method, url, r)
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	resp, err := localProbeClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	return resp.StatusCode, b, err
}

type localNoticeKey struct{}

// WithLocalModelNotice has notice called when a model request made with the
// context goes to a model server on the user's own computer or network,
// before it is sent.
func WithLocalModelNotice(ctx context.Context, notice func()) context.Context {
	return context.WithValue(ctx, localNoticeKey{}, notice)
}

type localModelKey struct{}

// localHeaderLimit is how long a request may wait for its first answer:
// ms as it is, but for a local model server an hour in place of the five
// minutes that is only the default. A limit the user chose holds.
func localHeaderLimit(ctx context.Context, ms float64) float64 {
	if ms == defaultLLMTimeoutMs && ctx.Value(localModelKey{}) != nil {
		return maxLLMTimerMs
	}
	return ms
}

// LocalModelFetch is next for model requests, which knows a model server on
// the user's own computer or network: it gives one the time it needs, and
// asks Ollama for a context that holds the request (ollama.go).
func LocalModelFetch(next func(*http.Request) (*http.Response, error)) func(*http.Request) (*http.Response, error) {
	return func(req *http.Request) (*http.Response, error) {
		if req.Method != http.MethodPost || !mayBeLocalModelServer(req.URL) {
			return next(req)
		}
		ctx := req.Context()
		kind := localServers.kind(ctx, req.URL, req.Header.Get("Authorization"))
		if kind == "" {
			return next(req)
		}
		if notice, ok := ctx.Value(localNoticeKey{}).(func()); ok && notice != nil {
			notice()
		}
		req = req.WithContext(context.WithValue(ctx, localModelKey{}, kind))
		if kind == localOllama && strings.HasSuffix(req.URL.Path, "/v1/chat/completions") {
			return ollamaChat(req, next)
		}
		return next(req)
	}
}
