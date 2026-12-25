package providers

// stream.go (B36): the two fetches the Responses / Anthropic proxy routes
// make, with the response body left open for the caller to stream:
//
//   - Bare is the OpenAI SDK's fetch, a bare globalThis.fetch in Node's main
//     process (GlobalProxyRoutingDispatcher: the proxy / IPv4 / CA
//     dispatcher of the network settings, no settings User-Agent, no retry,
//     no header timeout). The SDK's own retries and timeout are the
//     caller's (internal/llmproxy).
//   - Net is networkFetch: the settings' User-Agent, retries of a retryable
//     status or a failed connection, and the header timeout.
//
// Preflight answers up front whether a request is one this port sends the
// way undici would (URL, headers, proxy settings), so a route can still
// defer to Node before it writes anything.

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"database/sql"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// StreamRequest is one upstream request: the method (POST when empty),
// the URL, the header pairs in send order, and the body (POST only).
type StreamRequest struct {
	Method  string
	URL     string
	Headers [][2]string
	Body    []byte
	// TimeoutMs / Retries are Net's almaTimeoutMs / almaRetryAttempts
	// (nil = the network settings'): a timeout <= 0 is no header timer,
	// any other is clamped into [1s, 1h] and its error names the
	// per-request source; retries are clamped into [0, 10].
	TimeoutMs *float64
	Retries   *int
	// LLM marks a model call (withLLMRequestDefaults): what TimeoutMs and
	// Retries leave nil is network.llmTimeout and no retries, not the
	// general 30s timer and 3 retries. A reasoning model answering a
	// non-streaming call sends no header until it is done, so under the
	// general timer every attempt was cancelled at 30s and sent again
	// (X: @AnderLu29).
	LLM bool
}

// StreamResponse is a response whose body is still to be read. Body is
// decoded (gzip / deflate); a read that fails because the connection broke
// returns ErrTerminated, one that fails because ctx ended returns ctx's
// error. Closing Body releases the request.
type StreamResponse struct {
	Status     int
	StatusText string
	Header     http.Header
	Body       io.ReadCloser
}

// OK is response.ok.
func (r *StreamResponse) OK() bool { return r.Status >= 200 && r.Status <= 299 }

// ErrTerminated is undici's body error when the connection breaks
// mid-body (TypeError: terminated).
var ErrTerminated = errors.New("terminated")

// Unported reports an error that means "this request is Node's to send":
// a URL or header undici would treat differently, a "system" proxy this
// side cannot resolve, a fractional retry count.
func Unported(err error) bool {
	return errors.Is(err, errUnported) || errors.Is(err, errSystemProxy)
}

// FetchFailure is the message of a rejected fetch ("fetch failed", or
// networkFetch's header timeout).
func FetchFailure(err error) (string, bool) {
	var fe *fetchError
	if errors.As(err, &fe) {
		return fe.msg, true
	}
	return "", false
}

// Streamer sends the proxy routes' upstream requests with the stored
// network settings.
type Streamer struct {
	DB func() *sql.DB
	// ResolveSystemProxy answers network.proxy type "system" (as
	// LLMFetchOptions does); nil makes Preflight refuse such settings.
	ResolveSystemProxy func(ctx context.Context, target string) (string, error)
	// NodeLogsRequests makes Preflight refuse a networkFetch request while
	// network.requestLog is on: networkFetch appends each attempt to
	// network-requests.log, which the Streamer does not write.
	NodeLogsRequests bool
	// sleep waits between networkFetch's retries (tests).
	sleep func(ctx context.Context, d time.Duration)
}

type streamPlan struct {
	method    string
	u         *url.URL
	h         http.Header
	client    *http.Client
	timeoutMs float64
	retries   int
	perReq    bool // the timeout is the request's own (llmTimeoutMessage)
	proxyDesc string
}

func (s *Streamer) plan(ctx context.Context, plain bool, req StreamRequest) (*streamPlan, error) {
	u, ok := parseFetchURL(req.URL)
	if !ok {
		return nil, unportedBecause("request URL")
	}
	set := defaultNetSettings()
	if s.DB != nil {
		if db := s.DB(); db != nil {
			set = loadNetSettings(ctx, db)
		}
	}
	if s.NodeLogsRequests && !plain && set.RequestLog {
		return nil, unportedBecause("request log on")
	}
	loopback := isLoopbackHost(u.Hostname())
	ua := ""
	if !loopback && !plain {
		ua = set.UserAgent
	}
	if !loopback {
		set.bypassProxy(u)
	}
	if !loopback && set.Proxy.Enabled && set.Proxy.Type == "system" && s.ResolveSystemProxy != nil {
		set.Proxy = proxySettings{}
		if uri, err := s.ResolveSystemProxy(ctx, u.Scheme+"://"+u.Host); err == nil && uri != "" {
			if p, ok := proxySettingsFromURI(uri); ok {
				set.Proxy = p
			}
		}
	}
	list := make([]header, len(req.Headers))
	for i, kv := range req.Headers {
		list[i] = header{kv[0], kv[1]}
	}
	h, err := buildHeaders(list, ua)
	if err != nil {
		return nil, err
	}
	method := req.Method
	if method == "" {
		method = http.MethodPost
	}
	if method != http.MethodPost && method != http.MethodGet {
		return nil, unportedBecause("method")
	}
	p := &streamPlan{method: method, u: u, h: h, timeoutMs: jsClamp(set.TimeoutMs, 1000, 300000)}
	if plain {
		p.timeoutMs = 0
	} else {
		if set.Retries != math.Trunc(set.Retries) {
			return nil, unportedBecause("fractional retries")
		}
		p.retries = int(set.Retries)
		timeoutMs := req.TimeoutMs
		if req.LLM {
			p.retries = 0
			if timeoutMs == nil {
				t := localHeaderLimit(ctx, set.LLMTimeoutMs)
				timeoutMs = &t
			}
		}
		if req.Retries != nil {
			p.retries = int(jsClamp(float64(*req.Retries), 0, 10))
		}
		if timeoutMs != nil {
			p.perReq = true
			if t := *timeoutMs; t <= 0 || math.IsNaN(t) {
				p.timeoutMs = 0
			} else {
				p.timeoutMs = jsClamp(t, 1000, maxLLMTimerMs)
			}
		}
	}
	tr, err := transportFor(set, loopback)
	if err != nil {
		return nil, err
	}
	if !loopback {
		p.proxyDesc = describeProxyServer(set.Proxy)
	}
	p.client = &http.Client{Transport: tr, CheckRedirect: checkRedirect}
	return p, nil
}

// Preflight reports whether req can be sent from Go (nil) or must be left
// to Node (an error Unported recognizes). plain is Bare's request.
func (s *Streamer) Preflight(ctx context.Context, plain bool, req StreamRequest) error {
	_, err := s.plan(ctx, plain, req)
	return err
}

// Bare is one globalThis.fetch(url, { method: 'POST', headers, body }).
// ctx aborts it, body included.
func (s *Streamer) Bare(ctx context.Context, req StreamRequest) (*StreamResponse, error) {
	p, err := s.plan(ctx, true, req)
	if err != nil {
		return nil, err
	}
	return s.attempt(ctx, p, req.Body)
}

// Net is networkFetch(url, { method: 'POST', headers, body, signal }): ctx
// aborts the attempts, the waits between them and the body.
func (s *Streamer) Net(ctx context.Context, req StreamRequest) (*StreamResponse, error) {
	p, err := s.plan(ctx, false, req)
	if err != nil {
		return nil, err
	}
	sleep := s.sleep
	if sleep == nil {
		sleep = func(ctx context.Context, d time.Duration) {
			t := time.NewTimer(d)
			defer t.Stop()
			select {
			case <-t.C:
			case <-ctx.Done():
			}
		}
	}
	var lastErr error
	for attempt := 0; attempt <= p.retries; attempt++ {
		res, err := s.attempt(ctx, p, req.Body)
		if cerr := ctx.Err(); cerr != nil {
			if res != nil {
				res.Body.Close()
			}
			return nil, cerr
		}
		wait, _ := retryWait(attempt, 0, nil, time.Now())
		if err == nil {
			if !retryable(res.Status) || attempt == p.retries {
				return res, nil
			}
			w, ok := retryWait(attempt, res.Status, res.Header, time.Now())
			if !ok {
				return res, nil
			}
			wait = w
			io.Copy(io.Discard, res.Body)
			res.Body.Close()
		} else {
			var fe *fetchError
			if !errors.As(err, &fe) {
				return nil, err
			}
			lastErr = err
			if attempt == p.retries {
				return nil, err
			}
		}
		sleep(ctx, wait)
		if cerr := ctx.Err(); cerr != nil {
			return nil, cerr
		}
	}
	if lastErr == nil {
		lastErr = &fetchError{"Network request failed"}
	}
	return nil, lastErr
}

func (s *Streamer) attempt(ctx context.Context, p *streamPlan, body []byte) (*StreamResponse, error) {
	actx, cancel := context.WithCancel(ctx)
	var mu sync.Mutex
	done, fired := false, false
	stopTimer := func() {}
	if p.timeoutMs > 0 {
		timer := time.AfterFunc(time.Duration(p.timeoutMs*float64(time.Millisecond)), func() {
			mu.Lock()
			if !done {
				fired = true
				cancel()
			}
			mu.Unlock()
		})
		stopTimer = func() { timer.Stop() }
	}
	var rb io.Reader
	if p.method == http.MethodPost {
		rb = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(actx, p.method, p.u.String(), rb)
	if err != nil {
		stopTimer()
		cancel()
		return nil, errUnported
	}
	req.Header = p.h.Clone()
	if p.method == http.MethodPost && req.Header.Get("Content-Type") == "" {
		req.Header.Set("Content-Type", "text/plain;charset=UTF-8")
	}
	resp, err := p.client.Do(req)
	mu.Lock()
	done = true
	timedOut := fired
	mu.Unlock()
	stopTimer()
	if timedOut {
		if err == nil {
			resp.Body.Close()
		}
		cancel()
		var msg string
		if p.perReq {
			msg = llmTimeoutMessage(p.timeoutMs)
		} else {
			msg = timeoutMessage(p.timeoutMs)
		}
		if p.proxyDesc != "" {
			msg += " [via " + p.proxyDesc + "]"
		}
		return nil, &fetchError{msg}
	}
	if err != nil {
		cancel()
		if cerr := ctx.Err(); cerr != nil {
			return nil, cerr
		}
		return nil, &fetchError{"fetch failed"}
	}
	return &StreamResponse{
		Status:     resp.StatusCode,
		StatusText: statusText(resp.Status, resp.StatusCode),
		Header:     resp.Header,
		Body:       &streamBody{ctx: ctx, raw: resp.Body, cancel: cancel, codings: resp.Header.Get("Content-Encoding"), status: resp.StatusCode},
	}, nil
}

// streamBody decodes the body as undici does for Content-Encoding, as it
// is read.
type streamBody struct {
	ctx     context.Context
	raw     io.ReadCloser
	cancel  context.CancelFunc
	codings string
	status  int
	r       io.Reader
	once    sync.Once
}

func (b *streamBody) setup() {
	var r io.Reader = b.raw
	if b.status == 204 || b.status == 304 {
		b.r = r
		return
	}
	codings := strings.Split(b.codings, ",")
	for i := len(codings) - 1; i >= 0; i-- {
		switch strings.ToLower(strings.TrimSpace(codings[i])) {
		case "", "identity":
		case "gzip", "x-gzip":
			r = &lazyReader{open: func(src io.Reader) func() (io.Reader, error) {
				return func() (io.Reader, error) { return gzip.NewReader(src) }
			}(r)}
		case "deflate":
			r = &lazyReader{open: func(src io.Reader) func() (io.Reader, error) {
				return func() (io.Reader, error) {
					br := bufio.NewReader(src)
					head, _ := br.Peek(2)
					if len(head) == 2 && head[0]&0x0f == 8 && (uint16(head[0])<<8|uint16(head[1]))%31 == 0 {
						return zlib.NewReader(br)
					}
					return flate.NewReader(br), nil
				}
			}(r)}
		default:
			// br, zstd: this side asks for gzip / deflate only.
			r = errReader{ErrTerminated}
		}
	}
	b.r = r
}

func (b *streamBody) Read(p []byte) (int, error) {
	b.once.Do(b.setup)
	n, err := b.r.Read(p)
	if err != nil && err != io.EOF {
		if cerr := b.ctx.Err(); cerr != nil {
			err = cerr
		} else {
			err = ErrTerminated
		}
	}
	return n, err
}

func (b *streamBody) Close() error {
	err := b.raw.Close()
	b.cancel()
	return err
}

type lazyReader struct {
	open func() (io.Reader, error)
	r    io.Reader
	err  error
}

func (l *lazyReader) Read(p []byte) (int, error) {
	if l.r == nil && l.err == nil {
		l.r, l.err = l.open()
		if l.err == io.EOF {
			l.err = io.ErrUnexpectedEOF
		}
	}
	if l.err != nil {
		return 0, l.err
	}
	return l.r.Read(p)
}

type errReader struct{ err error }

func (e errReader) Read([]byte) (int, error) { return 0, e.err }

// errUnportedSDKFetch is a request FetchFunc would not send; it matches
// ErrUnportedFetch, and the AI SDK port keeps it as the call's cause.
type errUnportedSDKFetch struct{ err error }

func (e *errUnportedSDKFetch) Error() string { return "netfetch: unported request: " + e.err.Error() }
func (e *errUnportedSDKFetch) Unwrap() error { return ErrUnportedFetch }

// FetchFunc is Net as an AI SDK fetch (getAIModel's provider fetch,
// withLLMRequestDefaults(networkFetch)): the settings' User-Agent,
// network.llmTimeout and no transport retries. A request this port does not send (another method, an unported
// URL, header or proxy setting) fails before anything leaves with an
// error matching ErrUnportedFetch.
func (s *Streamer) FetchFunc() func(*http.Request) (*http.Response, error) {
	return WithMultiKeyRotation(LocalModelFetch(func(req *http.Request) (*http.Response, error) { // G399
		if req.Method != http.MethodPost {
			return nil, &errUnportedSDKFetch{errors.New("method " + req.Method)}
		}
		var body []byte
		if req.Body != nil {
			b, err := io.ReadAll(req.Body)
			req.Body.Close()
			if err != nil {
				return nil, err
			}
			body = b
		}
		names := make([]string, 0, len(req.Header))
		for k := range req.Header {
			names = append(names, k)
		}
		sort.Strings(names)
		var hs [][2]string
		for _, k := range names {
			for _, v := range req.Header[k] {
				hs = append(hs, [2]string{strings.ToLower(k), v})
			}
		}
		res, err := s.Net(req.Context(), StreamRequest{URL: req.URL.String(), Headers: hs, Body: body, LLM: true})
		if err != nil {
			if Unported(err) {
				return nil, &errUnportedSDKFetch{err}
			}
			return nil, err
		}
		return &http.Response{
			StatusCode: res.Status,
			Status:     strconv.Itoa(res.Status) + " " + res.StatusText,
			Header:     res.Header,
			Body:       res.Body,
			Request:    req,
		}, nil
	}))
}
