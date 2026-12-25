package server

// G7d: GET /api/threads/:threadId/run-status (what `alma thread wait`
// polls) while the lazy Node child is idle — electron/server.ts
// threadRunStatusOf and threadFanout.ts threadRunStatus. A Node started
// now would hold no send in flight, no queued resume, no shell of its own
// and only tasks.json's records; the rest is Go's: its registry (running,
// claimed, the steering queue), its background shells, the turn outcomes
// its hub saw (threads.Service.TurnOutcome) and the database. Anything Go
// cannot read as Node would defers to Node. Kill switch
// ALMA_NODE_GEN_LAZY_RUNSTATUS=1.

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"time"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/personal"
	"github.com/yetone/alma/server-go/internal/router"
	"github.com/yetone/alma/server-go/internal/threads"
	"github.com/yetone/alma/server-go/internal/turns"
)

// runStatusIdle is the route while Node is idle.
func (s *Server) runStatusIdle(w http.ResponseWriter, r *http.Request, _ []byte, _ bool) error {
	db := s.DB()
	if !s.idleFor("RUNSTATUS") {
		return httpx.ErrDefer
	}
	if db == nil || s.Threads == nil || s.Threads.Gen() == nil {
		return httpx.DeferBecause("no turn registry")
	}
	threadID := router.Param(r, "threadId")
	toNode := func(why string) error {
		log.Printf("[run-status] thread %s: answered by Node (%s)", threadID, why)
		return httpx.DeferBecause(why) // G373: the wake says why
	}
	if turns.BashNotifyPending() {
		return toNode("bash notify pending")
	}
	flag := func(k string) bool { v := r.URL.Query().Get(k); return v == "1" || v == "true" }
	ignoreShells := flag("ignoreShells")
	if q := r.URL.Query(); len(q["reply"]) > 1 || len(q["ignoreShells"]) > 1 {
		return toNode("repeated query key") // Express reads a repeated key as an array
	}
	thread, ok := readRunStatusThread(r.Context(), db, threadID)
	if !ok {
		return toNode("thread row")
	}
	if thread == nil {
		httpx.Error(w, r, http.StatusNotFound, "Thread not found")
		return nil
	}
	tasks, why := s.runStatusTasksWhy(threadID)
	if why != "" {
		return toNode("tasks: " + why) // G431
	}
	gen := s.Threads.Gen()
	act := runActivity{
		generating:       gen.Busy(threadID),
		sending:          s.threadSends.get(threadID),
		queuedSteers:     len(gen.Steers(threadID)),
		pendingResumes:   s.bgResume.pendingResumes(threadID),
		backgroundShells: turns.RunningBackgroundShells(threadID),
		backgroundTasks:  tasks,
		goalRunning:      thread.goalRunning,
	}
	var outcome *threads.TurnOutcome
	if o, ok := s.Threads.TurnOutcome(threadID); ok {
		if o.Unsure {
			return toNode("outcome unsure")
		}
		outcome = &o
	}
	includeReply := flag("reply")
	busy := act.generating || act.sending > 0 || act.queuedSteers > 0 || act.pendingResumes > 0 ||
		(act.backgroundShells > 0 && !ignoreShells) || act.backgroundTasks > 0 || act.goalRunning
	var reply *jsonx.Object
	var unanswered bool
	if includeReply || !busy {
		var ok bool
		reply, unanswered, ok = lastReplyOnPath(r.Context(), db, thread.activePath)
		if !ok {
			return toNode("reply rows")
		}
	}
	httpx.JSON(w, r, http.StatusOK, threadRunStatus(threadID, thread.title, act, outcome, reply, unanswered, includeReply, ignoreShells))
	return nil
}

// runActivity is ThreadActivity; pendingResumes counts the completions Go
// keeps while Node is idle (G28b, g28_bgresume.go); sending counts the
// thread-send turns Go started (threadsend.go).
type runActivity struct {
	generating                                                               bool
	sending, queuedSteers, pendingResumes, backgroundShells, backgroundTasks int
	goalRunning                                                              bool
}

// runStatusThread is what threadRunStatusOf reads of the thread row.
type runStatusThread struct {
	title       string
	activePath  []string
	goalRunning bool
}

// readRunStatusThread is getThreadById: nil = no such thread; ok=false = a
// row drizzle would read otherwise (or throw on).
func readRunStatusThread(ctx context.Context, db *sql.DB, id string) (*runStatusThread, bool) {
	var title, meta sql.NullString
	err := db.QueryRowContext(ctx, `SELECT "title", "metadata" FROM "chat_threads" WHERE "id" = ?`, id).Scan(&title, &meta)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, true
	}
	if err != nil || loneSurrogateEsc.MatchString(title.String) || loneSurrogateEsc.MatchString(meta.String) {
		return nil, false
	}
	t := &runStatusThread{title: title.String}
	if !meta.Valid {
		return t, true
	}
	v, err := jsonx.Parse([]byte(meta.String))
	if err != nil {
		return nil, false // JSON.parse throws: Node's 500
	}
	m, isObj := jsonx.AsObject(v)
	if !isObj {
		if _, isArr := v.([]any); isArr {
			return nil, false // an array's .activePath / .goal: Go does not model
		}
		return t, true // a primitive (or null): both undefined
	}
	if arr, isArr := m.Val("activePath").([]any); isArr {
		t.activePath = make([]string, len(arr))
		for i, e := range arr {
			s, isStr := e.(string)
			if !isStr {
				return nil, false // getMessageById(non-string): SQLite's affinity
			}
			t.activePath[i] = s
		}
	}
	if g, isObj := jsonx.AsObject(m.Val("goal")); isObj {
		if _, isStr := g.Val("condition").(string); isStr {
			t.goalRunning = !jsonx.Truthy(g.Val("achievedAt")) && !jsonx.Truthy(g.Val("pausedAt"))
		}
	}
	return t, true
}

// runStatusTasks is the backgroundTasks count. G373: once Go's copy of
// taskManager's records is ready, a background subagent Go runs is in it
// (and in tasks.json, as running), so the count reads the copy as the
// subagents routes do: a record that says running counts while a run is
// behind it (Go's, or Node's, which keeps Node from parking); one with
// nothing behind it is what a Node started now settles, so it does not.
// Before, every poll of a thread whose subagent Go ran woke Node. Kill
// switch ALMA_NODE_RUNSTATUS_MIRROR=1: tasks.json alone, as before.
func (s *Server) runStatusTasks(threadID string) (int, bool) {
	n, why := s.runStatusTasksWhy(threadID)
	return n, why == ""
}

// runStatusTasksWhy is runStatusTasks with why it left the count to Node
// (G431: the wake said only "tasks").
func (s *Server) runStatusTasksWhy(threadID string) (int, string) {
	if !s.taskMirror.Ready() || os.Getenv("ALMA_NODE_RUNSTATUS_MIRROR") == "1" {
		return idleBackgroundTasksWhy(threadID)
	}
	if !lazyIdleOn("AGENTS") {
		return 0, "switched off"
	}
	running := s.taskMirror.RunningListTexts()
	if len(running) == 0 {
		return 0, ""
	}
	n := 0
	for _, text := range running {
		if loneSurrogateEsc.MatchString(text) {
			return 0, "task list lone surrogate"
		}
		v, err := jsonx.Parse([]byte(text))
		if err != nil {
			return 0, "task list not JSON"
		}
		t, ok := jsonx.AsObject(v)
		if !ok {
			return 0, "task record not an object"
		}
		if p, _ := t.Val("parentThreadId").(string); p != threadID || !jsonx.Truthy(t.Val("runInBackground")) {
			continue
		}
		if st, _ := t.Val("status").(string); st == "created" || st == "running" || st == "resumed" {
			n++
		}
	}
	return n, ""
}

// idleBackgroundTasks counts listTaskRecords() of a Node started now
// (tasks.json after its startup cleanup) that are the thread's background
// subagents still running: loadIdleTasks defers on a created, running or
// resumed one (the cleanup settles all three), so a Go answer counts none.
func idleBackgroundTasks(threadID string) (int, bool) {
	n, why := idleBackgroundTasksWhy(threadID)
	return n, why == ""
}

// idleBackgroundTasksWhy is idleBackgroundTasks with why it left the count
// to Node.
func idleBackgroundTasksWhy(threadID string) (int, string) {
	if !lazyIdleOn("AGENTS") {
		return 0, "switched off"
	}
	recs, why := loadIdleTasksWhy()
	if why != "" {
		return 0, why
	}
	n := 0
	for _, rec := range recs {
		v, err := jsonx.Parse([]byte(rec.text))
		if err != nil {
			return 0, "task record"
		}
		t, _ := jsonx.AsObject(v)
		if t == nil {
			return 0, "task record"
		}
		if p, _ := t.Val("parentThreadId").(string); p != threadID || !jsonx.Truthy(t.Val("runInBackground")) {
			continue
		}
		if st, _ := t.Val("status").(string); st == "created" || st == "running" || st == "resumed" {
			n++
		}
	}
	return n, ""
}

// lastReplyOnPath is threadFanout.ts lastReplyOnPath over getMessageById.
// reply nil = null.
func lastReplyOnPath(ctx context.Context, db *sql.DB, path []string) (reply *jsonx.Object, unanswered, ok bool) {
	const maxSteps = 200
	for i, steps := len(path)-1, 0; i >= 0 && steps < maxSteps; i, steps = i-1, steps+1 {
		var msg, meta, parent sql.NullString
		var createdAt string
		err := db.QueryRowContext(ctx, `SELECT "message", "metadata", "parent_tool_call_id", "created_at" FROM "chat_messages" WHERE "id" = ?`, path[i]).
			Scan(&msg, &meta, &parent, &createdAt)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil || loneSurrogateEsc.MatchString(msg.String) || loneSurrogateEsc.MatchString(meta.String) || loneSurrogateEsc.MatchString(createdAt) {
			return nil, false, false
		}
		if parent.String != "" {
			continue
		}
		var m, md *jsonx.Object
		if msg.Valid {
			v, err := jsonx.Parse([]byte(msg.String))
			if err != nil {
				return nil, false, false
			}
			m, _ = jsonx.AsObject(v)
		}
		if meta.Valid {
			v, err := jsonx.Parse([]byte(meta.String))
			if err != nil {
				return nil, false, false
			}
			md, _ = jsonx.AsObject(v)
		}
		var role any
		if m != nil {
			role = m.Val("role")
		}
		if role == "user" {
			return nil, true, true
		}
		if role != "assistant" || outsideNotice(m, md) {
			continue
		}
		parts, _ := m.Val("parts").([]any)
		out := jsonx.NewObject()
		out.Set("messageId", path[i])
		out.Set("text", personal.FinalReplyText(parts))
		if createdAt != "" {
			out.Set("createdAt", createdAt)
		}
		if md != nil {
			if reason, _ := md.Val("turnEndReason").(string); reason != "" {
				out.Set("turnEndReason", reason)
			}
		}
		return out, false, true
	}
	return nil, false, true
}

// outsideNotice is isOutsideNotice.
func outsideNotice(m, md *jsonx.Object) bool {
	if m != nil {
		if own, ok := jsonx.AsObject(m.Val("metadata")); ok && own.Val("threadNotice") == true {
			return true
		}
	}
	return md != nil && (md.Val("threadNotice") == true || jsonx.Truthy(md.Val("personal")))
}

// outcomeFromReply is threadFanout.ts outcomeFromReply.
func outcomeFromReply(reply *jsonx.Object) string {
	if reply == nil {
		return ""
	}
	r, _ := reply.Val("turnEndReason").(string)
	switch strings.ToLower(r) {
	case "error":
		return "error"
	case "abort", "aborted", "stopped", "cancelled":
		return "stopped"
	}
	return "done"
}

// threadRunStatus is threadFanout.ts threadRunStatus, keys in its order.
func threadRunStatus(id, title string, a runActivity, outcome *threads.TurnOutcome, reply *jsonx.Object, unanswered, includeReply, ignoreShells bool) *jsonx.Object {
	reasons := []any{}
	if a.generating {
		reasons = append(reasons, "generating")
	}
	if a.sending > 0 {
		reasons = append(reasons, "sending")
	}
	if a.queuedSteers > 0 {
		reasons = append(reasons, "queued")
	}
	if a.pendingResumes > 0 {
		reasons = append(reasons, "resume-pending")
	}
	if a.backgroundShells > 0 && !ignoreShells {
		reasons = append(reasons, "background-shell")
	}
	if a.backgroundTasks > 0 {
		reasons = append(reasons, "background-task")
	}
	if a.goalRunning {
		reasons = append(reasons, "goal")
	}
	busy := len(reasons) > 0
	status := ""
	if outcome != nil {
		status = outcome.Status
	}
	unansweredError := !busy && unanswered && status != "stopped"
	ended := status
	if unansweredError && status != "error" {
		ended = "error"
	} else if ended == "" {
		ended = outcomeFromReply(reply)
	}
	state := ended
	if busy {
		state = "running"
	} else if state == "" {
		state = "idle"
	}
	errText := ""
	if !busy && state == "error" {
		if outcome != nil && outcome.Error != "" {
			errText = outcome.Error
		} else if unansweredError {
			errText = "the last message got no reply"
		}
	}
	act := jsonx.NewObject()
	act.Set("generating", a.generating)
	act.Set("sending", a.sending)
	act.Set("queuedSteers", a.queuedSteers)
	act.Set("pendingResumes", a.pendingResumes)
	act.Set("backgroundShells", a.backgroundShells)
	act.Set("backgroundTasks", a.backgroundTasks)
	act.Set("goalRunning", a.goalRunning)
	out := jsonx.NewObject()
	out.Set("id", id)
	out.Set("title", title)
	out.Set("busy", busy)
	out.Set("reasons", reasons)
	out.Set("activity", act)
	out.Set("state", state)
	if errText != "" {
		out.Set("error", errText)
	}
	if outcome != nil {
		out.Set("endedAt", time.UnixMilli(outcome.At).UTC().Format("2006-01-02T15:04:05.000Z"))
	}
	if includeReply {
		if reply == nil {
			out.Set("reply", nil)
		} else {
			out.Set("reply", reply)
		}
	}
	return out
}

// liveSubagentRuns is the subagent runs Go streams (turns.Runner).
type liveSubagentRuns interface {
	HasLiveSubagents(threadID string) bool
	LiveSubagentSnapshots(threadID string) []any
}

// subagentsLiveIdle is GET /api/threads/:threadId/subagents/live while
// Node is idle (server.ts getLiveSubagentSnapshots): Node's
// subagentAccumulators of a process that never started are empty, so the
// list is the subagent messages Go itself streams (a Node-less turn's Task,
// turns.Runner.LiveSubagentSnapshots, G32c), [] when none. Kill switch
// ALMA_NODE_GEN_LAZY_SUBAGENTS=1.
//
// With Node up, its list lacks the runs Go streams: they are added to it.
func (s *Server) subagentsLiveIdle(w http.ResponseWriter, r *http.Request, _ []byte, _ bool) error {
	if s.Threads == nil || s.Threads.Gen() == nil {
		return httpx.ErrDefer
	}
	threadID := router.Param(r, "threadId")
	tr, _ := s.Threads.Turns.(liveSubagentRuns)
	if !s.idleFor("SUBAGENTS") {
		if tr == nil || !tr.HasLiveSubagents(threadID) {
			return httpx.ErrDefer
		}
		nodes := s.nodeSubagentsLive(r) // before Go's own: they are the newer for it
		httpx.JSON(w, r, http.StatusOK, mergeLiveSubagents(tr.LiveSubagentSnapshots(threadID), nodes))
		return nil
	}
	if tr == nil {
		if s.Threads.Gen().Busy(threadID) {
			return httpx.ErrDefer
		}
		httpx.JSON(w, r, http.StatusOK, []any{})
		return nil
	}
	httpx.JSON(w, r, http.StatusOK, tr.LiveSubagentSnapshots(threadID))
	return nil
}

// nodeLiveWait bounds the wait for Node's half of the list: a Node that is
// still starting streams no run.
var nodeLiveWait = 3 * time.Second

// nodeSubagentsLive is Node's answer to r, nil when it gives none in time.
func (s *Server) nodeSubagentsLive(r *http.Request) []any {
	if s.Proxy == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(r.Context(), nodeLiveWait)
	defer cancel()
	req := r.Clone(ctx)
	for _, k := range []string{"Accept-Encoding", "If-None-Match", "If-Modified-Since"} {
		req.Header.Del(k) // the body is read here
	}
	rec := httptest.NewRecorder()
	s.Proxy.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		return nil
	}
	v, err := jsonx.Parse(rec.Body.Bytes())
	if err != nil {
		return nil
	}
	list, _ := v.([]any)
	return list
}

// mergeLiveSubagents is Go's snapshots followed by Node's of other runs.
func mergeLiveSubagents(goes, nodes []any) []any {
	id := func(v any) string {
		b, err := jsonx.Parse(jsonx.Marshal(v))
		if err != nil {
			return ""
		}
		o, _ := jsonx.AsObject(b)
		if o == nil {
			return ""
		}
		c, _ := jsonx.AsObject(o.Val("context"))
		if c == nil {
			return ""
		}
		k, _ := c.Val("subagentMessageId").(string)
		return k
	}
	seen := map[string]bool{}
	for _, v := range goes {
		seen[id(v)] = true
	}
	for _, v := range nodes {
		if k := id(v); k == "" || !seen[k] {
			goes = append(goes, v)
		}
	}
	return goes
}
