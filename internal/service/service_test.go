package service

import (
	"context"
	"net/http"
	"net/http/httptest"
	"runtime"
	"sync"
	"testing"
	"time"

	"course-grabber/internal/auth"
)

func newTestService(baseURL string) (*Service, *[]SessionEvent, *[]GrabEvent, *sync.Mutex) {
	var mu sync.Mutex
	var sessionEvents []SessionEvent
	var grabEvents []GrabEvent

	s := &Service{
		auth:    auth.NewGDUTAuthWithBaseURL(baseURL),
		version: "test",
		baseURL: baseURL,
		emitSessionFn: func(ev SessionEvent) {
			mu.Lock()
			sessionEvents = append(sessionEvents, ev)
			mu.Unlock()
		},
		emitGrabFn: func(ev GrabEvent) {
			mu.Lock()
			grabEvents = append(grabEvents, ev)
			mu.Unlock()
		},
		notifyFn: func(string) {},
	}
	return s, &sessionEvents, &grabEvents, &mu
}

func TestImportSessionStopsOldGrabberWithoutLeak(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("选课人数超出"))
	}))
	defer srv.Close()

	svc, _, _, _ := newTestService(srv.URL)

	baseGoroutines := runtime.NumGoroutine()

	for i := 0; i < 10; i++ {
		if err := svc.ImportSession("session-token"); err != nil {
			t.Fatalf("ImportSession #%d failed: %v", i, err)
		}
		if err := svc.StartGrab([]string{"c1"}, map[string]string{"c1": "测试课"}, 1); err != nil {
			t.Fatalf("StartGrab #%d failed: %v", i, err)
		}
		svc.mu.Lock()
		oldG := svc.grabber
		svc.mu.Unlock()

		// 重复 ImportSession 必须停止旧 grabber 并使其协程退出
		if err := svc.ImportSession("session-token-next"); err != nil {
			t.Fatalf("re-ImportSession #%d failed: %v", i, err)
		}

		waitDone := make(chan struct{})
		go func() {
			oldG.Wait()
			close(waitDone)
		}()
		select {
		case <-waitDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("iter %d: old grabber goroutine did not exit after re-ImportSession", i)
		}
		if oldG.IsRunning() {
			t.Fatalf("iter %d: expected old grabber to be stopped", i)
		}
	}

	svc.Logout()

	// 允许运行时调度回收刚退出的 goroutine
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if runtime.NumGoroutine() <= baseGoroutines+4 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if after := runtime.NumGoroutine(); after > baseGoroutines+6 {
		t.Fatalf("potential goroutine leak: before=%d after=%d", baseGoroutines, after)
	}
}

func TestSessionExpiredBroadcastsOnce(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=UTF-8")
		_, _ = w.Write([]byte("<!DOCTYPE html><html><body>登录页</body></html>"))
	}))
	defer srv.Close()

	t.Run("ListCourses wrapSessionError", func(t *testing.T) {
		svc, sessionEvents, _, mu := newTestService(srv.URL)
		if err := svc.ImportSession("expired-sid"); err != nil {
			t.Fatalf("ImportSession failed: %v", err)
		}

		_, err := svc.ListCourses()
		if err == nil {
			t.Fatal("expected ListCourses to return session expired error")
		}
		if svc.Status().LoggedIn {
			t.Fatal("expected service to be logged out after session expiry")
		}

		mu.Lock()
		defer mu.Unlock()
		// 第 1 条是 ImportSession 的 LoggedIn=true，第 2 条应仅有 1 条 LoggedIn=false, Expired=true
		if len(*sessionEvents) != 2 {
			t.Fatalf("expected exactly 2 session events (login + single expired), got %d: %+v", len(*sessionEvents), *sessionEvents)
		}
		last := (*sessionEvents)[1]
		if last.LoggedIn || !last.Expired {
			t.Fatalf("expected SessionEvent{LoggedIn:false, Expired:true}, got %+v", last)
		}
	})

	t.Run("StartGrab expires session", func(t *testing.T) {
		svc, sessionEvents, _, mu := newTestService(srv.URL)
		if err := svc.ImportSession("expired-sid"); err != nil {
			t.Fatalf("ImportSession failed: %v", err)
		}
		svc.mu.Lock()
		g := svc.grabber
		svc.mu.Unlock()

		// 使用极短间隔直接启动 grabber 验证回调链路
		g.StartGrabbing([]string{"c1"}, map[string]string{"c1": "测试课"}, 5*time.Millisecond)
		g.Wait()

		if svc.Status().LoggedIn {
			t.Fatal("expected service to be logged out after grabber session expiry")
		}

		mu.Lock()
		defer mu.Unlock()
		if len(*sessionEvents) != 2 {
			t.Fatalf("expected exactly 2 session events (login + single expired), got %d: %+v", len(*sessionEvents), *sessionEvents)
		}
		last := (*sessionEvents)[1]
		if last.LoggedIn || !last.Expired {
			t.Fatalf("expected SessionEvent{LoggedIn:false, Expired:true}, got %+v", last)
		}
	})
}

func TestServiceStatusImportLogoutConcurrency(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("选课人数超出"))
	}))
	defer srv.Close()

	svc, _, _, _ := newTestService(srv.URL)

	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 30; j++ {
				switch (id + j) % 4 {
				case 0:
					_ = svc.ImportSession("concurrent-sid")
				case 1:
					_ = svc.Status()
				case 2:
					_ = svc.GrabRunning()
					_ = svc.GrabResults()
				case 3:
					svc.Logout()
				}
			}
		}(i)
	}
	wg.Wait()
	svc.Logout()
}

func TestVerifyAndImportCookies(t *testing.T) {
	t.Run("rejects pre-login JSESSIONID returning login form", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html; charset=UTF-8")
			_, _ = w.Write([]byte(`<!DOCTYPE html><html><body><form id="login_form"></form></body></html>`))
		}))
		defer srv.Close()

		svc, sessionEvents, _, _ := newTestService(srv.URL)
		ok, err := VerifyAndImportCookies(context.Background(), svc, "prelogin-sid", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if ok || svc.Status().LoggedIn || len(*sessionEvents) != 0 {
			t.Fatalf("expected unauthenticated reject, got ok=%v loggedIn=%v events=%d", ok, svc.Status().LoggedIn, len(*sessionEvents))
		}
	})

	t.Run("rejects welcome page 302 redirect to authserver", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/login!welcome.action" {
				http.Redirect(w, r, "https://authserver.gdut.edu.cn/authserver/login", http.StatusFound)
				return
			}
			_, _ = w.Write([]byte(`<!DOCTYPE html><html><body>redirect</body></html>`))
		}))
		defer srv.Close()

		svc, _, _, _ := newTestService(srv.URL)
		ok, err := VerifyAndImportCookies(context.Background(), svc, "redirect-sid", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if ok || svc.Status().LoggedIn {
			t.Fatalf("expected reject on 302, got ok=%v loggedIn=%v", ok, svc.Status().LoggedIn)
		}
	})

	t.Run("accepts valid session with JSON course API and forwards sibling cookies", func(t *testing.T) {
		var gotJSID, gotRoute string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if c, err := r.Cookie("JSESSIONID"); err == nil {
				gotJSID = c.Value
			}
			if c, err := r.Cookie("route"); err == nil {
				gotRoute = c.Value
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"rows":[],"total":0}`))
		}))
		defer srv.Close()

		svc, sessionEvents, _, _ := newTestService(srv.URL)
		ok, err := VerifyAndImportCookies(context.Background(), svc, "valid-sid", []*http.Cookie{
			{Name: "JSESSIONID", Value: "valid-sid"},
			{Name: "route", Value: "node-a"},
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !ok || !svc.Status().LoggedIn {
			t.Fatalf("expected authenticated import, got ok=%v loggedIn=%v", ok, svc.Status().LoggedIn)
		}
		if gotJSID != "valid-sid" || gotRoute != "node-a" {
			t.Fatalf("expected JSESSIONID=valid-sid and route=node-a, got %q / %q", gotJSID, gotRoute)
		}
		if len(*sessionEvents) != 1 || !(*sessionEvents)[0].LoggedIn {
			t.Fatalf("expected 1 login event, got %+v", *sessionEvents)
		}
	})

	t.Run("accepts authenticated welcome dashboard outside course selection window", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html; charset=UTF-8")
			if r.URL.Path == "/login!welcome.action" {
				_, _ = w.Write([]byte(`<!DOCTYPE html><html><head><title>欢迎</title></head><body>学生主界面</body></html>`))
				return
			}
			_, _ = w.Write([]byte(`<!DOCTYPE html><html><body>当前不在选课时间</body></html>`))
		}))
		defer srv.Close()

		svc, _, _, _ := newTestService(srv.URL)
		ok, err := VerifyAndImportCookies(context.Background(), svc, "offseason-sid", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !ok || !svc.Status().LoggedIn {
			t.Fatalf("expected authenticated off-season import, got ok=%v loggedIn=%v", ok, svc.Status().LoggedIn)
		}
	})
}

func TestCookieClearerOnlyOnExplicitLogout(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`<!DOCTYPE html><html><body>登录页</body></html>`))
	}))
	defer srv.Close()

	svc, _, _, _ := newTestService(srv.URL)
	cleared := 0
	SetCookieClearer(svc, func() { cleared++ })

	// 1. 会话过期不应清 WebView Cookie（保留本次 CAS 态以便一键重登）
	_ = svc.ImportSession("sid-1")
	_, _ = svc.ListCourses()
	if cleared != 0 {
		t.Fatalf("expected cookie clearer not called on expiry, got %d", cleared)
	}

	// 2. 主动登出必须清 WebView Cookie
	_ = svc.ImportSession("sid-2")
	svc.Logout()
	if cleared != 1 {
		t.Fatalf("expected cookie clearer called once on explicit logout, got %d", cleared)
	}
}
