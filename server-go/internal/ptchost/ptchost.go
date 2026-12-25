// Package ptchost is the run_script (PTC) session in Go (G3c step 4,
// PLAN.md): tools/ptcSession.ts's registry, the open and close of
// tools/ptcExecutorTool.ts (ptcOpenSession, ptcCloseSession), and the
// session half of POST /api/tools/invoke and GET /api/tools/list.
//
// An invoke whose tool the session's turn runs natively (Read, Glob, Grep)
// is answered in Go (Context.Native, turns/ptc_invoke.go): the healed
// input, the ptc_inner_call broadcasts and the call's record as Node makes
// them.
//
// A native run_script (turns/native_runscript.go) opens its session here.
// The sandbox's almaTool() and listTools() calls that carry the session's id
// and token are answered by forwarding each request to Node as it came, with
// the session's context in X-Alma-Go-Ptc (Node runs the tool in the turn's
// tool set, heals its input, sets its workspace and broadcasts
// ptc_inner_call), and Node hands back the call's record in
// X-Alma-Go-Ptc-Call, already in the result's toolCalls shape. Close builds
// the result's toolCalls, savedTokens and note from those records and
// records the run in ptc-stats.json (ptcstats.RecordRun).
//
// Every other request (ad-hoc mode, a session Go does not hold, a bad
// token) defers to Node, which answers as before (401 for a session it does
// not know either).
package ptchost

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"strconv"
	"sync"
	"time"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/ptcstats"
	"github.com/yetone/alma/server-go/internal/router"
)

// Group is the routes' kill-switch name (ALMA_GO_ROUTES): off, Node
// answers every invoke and list, so a Go session's calls fail with 401.
// The turn side's own switch is Node's (no `ptc` template in the native
// tools config).
const Group = "ptc-session"

// Header names on the forwarded request and Node's answer. Both are
// bridge headers: the proxy drops a client's copies, and Node reads them
// only on a request carrying the bridge secret.
const (
	ContextHeader = "X-Alma-Go-Ptc"
	CallHeader    = "X-Alma-Go-Ptc-Call"
)

// sessionTTL is SESSION_TTL_MS: an open session older than this is dropped
// (a close or discard always ends one; this only bounds a leak).
const sessionTTL = 10 * time.Minute

// Context is PtcSessionContext plus the Go turn the session belongs to.
type Context struct {
	ThreadID, MessageID, Source, ParentToolCallID, TurnID string
	// Native (G3c step 4b), set by the turn, answers an invoke whose tool
	// the turn runs natively: the response body and the call's record (the
	// toolCalls element). ok false forwards the call to Node.
	Native func(ctx context.Context, body []byte) (answer, record []byte, ok bool)
	// List (PM-501), set by the turn, is the body of the session's
	// listTools(); ok false asks Node.
	List func(ctx context.Context) (body []byte, ok bool)
}

type session struct {
	token   string
	ctx     Context
	created time.Time
	calls   []call
}

type call struct {
	raw          []byte // the toolCalls element, as Node wrote it
	resultTokens float64
}

// Host holds the open sessions and forwards their calls to Node.
type Host struct {
	// Node is Node's host:port; Secret the bridge secret.
	Node   func() string
	Secret string
	// All answers GET /api/tools/list without a session (every available
	// tool, listPtcTools over resolveAllAvailableTools()): the body, or
	// ok=false for Node's (G22).
	All func(ctx context.Context) (body []byte, ok bool)
	// NodeAs (G427), when set, is Node for a forward, with why it is
	// forwarded (a fixed phrase: "almaTool Bash", "listTools") for the
	// wake reason.
	NodeAs func(why string) string

	mu       sync.Mutex
	sessions map[string]*session
	rp       *httputil.ReverseProxy
}

// New returns a Host. transport is the loopback transport to Node.
func New(node func() string, secret string, transport http.RoundTripper) *Host {
	h := &Host{Node: node, Secret: secret, sessions: map[string]*session{}}
	h.rp = &httputil.ReverseProxy{
		Rewrite:        h.rewrite,
		FlushInterval:  -1,
		Transport:      transport,
		ModifyResponse: h.modifyResponse,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if r.Context().Err() != nil {
				return // the sandbox went away
			}
			log.Printf("[PTC] forward %s %s: %v", r.Method, r.URL.Path, err)
			httpx.Error(w, r, http.StatusBadGateway, "Alma server unavailable: "+err.Error())
		},
		ErrorLog: log.New(log.Writer(), "[ptc] ", log.LstdFlags),
	}
	return h
}

// Open is ptcSessionManager.create: id ptc-<ms>-<12 hex>, a 64-hex token.
func (h *Host) Open(c Context) (id, token string) {
	var idb [6]byte
	var tb [32]byte
	_, _ = rand.Read(idb[:])
	_, _ = rand.Read(tb[:])
	now := time.Now()
	id = "ptc-" + strconv.FormatInt(now.UnixMilli(), 10) + "-" + hex.EncodeToString(idb[:])
	token = hex.EncodeToString(tb[:])
	h.mu.Lock()
	defer h.mu.Unlock()
	for k, s := range h.sessions {
		if now.Sub(s.created) > sessionTTL {
			delete(h.sessions, k)
		}
	}
	h.sessions[id] = &session{token: token, ctx: c, created: now}
	return id, token
}

// Discard ends a session whose run failed, without a record.
func (h *Host) Discard(id string) {
	h.mu.Lock()
	delete(h.sessions, id)
	h.mu.Unlock()
}

// Closed is ptcCloseSession's answer.
type Closed struct {
	ToolCalls   json.RawMessage // a JSON array, [] when there were none
	SavedTokens float64
	Note        string
}

// Close is ptcCloseSession: ends the session, records the run and returns
// the result's per-call detail, savedTokens and note.
func (h *Host) Close(id string, stdoutTokens int) Closed {
	h.mu.Lock()
	s := h.sessions[id]
	delete(h.sessions, id)
	var calls []call
	if s != nil {
		calls = s.calls
	}
	h.mu.Unlock()
	var buf bytes.Buffer
	buf.WriteByte('[')
	var resultTokens float64
	for i, c := range calls {
		if i > 0 {
			buf.WriteByte(',')
		}
		buf.Write(c.raw)
		resultTokens += c.resultTokens
	}
	buf.WriteByte(']')
	saved := resultTokens - float64(stdoutTokens)
	if saved < 0 {
		saved = 0
	}
	ptcstats.RecordRun(len(calls), int(resultTokens), stdoutTokens)
	return Closed{
		ToolCalls:   buf.Bytes(),
		SavedTokens: saved,
		Note: fmt.Sprintf("Only stdout is shown to you; %d tool result(s) (~%s tokens) stayed in the sandbox, saving ~%s context tokens.",
			len(calls), jsonx.FormatNumber(resultTokens), jsonx.FormatNumber(saved)),
	}
}

// verify is ptcSessionManager.verify (constant-time token compare).
func (h *Host) verify(id, token string) (Context, bool) {
	if id == "" || token == "" {
		return Context{}, false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.sessions[id]
	if s == nil || len(s.token) != len(token) || subtle.ConstantTimeCompare([]byte(s.token), []byte(token)) != 1 {
		return Context{}, false
	}
	return s.ctx, true
}

func (h *Host) record(id string, raw []byte) {
	var rec struct {
		ResultTokens float64 `json:"resultTokens"`
	}
	if json.Unmarshal(raw, &rec) != nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if s := h.sessions[id]; s != nil {
		s.calls = append(s.calls, call{raw: raw, resultTokens: rec.ResultTokens})
	}
}

// Register adds the two routes.
func (h *Host) Register(r *router.Registry) {
	r.Handle(http.MethodPost, "/api/tools/invoke", Group, true, h.invoke)
	r.Handle(http.MethodGet, "/api/tools/list", Group, false, h.list)
}

type fwdKey struct{}

type fwd struct {
	session string
	ctx     Context
	body    []byte
	isPost  bool
	addr    string // G427: Node's address, looked up once
}

// invoke answers a call of a Go session; anything else is Node's.
func (h *Host) invoke(w http.ResponseWriter, r *http.Request, body []byte, _ bool) error {
	v, err := jsonx.Parse(body)
	if err != nil {
		return httpx.ErrDefer
	}
	o, ok := v.(*jsonx.Object)
	if !ok {
		return httpx.ErrDefer
	}
	name, _ := o.Val("name").(string)
	id, _ := o.Val("session").(string)
	token, _ := o.Val("token").(string)
	if name == "" {
		return httpx.ErrDefer // Node's 400
	}
	c, ok := h.verify(id, token)
	if !ok {
		return httpx.ErrDefer
	}
	if c.Native != nil {
		if answer, rec, ok := c.Native(r.Context(), body); ok {
			h.record(id, rec)
			status := http.StatusOK
			if v, err := jsonx.Parse(answer); err == nil {
				if ao, ok := v.(*jsonx.Object); ok && ao.Val("isError") == true {
					status = http.StatusInternalServerError
				}
			}
			httpx.Send(w, r, status, "application/json; charset=utf-8", answer)
			return nil
		}
	}
	h.forward(w, r, &fwd{session: id, ctx: c, body: body, isPost: true}, "almaTool "+toolWord(name))
	return nil
}

// list answers a Go session's listTools(); anything else is Node's.
func (h *Host) list(w http.ResponseWriter, r *http.Request, _ []byte, _ bool) error {
	q := r.URL.Query()
	if !q.Has("session") && !q.Has("token") && r.Header.Get("X-Alma-Go-Ptc") == "" && h.All != nil {
		body, ok := h.All(r.Context())
		if !ok {
			return httpx.ErrDefer
		}
		httpx.Send(w, r, http.StatusOK, "application/json; charset=utf-8", body)
		return nil
	}
	if len(q["session"]) != 1 || len(q["token"]) != 1 {
		return httpx.ErrDefer
	}
	id := q.Get("session")
	c, ok := h.verify(id, q.Get("token"))
	if !ok {
		return httpx.ErrDefer
	}
	if c.List != nil {
		if body, ok := c.List(r.Context()); ok {
			httpx.Send(w, r, http.StatusOK, "application/json; charset=utf-8", body)
			return nil
		}
	}
	h.forward(w, r, &fwd{session: id, ctx: c}, "listTools")
	return nil
}

func (h *Host) forward(w http.ResponseWriter, r *http.Request, f *fwd, why string) {
	if h.NodeAs != nil {
		f.addr = h.NodeAs(why)
	} else {
		f.addr = h.Node()
	}
	if f.addr == "" {
		httpx.Error(w, r, http.StatusServiceUnavailable, "Alma server is starting")
		return
	}
	out := r.Clone(r.Context())
	out = out.WithContext(contextWith(out.Context(), f))
	if f.isPost {
		out.Body = io.NopCloser(bytes.NewReader(f.body))
		out.ContentLength = int64(len(f.body))
		out.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(f.body)), nil }
	}
	h.rp.ServeHTTP(w, out)
}

func (h *Host) rewrite(pr *httputil.ProxyRequest) {
	f, _ := fromContext(pr.In.Context())
	pr.Out.URL.Scheme = "http"
	if f != nil && f.addr != "" {
		pr.Out.URL.Host = f.addr
	} else {
		pr.Out.URL.Host = h.Node()
	}
	pr.Out.Host = pr.In.Host
	for _, k := range []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
		if v, ok := pr.In.Header[k]; ok {
			pr.Out.Header[k] = v
		}
	}
	pr.Out.Header.Del(CallHeader)
	pr.Out.Header.Set("X-Alma-Go-Secret", h.Secret)
	if f != nil {
		c := jsonx.NewObject()
		c.Set("threadId", f.ctx.ThreadID)
		c.Set("messageId", f.ctx.MessageID)
		c.Set("source", f.ctx.Source)
		c.Set("parentToolCallId", f.ctx.ParentToolCallID)
		c.Set("turnId", f.ctx.TurnID)
		pr.Out.Header.Set(ContextHeader, base64.StdEncoding.EncodeToString(jsonx.Marshal(c)))
	}
}

func (h *Host) modifyResponse(resp *http.Response) error {
	rec := resp.Header.Get(CallHeader)
	resp.Header.Del(CallHeader)
	f, _ := fromContext(resp.Request.Context())
	if rec == "" || f == nil {
		return nil
	}
	raw, err := base64.StdEncoding.DecodeString(rec)
	if err != nil {
		log.Printf("[PTC] bad call record from Node: %v", err)
		return nil
	}
	h.record(f.session, raw)
	return nil
}

func contextWith(ctx context.Context, f *fwd) context.Context {
	return context.WithValue(ctx, fwdKey{}, f)
}

func fromContext(ctx context.Context) (*fwd, bool) {
	f, ok := ctx.Value(fwdKey{}).(*fwd)
	return f, ok
}
