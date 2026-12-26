// 广工抢课助手桌面端：mygo 壳，前端通过 mygo 生成的 TS client 直接调用 internal/service。
package main

import (
	"context"
	_ "embed"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"course-grabber/internal/auth"
	"course-grabber/internal/service"

	"github.com/egoist/mygo"
)

//go:embed assets/icon.png
var appIcon []byte

//go:embed assets/tray.png
var trayIcon []byte

func main() {
	if !mygo.App.RequestSingleInstanceLock() {
		return
	}

	version := mygo.App.Version()
	if version == "" {
		version = "dev"
	}
	svc := service.New(version)
	mygo.BindAs("App", svc)

	var (
		win      *mygo.Window
		quitting bool

		loginMu      sync.Mutex
		loginOpening bool
		loginWin     *mygo.Window
		loginCancel  context.CancelFunc
	)

	showMain := func() {
		if win != nil {
			win.Show()
			win.Focus()
		}
	}

	closeLoginWindow := func() {
		loginMu.Lock()
		lw := loginWin
		cancel := loginCancel
		loginWin = nil
		loginCancel = nil
		loginMu.Unlock()
		if cancel != nil {
			cancel()
		}
		if lw != nil {
			lw.Close()
		}
	}

	openLoginWindow := func() error {
		loginMu.Lock()
		if loginWin != nil {
			lw := loginWin
			loginMu.Unlock()
			lw.Show()
			lw.Focus()
			return nil
		}
		if loginOpening {
			loginMu.Unlock()
			return nil
		}
		loginOpening = true
		loginMu.Unlock()

		ctx, cancel := context.WithCancel(context.Background())
		lw := mygo.NewWindow(mygo.WindowOptions{
			Title:           "登录广工教务系统",
			URL:             auth.GDUTBaseURL,
			Width:           980,
			Height:          720,
			MinWidth:        680,
			MinHeight:       540,
			Parent:          win,
			BackgroundColor: "light-dark(#eef1f5, #0c0f14)",
		})
		lw.SetIcon(appIcon)

		loginMu.Lock()
		loginOpening = false
		if quitting {
			loginMu.Unlock()
			cancel()
			lw.Close()
			return nil
		}
		loginWin = lw
		loginCancel = cancel
		loginMu.Unlock()

		// 允许认证页弹窗（如扫码或 SSO 跳转）留在同一 WebView Cookie 存储内
		lw.Page().SetWindowOpenHandler(func(req mygo.WindowOpenRequest) *mygo.WindowOptions {
			return &mygo.WindowOptions{
				Title:           "统一身份认证",
				Width:           640,
				Height:          600,
				Parent:          lw,
				BackgroundColor: "light-dark(#eef1f5, #0c0f14)",
			}
		})

		var (
			probeMu      sync.Mutex
			probing      bool
			lastFailedID string
			lastFailedAt time.Time
		)

		tryCapture := func(currentURL string) {
			if !isJXFWURL(currentURL) {
				return
			}
			probeMu.Lock()
			if probing {
				probeMu.Unlock()
				return
			}
			probing = true
			probeMu.Unlock()

			go func() {
				defer func() {
					probeMu.Lock()
					probing = false
					probeMu.Unlock()
				}()

				if ctx.Err() != nil {
					return
				}
				rawCookies, err := mygo.Cookies.List(mygo.CookieFilter{URL: auth.GDUTBaseURL})
				if err != nil || len(rawCookies) == 0 {
					return
				}
				var jsid string
				httpCookies := make([]*http.Cookie, 0, len(rawCookies))
				for _, c := range rawCookies {
					if c.Name == "JSESSIONID" && c.Value != "" {
						jsid = c.Value
					}
					httpCookies = append(httpCookies, &http.Cookie{
						Name:     c.Name,
						Value:    c.Value,
						Domain:   c.Domain,
						Path:     c.Path,
						Expires:  c.Expires,
						Secure:   c.Secure,
						HttpOnly: c.HTTPOnly,
					})
				}
				if jsid == "" {
					return
				}

				probeMu.Lock()
				skip := jsid == lastFailedID && time.Since(lastFailedAt) < 1500*time.Millisecond
				probeMu.Unlock()
				if skip {
					return
				}

				probeCtx, probeCancel := context.WithTimeout(ctx, 8*time.Second)
				ok, err := service.VerifyAndImportCookies(probeCtx, svc, jsid, httpCookies)
				probeCancel()
				if err != nil {
					log.Println("verify login cookie:", err)
					return
				}
				if !ok {
					probeMu.Lock()
					lastFailedID = jsid
					lastFailedAt = time.Now()
					probeMu.Unlock()
					return
				}

				// 登录成功：自动关闭登录窗并切回主窗口
				closeLoginWindow()
				showMain()
			}()
		}

		lw.Page().OnDidNavigate(func(u string) {
			tryCapture(u)
		})
		lw.Page().OnDidFinishLoad(func() {
			tryCapture(lw.Page().URL())
		})

		// 兜底轮询：覆盖 AJAX 本地登录或快速重定向未触发导航事件的场景
		go func() {
			ticker := time.NewTicker(1500 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					tryCapture(lw.Page().URL())
				}
			}
		}()

		lw.OnClosed(func() {
			loginMu.Lock()
			if loginWin == lw {
				loginWin = nil
				loginCancel = nil
			}
			loginMu.Unlock()
			cancel()
		})

		lw.Show()
		lw.Focus()
		return nil
	}

	service.SetLoginHandler(svc, openLoginWindow)
	service.SetCookieClearer(svc, func() {
		if err := mygo.Cookies.Clear(); err != nil {
			log.Println("clear cookies:", err)
		}
	})

	mygo.App.OnSecondInstance(func(args []string, workingDir string) {
		showMain()
	})

	mygo.App.OnBeforeQuit(func(*mygo.QuitEvent) {
		quitting = true
		closeLoginWindow()
		if err := mygo.Cookies.Clear(); err != nil {
			log.Println("clear cookies on quit:", err)
		}
	})

	// 关窗 ≠ 退出：最小化到托盘继续抢课
	mygo.App.OnWindowAllClosed(func() {})

	mygo.App.WhenReady(func() {
		win = mygo.NewWindow(mygo.WindowOptions{
			Title:           "广工抢课助手",
			URL:             "/",
			Width:           1180,
			Height:          780,
			MinWidth:        940,
			MinHeight:       600,
			StateKey:        "main",
			Hidden:          true,
			TitleBarStyle:   mygo.TitleBarHiddenInset,
			TitleBarHeight:  46,
			BackgroundColor: "light-dark(#eef1f5, #0c0f14)", // 与 src/style.css 的 --gh-bg 保持同步，避免暗色启动白闪
		})
		win.SetIcon(appIcon)
		win.OnReadyToShow(win.Show)

		win.OnClose(func(e *mygo.CloseEvent) {
			if !quitting {
				e.PreventDefault()
				win.Hide()
			}
		})

		t, err := mygo.NewTray(mygo.TrayOptions{
			Icon:    trayIcon,
			ToolTip: "广工抢课助手",
			Menu: mygo.NewMenu([]*mygo.MenuItem{
				{Label: "打开主窗口", Click: func(*mygo.MenuItem, *mygo.Window) { showMain() }},
				mygo.Separator(),
				{Role: mygo.RoleQuit},
			}),
		})
		if err != nil {
			log.Println("tray:", err)
		} else {
			t.OnClick(showMain)
		}
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

func isJXFWURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	return strings.EqualFold(u.Hostname(), "jxfw.gdut.edu.cn")
}
