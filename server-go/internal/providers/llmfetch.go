package providers

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

// The fetch a chat turn's provider uses (B4): Node's networkFetch with
// streamTurn's llmRequestHints — the header timer is network.llmTimeout
// (0 = none) and there is no transport retry — plus the request log.

const (
	defaultLLMTimeoutMs = 300_000   // DEFAULT_LLM_TIMEOUT_MS
	maxLLMTimerMs       = 3_600_000 // MAX_LLM_TIMER_MS
	requestLogFile      = "network-requests.log"
	requestLogMaxBytes  = 5 * 1024 * 1024
	hintTimeoutHeader   = "X-Alma-Timeout-Ms"
	hintRetryHeader     = "X-Alma-Retry-Attempts"
	hintServiceTier     = "X-Alma-Service-Tier"
)

// normalizeLlmTimer: 0 stays 0, anything else is clamped into [10s, 1h]; NaN falls back.
func normalizeLLMTimer(n, fallback float64) float64 {
	if math.IsNaN(n) || math.IsInf(n, 0) {
		return fallback
	}
	if n <= 0 {
		return 0
	}
	return jsClamp(n, 10_000, maxLLMTimerMs)
}

// LLMFetchOptions configures LLMFetch.
type LLMFetchOptions struct {
	DB func() *sql.DB
	// DataDir holds network-requests.log ("" = console and debug stream only).
	DataDir string
	// Debug, when set, receives each request-log line for the SSE debug
	// stream (emitSSEDebug(stamped, 'api')).
	Debug func(line string)
	// ResolveSystemProxy (B10) answers network.proxy type "system": the
	// proxy URL Node's SystemProxyDispatcher uses for target, or "" for
	// direct (nodebridge.Client.ResolveProxy). Nil, or an error, is direct,
	// as Node goes direct when Chromium's lookup fails.
	ResolveSystemProxy func(ctx context.Context, target string) (string, error)
}

// systemProxy is SystemProxyDispatcher's choice for req: the proxy Node
// resolved for its origin, or a disabled proxy (direct, keeping the IPv4 pin
// and the custom CA like Node's `direct` agent).
func (o LLMFetchOptions) systemProxy(req *http.Request) proxySettings {
	if o.ResolveSystemProxy == nil {
		return proxySettings{}
	}
	uri, err := o.ResolveSystemProxy(req.Context(), req.URL.Scheme+"://"+req.URL.Host)
	if err != nil || uri == "" {
		return proxySettings{}
	}
	if p, ok := proxySettingsFromURI(uri); ok {
		return p
	}
	return proxySettings{}
}

// proxySettingsFromURI is network.ts proxySettingsFromUri.
func proxySettingsFromURI(uri string) (proxySettings, bool) {
	u, err := url.Parse(uri)
	if err != nil || u.Hostname() == "" {
		return proxySettings{}, false
	}
	p := proxySettings{Enabled: true, Type: "http", Host: u.Hostname()}
	switch u.Scheme {
	case "socks5":
		p.Type = "socks5"
	case "https":
		p.Type = "https"
	}
	if n, err := strconv.Atoi(u.Port()); err == nil && n > 0 {
		p.Port = n
	} else if p.Type == "https" {
		p.Port = 443
	} else {
		p.Port = 80
	}
	if u.User != nil {
		p.Username = u.User.Username()
		p.Password, _ = u.User.Password()
	}
	return p, true
}

// ErrInvalidURL is the TypeError `new URL()` throws for a string it cannot
// parse (ERR_INVALID_URL). The AI SDK hands it on as it is (not "fetch
// failed"). Node throws it for a manual http(s) proxy whose port is not an
// integer (errInvalidProxyURL) and for a custom openai-chat provider with no
// baseURL (createOpenAICompatible's url(): internal/turns).
var ErrInvalidURL error = nodeTypeError{msg: "Invalid URL", code: "ERR_INVALID_URL"}

// errInvalidProxyURL is the TypeError Node's networkFetch throws for a manual
// http(s) proxy whose port is not an integer (8080.5 survives
// normalizeProxySettings): undici's ProxyAgent cannot parse
// http://host:8080.5, so getDispatcher fails before any request is made.
var errInvalidProxyURL = ErrInvalidURL

// nodeTypeError is a Node TypeError, with a system error code or none.
type nodeTypeError struct{ msg, code string }

// NodeTypeError is a TypeError with message msg and code ("" for none), as
// a turn error: name "TypeError", details.code from code.
func NodeTypeError(msg, code string) error { return nodeTypeError{msg: msg, code: code} }

func (e nodeTypeError) Error() string { return e.msg }
func (e nodeTypeError) Name() string  { return "TypeError" }
func (e nodeTypeError) Code() string  { return e.code }

// invalidProxyURL: getProxyDispatcher reaches createHttpProxyDispatcher
// (enabled, a host, a port) with a port no URL accepts. A socks5 proxy takes
// the port as a number and fails differently (it stays in Node: b5:proxy-port).
func invalidProxyURL(p proxySettings) bool {
	return p.Enabled && p.Host != "" && p.Port < 0 && (p.Type == "http" || p.Type == "https")
}

// LLMFetch is networkFetch(url, { headers: llmRequestHints() }) as a fetch
// for the AI SDK port.
func LLMFetch(o LLMFetchOptions) func(*http.Request) (*http.Response, error) {
	return WithMultiKeyRotation(LocalModelFetch(func(req *http.Request) (*http.Response, error) { // G399
		s := defaultNetSettings()
		if o.DB != nil {
			if db := o.DB(); db != nil {
				s = loadNetSettings(req.Context(), db)
			}
		}
		loopback := isLoopbackHost(req.URL.Hostname())
		if s.UserAgent != "" && !loopback {
			req.Header.Set("User-Agent", s.UserAgent)
		} else if ua, ok := magpieAgentUA(req.Header); ok {
			req.Header.Set("User-Agent", ua)
		}
		if !loopback {
			s.bypassProxy(req.URL)
		}
		if !loopback && s.Proxy.Enabled && s.Proxy.Type == "system" {
			s.Proxy = o.systemProxy(req)
		}
		if !loopback && invalidProxyURL(s.Proxy) {
			return nil, errInvalidProxyURL
		}
		proxyDesc := ""
		if !loopback {
			proxyDesc = describeProxyServer(s.Proxy)
		}
		var rt http.RoundTripper = envTransport
		if tr, err := transportFor(s, loopback); err == nil {
			rt = tr
		}
		client := &http.Client{Transport: rt, CheckRedirect: checkRedirect}
		// The hint's timeout: <= 0 is no header timer, else clamp(1s, 1h).
		// A call's own x-alma-timeout-ms (the compaction summary's 300000)
		// replaces network.llmTimeout, and the hint headers never reach the
		// provider (takeFetchHintHeaders). x-alma-retry-attempts is dropped:
		// this fetch never retries.
		timeoutMs := s.LLMTimeoutMs
		if v := req.Header.Get(hintTimeoutHeader); v != "" {
			if n, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && !math.IsNaN(n) && !math.IsInf(n, 0) {
				timeoutMs = n
			}
		}
		if req.Header.Get(hintTimeoutHeader) != "" || req.Header.Get(hintRetryHeader) != "" {
			req = req.Clone(req.Context())
			req.Header.Del(hintTimeoutHeader)
			req.Header.Del(hintRetryHeader)
		}
		if req.Header.Get(hintServiceTier) != "" {
			req = withServiceTier(req)
		}
		timeoutMs = localHeaderLimit(req.Context(), timeoutMs)
		if timeoutMs <= 0 {
			timeoutMs = 0
		} else {
			timeoutMs = jsClamp(timeoutMs, 1_000, maxLLMTimerMs)
		}
		var logPrefix string
		if s.RequestLog {
			logPrefix = fmt.Sprintf("%s %s%s", strings.ToUpper(orGET(req.Method)), req.URL.Host, req.URL.Path)
			if proxyDesc != "" {
				logPrefix += " via=" + proxyDesc
			}
		}

		ctx, cancel := context.WithCancel(req.Context())
		var mu sync.Mutex
		done, fired := false, false
		var timer *time.Timer
		if timeoutMs > 0 {
			timer = time.AfterFunc(time.Duration(timeoutMs*float64(time.Millisecond)), func() {
				mu.Lock()
				if !done {
					fired = true
					cancel()
				}
				mu.Unlock()
			})
		}
		started := time.Now()
		resp, err := client.Do(req.WithContext(ctx))
		mu.Lock()
		done = true
		timedOut := fired
		mu.Unlock()
		if timer != nil {
			timer.Stop()
		}
		elapsed := time.Since(started).Milliseconds()
		if timedOut {
			if err == nil {
				resp.Body.Close()
			}
			cancel()
			o.logRequest(logPrefix, fmt.Sprintf("attempt 1/1 timeout=%sms -> FAILED after %dms: header timeout", fmtMs(timeoutMs), elapsed))
			// createAbortController's reason, which fetch rejects with.
			msg := llmTimeoutMessage(timeoutMs)
			if proxyDesc != "" {
				msg += " [via " + proxyDesc + "]"
			}
			return nil, errors.New(msg)
		}
		if err != nil {
			cancel()
			why := err.Error()
			if req.Context().Err() != nil {
				why = "aborted by caller"
			}
			o.logRequest(logPrefix, fmt.Sprintf("attempt 1/1 timeout=%sms -> FAILED after %dms: %s", fmtMs(timeoutMs), elapsed, why))
			if pt := (*proxyTunnelError)(nil); errors.As(err, &pt) && req.Context().Err() == nil {
				return nil, requestCancelledError{cause: pt}
			}
			return nil, err
		}
		o.logRequest(logPrefix, fmt.Sprintf("attempt 1/1 timeout=%sms -> HTTP %d headers in %dms", fmtMs(timeoutMs), resp.StatusCode, elapsed))
		resp.Body = &cancelOnClose{ReadCloser: resp.Body, cancel: cancel}
		return resp, nil
	}))
}

func orGET(m string) string {
	if m == "" {
		return "GET"
	}
	return m
}

func fmtMs(ms float64) string { return fmt.Sprint(ms) }

// llmTimeoutMessage is the header-timeout error under a per-request timeout
// (describeTimeoutSource with almaTimeoutMs set).
func llmTimeoutMessage(ms float64) string {
	return fmt.Sprintf("Request timeout: no response headers within %ds (per-request timeout; AI generation uses network.llmTimeout — Settings → Network → AI Generation Timeouts, 10s–%dh, 0 = no limit)",
		int(math.Floor(ms/1000+0.5)), maxLLMTimerMs/3_600_000)
}

type cancelOnClose struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c *cancelOnClose) Close() error {
	err := c.ReadCloser.Close()
	c.cancel()
	return err
}

var requestLogMu sync.Mutex

// logRequest is network.ts logRequest: console, debug stream, and the log
// file, rotated once (.1) past 5 MB.
func (o LLMFetchOptions) logRequest(prefix, rest string) {
	if prefix == "" {
		return
	}
	line := prefix + " " + rest
	stamped := time.Now().UTC().Format("2006-01-02T15:04:05.000Z") + " " + line
	log.Printf("[net] %s", line)
	if o.Debug != nil {
		o.Debug(stamped)
	}
	if o.DataDir == "" {
		return
	}
	file := filepath.Join(o.DataDir, requestLogFile)
	requestLogMu.Lock()
	defer requestLogMu.Unlock()
	if st, err := os.Stat(file); err == nil && st.Size() > requestLogMaxBytes {
		_ = os.Rename(file, file+".1")
	}
	f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		log.Printf("[net] request log write failed: %v", err)
		return
	}
	defer f.Close()
	if _, err := f.WriteString(stamped + "\n"); err != nil {
		log.Printf("[net] request log write failed: %v", err)
	}
}

// withServiceTier is network-hints.ts applyServiceTierHint: the hint is
// taken off and, for "priority", service_tier goes on a JSON body that
// names a model and no tier of its own (Fast on a gateway's model).
func withServiceTier(req *http.Request) *http.Request {
	tier := req.Header.Get(hintServiceTier)
	req = req.Clone(req.Context())
	req.Header.Del(hintServiceTier)
	if tier != "priority" || req.Body == nil || req.Body == http.NoBody {
		return req
	}
	raw, err := io.ReadAll(req.Body)
	req.Body.Close()
	body := raw
	if err == nil {
		if v, perr := jsonx.Parse(raw); perr == nil {
			if o, ok := jsonx.AsObject(v); ok {
				if _, named := o.Val("model").(string); named && !o.Has("service_tier") {
					o.Set("service_tier", tier)
					body = jsonx.Marshal(o)
				}
			}
		}
	}
	req.Body = io.NopCloser(bytes.NewReader(body))
	req.ContentLength = int64(len(body))
	req.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(body)), nil }
	return req
}
