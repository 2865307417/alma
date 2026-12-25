package turns

import (
	"context"
	"errors"
	"log"
	"math/rand/v2"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/yetone/alma/server-go/ai/jsjson"
	"github.com/yetone/alma/server-go/internal/ptchost"
)

// ptcInvokeKinds: the inner calls Go answers itself (G3c step 4b; the web and
// the file edits since PM-501). A call Go cannot finish is forwarded to Node,
// so a read may run twice, which changes nothing; ptcWriteKinds are never
// forwarded once they have run.
var ptcInvokeKinds = map[string]bool{"Read": true, "Glob": true, "Grep": true, "WebFetch": true, "WebSearch": true, "Write": true, "Edit": true, "EditHashline": true}

// ptcWriteKinds change a file, with the input field that names it.
var ptcWriteKinds = map[string]string{"Write": "file_path", "Edit": "file_path", "EditHashline": "path"}

// ptcCall is one almaTool(name, args) of a script.
type ptcCall struct {
	name string
	// kind is the native kind of the turn's tool of that name, "" for none.
	kind string
	// args is what the tool gets (healed), {} when the script sent none; in
	// is the same as an object, nil when the script sent something else
	// (parseRawInput's other shapes, Node's to read).
	args any
	in   *jsjson.Object
}

// ptcCallOf reads an /api/tools/invoke body; ok false leaves it to Node.
func (t *turn) ptcCallOf(body []byte) (call ptcCall, ok bool) {
	v, err := jsjson.Decode(body)
	if err != nil {
		return call, false
	}
	o, _ := v.(*jsjson.Object)
	if o == nil {
		return call, false
	}
	if call.name, _ = mustGet(o, "name").(string); call.name == "" {
		return call, false
	}
	call.args = jsjson.NewObject() // args ?? {}
	if a := mustGet(o, "args"); a != nil && !jsjson.IsUndefined(a) {
		call.args = a
	}
	_, isObj := call.args.(*jsjson.Object)
	for _, d := range t.p.Tools {
		if d.Name != call.name {
			continue
		}
		call.kind = nativeKindOf(d)
		// healToolInput against the tool's JSON Schema; best effort.
		if schema, err := jsjson.Decode(d.InputSchema); err == nil {
			if healed, changed, notes, err := healToolInput(schema, jsjson.MarshalString(call.args), call.name); err == nil && changed && healed != nil {
				log.Printf("[ToolCallRepair] healed /api/tools/invoke '%s' args: %s", call.name, strings.Join(notes, "; "))
				call.args = healed
			}
		}
		break
	}
	if isObj {
		call.in, _ = call.args.(*jsjson.Object)
	}
	return call, true
}

// ptcNative is the session's ptchost.Context.Native: invokePtcTool for a
// call whose tool this turn runs natively. ok false leaves the call to Node.
//
// A turn of the personal agent has every call held to the agent's rules
// first, whoever runs it (ptcGate).
//
// Known difference: Node broadcasts the `running` ptc_inner_call before the
// tool runs; Go sends it after (with the same startedAt), right before
// `completed`, since only then does it know the call is Go's.
func (t *turn) ptcNative(c ptchost.Context) func(ctx context.Context, body []byte) (answer, record []byte, ok bool) {
	return func(ctx context.Context, body []byte) ([]byte, []byte, bool) {
		call, ok := t.ptcCallOf(body)
		if !ok {
			return nil, nil, false
		}
		startedAt := time.Now()
		if block := t.ptcGate(ctx, call); block != "" {
			return t.ptcAnswer(ctx, c, call, startedAt, ptcOutcome{result: block, bad: true})
		}
		out, ok := t.ptcInvoke(ctx, call)
		if !ok {
			return nil, nil, false
		}
		return t.ptcAnswer(ctx, c, call, startedAt, out)
	}
}

// ptcOutcome is what an inner call came to: a result, or the tool's own
// error (failed). bad: the rearview counts it as a miss.
type ptcOutcome struct {
	result any
	err    string
	failed bool
	bad    bool
}

// ptcInvoke runs the call; ok false leaves it to Node, which a call that has
// changed a file never does.
func (t *turn) ptcInvoke(ctx context.Context, call ptcCall) (ptcOutcome, bool) {
	var node ptcOutcome
	nt, name, kind, in := t.p.NativeTools, call.name, call.kind, call.in
	if nt == nil || t.bashCtx != nil || t.r.Threads == nil || in == nil {
		return node, false
	}
	if !ptcInvokeKinds[kind] || nativeRemoteFor(nt, t.r.Remote, kind) != nil {
		return node, false
	}
	web := kind == "WebFetch" || kind == "WebSearch"
	if web && (nt.Web == nil || t.webViaNode(nt.Web)) || !web && !filepath.IsAbs(nt.Root) {
		return node, false
	}
	ri, ok := nativeInputFor(name, in)                                                                      // G257: Go's references restored; the preview keeps them
	if !ok || kind == "Read" && (readNeedsNode(in) || imageFileRe.MatchString(in.GetString("file_path"))) { // an image: Node's (G414)
		return node, false
	}
	in = ri.(*jsjson.Object)

	nw := &nativeWorkspace{root: nt.Root, hashline: nt.Hashline != nil}
	var run func(context.Context) (any, error)
	lockPath, writes := "", ptcWriteKinds[kind] != ""
	if writes {
		p, err := nw.resolve(in.GetString(ptcWriteKinds[kind]))
		if err != nil {
			return node, false
		}
		lockPath = p
	}
	switch kind {
	case "Read":
		run = func(context.Context) (any, error) { return nw.read(in, nil) }
	case "Glob":
		run = func(c context.Context) (any, error) { return nw.glob(c, in) }
	case "Grep":
		run = func(c context.Context) (any, error) { return nw.grep(c, in) }
	case "WebFetch":
		run = func(c context.Context) (any, error) { return t.nativeWebFetch(c, in) }
	case "WebSearch":
		// No messages: Node's inner calls have none either.
		run = func(c context.Context) (any, error) { return t.nativeWebSearch(c, in, nt.Web, nil) }
	case "Write":
		run = func(context.Context) (any, error) { return nw.write(in, lockPath) }
	case "Edit":
		run = func(context.Context) (any, error) { return nw.edit(in, lockPath) }
	case "EditHashline":
		run = func(context.Context) (any, error) { return nw.editHashline(in, lockPath) }
	}

	timeoutMs := resolveToolTimeoutMs(name, in, &nt.TurnMCPDirect)
	callCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	type outcome struct {
		v   any
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		unlock := func() {}
		if lockPath != "" {
			unlock = nativeFileLocks.lock(lockPath)
		}
		if err := callCtx.Err(); err != nil { // waited too long: nothing is written
			unlock()
			done <- outcome{err: err}
			return
		}
		v, err := run(callCtx)
		if errors.Is(err, errNativeFallback) {
			// Node's run of this call must not interleave with a later Go
			// edit of the same file: the lock is held until the request ends.
			context.AfterFunc(ctx, unlock)
		} else {
			unlock()
		}
		done <- outcome{v, err}
	}()
	var r outcome
	select {
	case r = <-done:
	case <-callCtx.Done():
		r.err = callCtx.Err()
	}
	var te *nativeToolError
	switch {
	case r.err == nil:
		cl := &resultCleaner{tool: name}
		result := cl.clean(r.v, "exact") // rawToolResults: the secrets only
		if cl.fallback {
			if !writes {
				return node, false
			}
			result = ptcBare(r.v)
		}
		return ptcOutcome{result: result}, true
	case ctx.Err() != nil: // the sandbox went away; nobody reads this
		return ptcOutcome{err: "This operation was aborted", failed: true, bad: true}, true
	case callCtx.Err() != nil:
		return ptcOutcome{bad: true, result: "Error: tool '" + name + "' timed out after " + formatToolDuration(timeoutMs) + " and was terminated. The tool may have hung or the operation is taking too long. Consider a narrower request, a shorter input, or splitting the work — then try again."}, true
	case errors.As(r.err, &te) && !te.Aborted:
		return ptcOutcome{err: te.Msg, failed: true, bad: true}, true
	}
	return node, false // Node runs it
}

// ptcBare is a finished edit's result without its text, for one whose text
// holds a secret Go cannot mask: asking Node would edit the file again.
func ptcBare(v any) any {
	out := jsjson.NewObject()
	if o, ok := v.(*jsjson.Object); ok {
		for _, k := range o.Keys() {
			switch x := mustGet(o, k).(type) {
			case bool, float64:
				out.Set(k, x)
			}
		}
	}
	return out
}

// ptcAnswer is the endpoint's answer to a call Go settled, and its record,
// with the two ptc_inner_call events.
func (t *turn) ptcAnswer(ctx context.Context, c ptchost.Context, call ptcCall, startedAt time.Time, out ptcOutcome) (answer, record []byte, ok bool) {
	name, result := call.name, out.result
	durationMs := jsRound(float64(time.Since(startedAt).Nanoseconds()) / 1e6)
	argsPreview := uiPreview(call.args, 600)

	var resultTokens int
	var resultPreview string
	if !out.failed {
		text, isStr := result.(string)
		if !isStr {
			text = jsjson.MarshalString(result)
		}
		resultTokens = estimateTextTokens(text)
		resultPreview = uiPreview(result, 1200)
	}
	if out.bad {
		t.visit(name, rearviewFail)
	} else {
		t.visit(name, rearviewOK)
	}

	innerID := "ptc-" + name + "-" + strconv.FormatInt(startedAt.UnixMilli(), 10) + "-" + randBase36(6)
	emit := func(ev *jsjson.Object) {
		if t.r.Threads == nil || c.ParentToolCallID == "" || c.ThreadID == "" || c.ThreadID == "cli" {
			return
		}
		d := jsjson.NewObject()
		d.Set("threadId", c.ThreadID)
		d.Set("parentToolCallId", c.ParentToolCallID)
		d.Set("call", ev)
		if err := t.r.Threads.Broadcast(context.WithoutCancel(ctx), "ptc_inner_call", d, nil); err != nil {
			log.Printf("[PTC] ptc_inner_call broadcast: %v", err)
		}
	}
	running := jsjson.NewObject()
	running.Set("id", innerID)
	running.Set("name", name)
	running.Set("args", argsPreview)
	running.Set("status", "running")
	running.Set("startedAt", startedAt.UTC().Format("2006-01-02T15:04:05.000Z"))
	emit(running)

	// ptcCallDetail's key order: name, ok, durationMs, error, args,
	// resultPreview, resultTokens (undefined ones left out).
	rec := jsjson.NewObject()
	rec.Set("name", name)
	rec.Set("ok", !out.failed)
	rec.Set("durationMs", durationMs)
	fin := jsjson.NewObject()
	fin.Set("id", innerID)
	fin.Set("name", name)
	ans := jsjson.NewObject()
	if out.failed {
		rec.Set("error", out.err)
		rec.Set("args", argsPreview)
		fin.Set("status", "error")
		fin.Set("durationMs", durationMs)
		fin.Set("error", out.err)
		ans.Set("error", out.err)
		ans.Set("isError", true)
	} else {
		rec.Set("args", argsPreview)
		rec.Set("resultPreview", resultPreview)
		rec.Set("resultTokens", resultTokens)
		fin.Set("status", "completed")
		fin.Set("durationMs", durationMs)
		fin.Set("resultTokens", resultTokens)
		fin.Set("resultPreview", resultPreview)
		ans.Set("result", result)
	}
	emit(fin)
	answer, err := jsjson.Marshal(ans)
	if err != nil {
		answer = []byte(`{"error":"the result could not be written as JSON","isError":true}`)
	}
	if record, err = jsjson.Marshal(rec); err != nil {
		record = []byte(`{}`)
	}
	return answer, record, true
}

// uiPreview is serializeForUiPreview (String#slice on UTF-16 units), cut one
// unit earlier where that would split a surrogate pair.
func uiPreview(v any, max int) string {
	s, ok := v.(string)
	if !ok {
		s = jsjson.MarshalString(v)
	}
	u := utf16.Encode([]rune(s))
	if len(u) <= max {
		return s
	}
	if utf16.IsSurrogate(rune(u[max-1])) && u[max-1] < 0xdc00 {
		max--
	}
	return string(utf16.Decode(u[:max])) + "…"
}

func randBase36(n int) string {
	const digits = "0123456789abcdefghijklmnopqrstuvwxyz"
	b := make([]byte, n)
	for i := range b {
		b[i] = digits[rand.IntN(36)]
	}
	return string(b)
}
