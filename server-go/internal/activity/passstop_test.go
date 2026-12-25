package activity

import (
	"context"
	"testing"

	"github.com/yetone/alma/server-go/internal/mockllm"
)

// X: @AnderLu29 — a tool model that failed (cancelled at 30s, a 499) was
// asked again by networkFetch's retries, and the pass then sent the next
// session 3s later, and the next: a doomed request every ~30s. Now a
// model call has no transport retries, and a failure ends the pass.
func TestAnalyzerPassStopsAtFailure(t *testing.T) {
	f := setupModel(t, "p1:m1")
	f.exec(t, `ALTER TABLE activity_sessions ADD COLUMN analysis_attempts INTEGER NOT NULL DEFAULT 0`)
	f.exec(t, `ALTER TABLE activity_sessions ADD COLUMN analysis_retry_at INTEGER`)
	f.richSession(t, "s1")
	f.richSession(t, "s2")
	// Hours apart: the pass merges neither.
	f.exec(t, `UPDATE activity_sessions SET started_at = ?, ended_at = ? WHERE id = 's2'`, t0+7_200_000, t0+7_320_000)
	f.llm.SetDefault(mockllm.Reply{Status: 500, ErrorMessage: "down"})

	loop := &AnalyzerLoop{Svc: f.svc, Pause: -1}
	r, err := loop.RunOnce(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if r.Processed != 1 || r.Failed != 1 {
		t.Fatalf("pass %+v, want one session, failed", r)
	}
	status := func(id string) (st string, attempts int64) {
		if err := f.db.QueryRow(`SELECT analysis_status, analysis_attempts FROM activity_sessions WHERE id = ?`, id).Scan(&st, &attempts); err != nil {
			t.Fatal(err)
		}
		return
	}
	s1, a1 := status("s1")
	s2, a2 := status("s2")
	// Whichever the pass took first failed; the other waits for the next.
	if !(s1 == "failed" && a1 == 1 && s2 == "pending") && !(s2 == "failed" && a2 == 1 && s1 == "pending") {
		t.Fatalf("s1 %s/%d s2 %s/%d, want one failed/1 and one pending", s1, a1, s2, a2)
	}
	// One call: the SDK's own retry (maxRetries 1) and no transport ones.
	if n := len(f.llm.RequestsOf(mockllm.KindChat)); n != 2 {
		t.Fatalf("%d model requests, want 2", n)
	}
}
