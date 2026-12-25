package debugsrv

import (
	"encoding/json"
	"net"
	"net/http"
	"runtime"
	rpprof "runtime/pprof"
	"strconv"
	"time"

	"github.com/yetone/alma/server-go/internal/router"
)

// Group names the routes in ALMA_GO_ROUTES (`-debug` turns them off).
const Group = "debug"

// maxCPUSeconds bounds one CPU profile.
const maxCPUSeconds = 30

// Register adds GET /api/debug/{mem,heap,cpu}: where a running server's
// memory and CPU go, without a restart (PM-510). They hold function names
// and byte or time counts, nothing of the user's. Only a program on this
// computer gets them: not a paired phone, whose requests arrive over
// loopback too, and not a reverse proxy's client. Nothing runs until asked.
func Register(r *router.Registry, fromPhone func(*http.Request) bool) {
	local := func(h func(http.ResponseWriter, *http.Request)) router.Handler {
		return func(w http.ResponseWriter, req *http.Request, _ []byte, _ bool) error {
			if !here(req) || (fromPhone != nil && fromPhone(req)) {
				http.NotFound(w, req)
				return nil
			}
			w.Header().Set("Cache-Control", "no-store")
			h(w, req)
			return nil
		}
	}
	r.Handle(http.MethodGet, "/api/debug/mem", Group, false, local(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(Mem())
	}))
	r.Handle(http.MethodGet, "/api/debug/heap", Group, false, local(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Query().Get("gc") == "1" {
			runtime.GC() // the profile is as of the last collection
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_ = rpprof.Lookup("heap").WriteTo(w, 0)
	}))
	r.Handle(http.MethodGet, "/api/debug/cpu", Group, false, local(cpu))
}

func cpu(w http.ResponseWriter, req *http.Request) {
	secs, err := strconv.Atoi(req.URL.Query().Get("seconds"))
	if err != nil || secs < 1 {
		secs = 10
	}
	if req.Method == http.MethodHead {
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	if err := rpprof.StartCPUProfile(w); err != nil { // one at a time
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	defer rpprof.StopCPUProfile()
	t := time.NewTimer(time.Duration(min(secs, maxCPUSeconds)) * time.Second)
	defer t.Stop()
	select {
	case <-t.C:
	case <-req.Context().Done():
	}
}

// here says the request came straight from a program on this computer.
func here(r *http.Request) bool {
	h, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback() &&
		r.Header.Get("X-Forwarded-For") == "" && r.Header.Get("Forwarded") == ""
}
