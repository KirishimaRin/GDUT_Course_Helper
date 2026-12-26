package grabber

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestFormAndQueryURLEncoding(t *testing.T) {
	specialCourses := []struct {
		id    string
		name  string
		jxbdm string
	}{
		{id: "1001&x=1", name: "C++程序设计", jxbdm: "J+1"},
		{id: "1002", name: "A&B测试100%#高数", jxbdm: "J&B%2"},
		{id: "1003", name: "数据结构与算法（实验）", jxbdm: "J#3"},
	}

	var mu sync.Mutex
	gotSelect := map[string]string{}
	gotDrop := map[string][2]string{}
	gotSchedule := ""

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case SelectCourseAPI:
			if err := r.ParseForm(); err != nil {
				t.Errorf("ParseForm failed: %v", err)
				http.Error(w, "bad form", http.StatusBadRequest)
				return
			}
			mu.Lock()
			gotSelect[r.PostForm.Get("kcrwdm")] = r.PostForm.Get("kcmc")
			mu.Unlock()
			_, _ = w.Write([]byte("1"))
		case DropCourseAPI:
			if err := r.ParseForm(); err != nil {
				t.Errorf("ParseForm failed: %v", err)
				http.Error(w, "bad form", http.StatusBadRequest)
				return
			}
			mu.Lock()
			gotDrop[r.PostForm.Get("kcrwdm")] = [2]string{r.PostForm.Get("kcmc"), r.PostForm.Get("jxbdm")}
			mu.Unlock()
			_, _ = w.Write([]byte("1"))
		case "/xsxklist!getSksj.action":
			mu.Lock()
			gotSchedule = r.URL.Query().Get("kcrwdms")
			mu.Unlock()
			_, _ = w.Write([]byte(`[{"kcrwdm":"1001&x=1","kcmc":"C++程序设计","zc":"1","xq":"1","jcdm2":"01,02"}]`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	g := NewWithBaseURL(srv.Client(), srv.URL)

	for _, tc := range specialCourses {
		res := g.SelectCourse(tc.id, tc.name)
		if !res.Success {
			t.Fatalf("SelectCourse(%q, %q) failed: %s", tc.id, tc.name, res.Message)
		}
		dropRes := g.DropCourse(tc.id, tc.name, tc.jxbdm)
		if !dropRes.Success {
			t.Fatalf("DropCourse(%q, %q, %q) failed: %s", tc.id, tc.name, tc.jxbdm, dropRes.Message)
		}
	}

	schedules, err := g.FetchCourseSchedule("1001&x=1+100%#")
	if err != nil {
		t.Fatalf("FetchCourseSchedule failed: %v", err)
	}
	if len(schedules) != 1 {
		t.Fatalf("expected 1 schedule, got %d", len(schedules))
	}

	mu.Lock()
	defer mu.Unlock()
	for _, tc := range specialCourses {
		if got := gotSelect[tc.id]; got != tc.name {
			t.Errorf("SelectCourse encoded kcmc mismatch for %q: got %q, want %q", tc.id, got, tc.name)
		}
		if got := gotDrop[tc.id]; got != [2]string{tc.name, tc.jxbdm} {
			t.Errorf("DropCourse encoded params mismatch for %q: got %#v, want [%q, %q]", tc.id, got, tc.name, tc.jxbdm)
		}
	}
	if gotSchedule != "1001&x=1+100%#" {
		t.Errorf("FetchCourseSchedule encoded query mismatch: got %q, want %q", gotSchedule, "1001&x=1+100%#")
	}
}

func TestStartStopConcurrencyAndLastCourseRace(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("选课人数超出"))
	}))
	defer srv.Close()

	g := NewWithBaseURL(srv.Client(), srv.URL)

	// 高频并发启停 + 并发读写 results
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for j := 0; j < 40; j++ {
				if (worker+j)%2 == 0 {
					g.StartGrabbing([]string{"c1", "c2"}, map[string]string{"c1": "高数", "c2": "线代"}, 2*time.Millisecond)
				} else {
					g.StopGrabbing()
				}
				_ = g.IsRunning()
				_ = g.GetResults()
				if j%10 == 0 {
					g.ClearResults()
				}
			}
		}(i)
	}

	done := make(chan struct{})
	go func() {
		wg.Wait()
		g.StopGrabbing()
		g.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("deadlock detected during high-frequency concurrent StartGrabbing/StopGrabbing")
	}

	// 最后一门课完成瞬间触发 StopGrabbing：不得死锁
	for iter := 0; iter < 30; iter++ {
		var reqDone atomic.Bool
		lastSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			reqDone.Store(true)
			_, _ = w.Write([]byte("1"))
		}))
		lg := NewWithBaseURL(lastSrv.Client(), lastSrv.URL)

		stopCh := make(chan string, 1)
		lg.SetOnStop(func(reason string) {
			select {
			case stopCh <- reason:
			default:
			}
		})
		lg.SetOnResult(func(r GrabResult) {
			// 回调中立即触发 StopGrabbing，模拟最后一门课完成瞬间停止
			lg.StopGrabbing()
		})

		lg.StartGrabbing([]string{"last"}, map[string]string{"last": "最后一门课"}, 2*time.Millisecond)

		waitDone := make(chan struct{})
		go func() {
			lg.Wait()
			close(waitDone)
		}()

		select {
		case <-waitDone:
		case <-time.After(5 * time.Second):
			lastSrv.Close()
			t.Fatalf("iter %d: deadlock when StopGrabbing races with last course completion", iter)
		}
		lastSrv.Close()
		_ = reqDone.Load()
	}
}

func TestStopGrabbingCancelsInFlightRequest(t *testing.T) {
	started := make(chan struct{}, 1)
	canceled := make(chan struct{}, 1)
	release := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 消费完 POST 请求体，使 net/http 服务端开启后台读以感知客户端断开连接
		_, _ = io.Copy(io.Discard, r.Body)
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
			select {
			case canceled <- struct{}{}:
			default:
			}
		case <-release:
		}
	}))
	defer func() {
		close(release)
		srv.Close()
	}()

	g := NewWithBaseURL(&http.Client{Timeout: 30 * time.Second}, srv.URL)
	g.StartGrabbing([]string{"slow"}, map[string]string{"slow": "慢请求课程"}, 5*time.Millisecond)

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("expected request to reach server")
	}

	stopStart := time.Now()
	g.StopGrabbing()
	g.Wait()
	elapsed := time.Since(stopStart)

	if elapsed > 2*time.Second {
		t.Fatalf("StopGrabbing took %v, expected immediate cancellation of in-flight request", elapsed)
	}
	if g.IsRunning() {
		t.Fatal("expected grabber to be stopped")
	}

	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("expected server to observe request cancellation")
	}
}

func TestSameNameDifferentCourseIDQueueIsolation(t *testing.T) {
	for _, caseName := range []string{"success", "conflict"} {
		t.Run(caseName, func(t *testing.T) {
			var c1Calls, c2Calls atomic.Int32

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if err := r.ParseForm(); err != nil {
					http.Error(w, "bad form", http.StatusBadRequest)
					return
				}
				id := r.PostForm.Get("kcrwdm")
				switch id {
				case "id-A":
					c1Calls.Add(1)
					if caseName == "success" {
						_, _ = w.Write([]byte("1"))
					} else {
						_, _ = w.Write([]byte("上课时间有冲突"))
					}
				case "id-B":
					n := c2Calls.Add(1)
					if n < 3 {
						_, _ = w.Write([]byte("选课人数超出"))
					} else {
						_, _ = w.Write([]byte("1"))
					}
				default:
					_, _ = w.Write([]byte("未知课程"))
				}
			}))
			defer srv.Close()

			g := NewWithBaseURL(srv.Client(), srv.URL)
			stopCh := make(chan string, 1)
			g.SetOnStop(func(reason string) {
				stopCh <- reason
			})

			// 两门同名不同 ID 的教学班
			g.StartGrabbing(
				[]string{"id-A", "id-B"},
				map[string]string{"id-A": "大学英语", "id-B": "大学英语"},
				5*time.Millisecond,
			)

			select {
			case reason := <-stopCh:
				if reason != "completed" {
					t.Fatalf("expected stop reason completed, got %q", reason)
				}
			case <-time.After(5 * time.Second):
				g.StopGrabbing()
				t.Fatal("timed out waiting for grabbing to complete")
			}
			g.Wait()

			if got := c1Calls.Load(); got != 1 {
				t.Errorf("expected id-A to be called once and removed, got %d calls", got)
			}
			if got := c2Calls.Load(); got != 3 {
				t.Errorf("expected id-B to stay in queue until round 3 despite same name, got %d calls", got)
			}
		})
	}
}

func TestSessionExpiredStopsGrabbingAndNotifies(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "text/html; charset=UTF-8")
		_, _ = w.Write([]byte("<!DOCTYPE html><html><body>统一身份认证登录</body></html>"))
	}))
	defer srv.Close()

	g := NewWithBaseURL(srv.Client(), srv.URL)

	var expiredCalls atomic.Int32
	g.SetOnSessionExpired(func() {
		expiredCalls.Add(1)
	})

	stopCh := make(chan string, 1)
	g.SetOnStop(func(reason string) {
		stopCh <- reason
	})

	g.StartGrabbing(
		[]string{"c1", "c2", "c3"},
		map[string]string{"c1": "课1", "c2": "课2", "c3": "课3"},
		5*time.Millisecond,
	)

	select {
	case reason := <-stopCh:
		if reason != "expired" {
			t.Fatalf("expected stop reason 'expired', got %q", reason)
		}
	case <-time.After(5 * time.Second):
		g.StopGrabbing()
		t.Fatal("timed out waiting for grabber to stop on session expiration")
	}
	g.Wait()

	if g.IsRunning() {
		t.Fatal("expected grabber to stop after session expired")
	}
	if got := expiredCalls.Load(); got != 1 {
		t.Fatalf("expected onSessionExpired to be called once, got %d", got)
	}
	for _, r := range g.GetResults() {
		if strings.Contains(r.Message, "<!DOCTYPE") {
			t.Fatalf("unexpected raw HTML recorded in results: %q", r.Message)
		}
	}

	// 验证 DropCourse 也会检测登录页并触发过期回调
	dropRes := g.DropCourse("c1", "课1", "j1")
	if dropRes.Success {
		t.Fatal("expected DropCourse to fail on login HTML")
	}
	if strings.Contains(dropRes.Message, "<!DOCTYPE") {
		t.Fatalf("DropCourse leaked raw HTML in message: %q", dropRes.Message)
	}
	if got := expiredCalls.Load(); got != 2 {
		t.Fatalf("expected DropCourse to trigger onSessionExpired, total calls=%d", got)
	}
}

func TestResultsCapAndCopyIsolation(t *testing.T) {
	g := New(&http.Client{})
	total := maxGrabResults + 250
	for i := 0; i < total; i++ {
		g.appendResult(GrabResult{
			CourseID:   fmt.Sprintf("id-%d", i),
			CourseName: fmt.Sprintf("course-%d", i),
			Message:    "msg",
			Time:       time.Now(),
		})
	}

	results := g.GetResults()
	if len(results) != maxGrabResults {
		t.Fatalf("expected results capped at %d, got %d", maxGrabResults, len(results))
	}
	wantFirst := fmt.Sprintf("id-%d", total-maxGrabResults)
	if results[0].CourseID != wantFirst {
		t.Fatalf("expected oldest kept result to be %q, got %q", wantFirst, results[0].CourseID)
	}
	wantLast := fmt.Sprintf("id-%d", total-1)
	if results[len(results)-1].CourseID != wantLast {
		t.Fatalf("expected newest result to be %q, got %q", wantLast, results[len(results)-1].CourseID)
	}

	// 修改返回的拷贝切片不得影响内部存储
	results[0].CourseID = "mutated"
	results2 := g.GetResults()
	if results2[0].CourseID != wantFirst {
		t.Fatalf("GetResults did not return an isolated copy: got %q", results2[0].CourseID)
	}
}
