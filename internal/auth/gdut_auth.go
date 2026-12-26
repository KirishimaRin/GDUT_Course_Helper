package auth

import (
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	GDUTBaseURL = "https://jxfw.gdut.edu.cn"
)

// GDUTAuth GDUT教务系统认证（并发安全）
type GDUTAuth struct {
	mu         sync.RWMutex
	baseURL    string
	client     *http.Client
	jsessionid string
	loggedIn   bool
}

func newHTTPClient(jar http.CookieJar) *http.Client {
	return &http.Client{
		Timeout: 30 * time.Second,
		Jar:     jar,
	}
}

// NewGDUTAuth 创建GDUT认证实例
func NewGDUTAuth() *GDUTAuth {
	return NewGDUTAuthWithBaseURL(GDUTBaseURL)
}

// NewGDUTAuthWithBaseURL 使用指定基础地址创建认证实例（便于测试）
func NewGDUTAuthWithBaseURL(baseURL string) *GDUTAuth {
	baseURL = strings.TrimRight(baseURL, "/")
	if baseURL == "" {
		baseURL = GDUTBaseURL
	}
	return &GDUTAuth{
		baseURL:  baseURL,
		client:   newHTTPClient(nil),
		loggedIn: false,
	}
}

// SetJSESSIONID 设置JSESSIONID，创建独立的新 http.Client 避免与在途请求竞争 Jar
func (g *GDUTAuth) SetJSESSIONID(jsessionid string) {
	jar, _ := cookiejar.New(nil)
	g.mu.Lock()
	defer g.mu.Unlock()

	if u, err := url.Parse(g.baseURL); err == nil {
		jar.SetCookies(u, []*http.Cookie{
			{
				Name:  "JSESSIONID",
				Value: jsessionid,
			},
		})
	}
	g.jsessionid = jsessionid
	g.client = newHTTPClient(jar)
	g.loggedIn = true
}

// IsLoggedIn 是否已登录
func (g *GDUTAuth) IsLoggedIn() bool {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.loggedIn
}

// GetClient 获取HTTP客户端
func (g *GDUTAuth) GetClient() *http.Client {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.client
}

// Logout 登出并替换为空白 http.Client，避免修改旧客户端的 Jar 引起数据竞争
func (g *GDUTAuth) Logout() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.loggedIn = false
	g.jsessionid = ""
	g.client = newHTTPClient(nil)
}
