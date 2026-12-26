package grabber

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	GDUTBaseURL       = "https://jxfw.gdut.edu.cn"
	CourseListAPI     = "/xsxklist!getDataList.action"
	SelectCourseAPI   = "/xsxklist!getAdd.action"
	SelectedCourseAPI = "/xsxklist!getXzkcList.action"
	DropCourseAPI     = "/xsxklist!getCancel.action"
	PageInfoAPI       = "/xsxklist!xsmhxsxk.action"

	defaultUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
	maxGrabResults   = 1000
)

// ErrSessionExpired 表示教务系统返回登录页，当前会话已失效
var ErrSessionExpired = errors.New("未登录或session已过期，请重新导入JSESSIONID")

// Course 课程信息
type Course struct {
	ID       string `json:"kcrwdm"`
	Code     string `json:"kcdm"`
	Name     string `json:"kcmc"`
	Teacher  string `json:"teaxm"`
	Category string `json:"kcdlmc"`
	Type     string `json:"kcflmc"`
	Credits  string `json:"xf"`
	Hours    string `json:"zxs"`
	Capacity int    `json:"pkrs"`
	Enrolled int    `json:"jxbrs"`
	Jxbdm    string `json:"jxbdm"`
}

func (c Course) GetAvailable() int {
	return c.Capacity - c.Enrolled
}

func (c Course) IsFull() bool {
	return c.Enrolled >= c.Capacity
}

// CoursePage 课程分页结果
type CoursePage struct {
	Courses []Course `json:"courses"`
	Total   int      `json:"total"`
	Page    int      `json:"page"`
	Rows    int      `json:"rows"`
}

// GrabResult 抢课结果
type GrabResult struct {
	CourseID   string    `json:"course_id"`
	CourseName string    `json:"course_name"`
	Success    bool      `json:"success"`
	Message    string    `json:"message"`
	Time       time.Time `json:"time"`
}

// Grabber 抢课器
type Grabber struct {
	client           *http.Client
	baseURL          string
	results          []GrabResult
	running          bool
	runID            uint64
	mutex            sync.Mutex
	cancel           context.CancelFunc
	done             chan struct{}
	onResult         func(GrabResult)
	onStop           func(reason string)
	onSessionExpired func()
}

func New(client *http.Client) *Grabber {
	return NewWithBaseURL(client, GDUTBaseURL)
}

func NewWithBaseURL(client *http.Client, baseURL string) *Grabber {
	baseURL = strings.TrimRight(baseURL, "/")
	if baseURL == "" {
		baseURL = GDUTBaseURL
	}
	return &Grabber{
		client:  client,
		baseURL: baseURL,
	}
}

// SetOnResult 注册抢课结果回调（每次尝试后触发）
func (g *Grabber) SetOnResult(f func(GrabResult)) {
	g.mutex.Lock()
	g.onResult = f
	g.mutex.Unlock()
}

// SetOnStop 注册抢课结束回调，reason 为 "stopped"（手动停止）、"completed"（全部选完）或 "expired"（会话失效）
func (g *Grabber) SetOnStop(f func(reason string)) {
	g.mutex.Lock()
	g.onStop = f
	g.mutex.Unlock()
}

// SetOnSessionExpired 注册会话失效回调（选课/退课检测到登录页响应时触发）
func (g *Grabber) SetOnSessionExpired(f func()) {
	g.mutex.Lock()
	g.onSessionExpired = f
	g.mutex.Unlock()
}

func (g *Grabber) notifySessionExpired() {
	g.mutex.Lock()
	fn := g.onSessionExpired
	g.mutex.Unlock()
	if fn != nil {
		fn()
	}
}

func isSessionExpiredBody(body []byte) bool {
	trimmed := strings.ToLower(strings.TrimSpace(string(body)))
	return strings.HasPrefix(trimmed, "<!doctype") || strings.HasPrefix(trimmed, "<html")
}

func isLoginPageHTML(body []byte) bool {
	lower := strings.ToLower(string(body))
	return strings.Contains(lower, `id="login_form"`) ||
		strings.Contains(lower, `id='login_form'`) ||
		strings.Contains(lower, "authserver.gdut.edu.cn")
}

// CheckSession 探测当前 Cookie 是否已通过教务系统登录校验。
// 优先探测选课列表 JSON 接口；若非选课时间返回 HTML，则二次探测欢迎页（禁止跟随跳转），
// 排除登录表单与 authserver 重定向，避免把未登录前下发的空 JSESSIONID 误判为已登录。
func (g *Grabber) CheckSession(ctx context.Context) error {
	form := url.Values{
		"page": {"1"},
		"rows": {"1"},
	}
	_, err := g.doRequest(ctx, http.MethodPost, CourseListAPI, strings.NewReader(form.Encode()), map[string]string{
		"Content-Type":     "application/x-www-form-urlencoded; charset=UTF-8",
		"X-Requested-With": "XMLHttpRequest",
		"Accept":           "application/json, text/javascript, */*; q=0.01",
		"Referer":          g.baseURL + PageInfoAPI,
	}, true)
	if err == nil {
		return nil
	}
	if !errors.Is(err, ErrSessionExpired) {
		return err
	}

	noRedirectClient := *g.client
	noRedirectClient.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, g.baseURL+"/login!welcome.action", nil)
	if err != nil {
		return fmt.Errorf("创建请求失败: %w", err)
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	resp, err := noRedirectClient.Do(req)
	if err != nil {
		return fmt.Errorf("请求失败: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return ErrSessionExpired
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return fmt.Errorf("读取响应失败: %w", err)
	}
	if len(strings.TrimSpace(string(body))) == 0 || isLoginPageHTML(body) {
		return ErrSessionExpired
	}
	return nil
}

func (g *Grabber) doRequest(ctx context.Context, method, path string, body io.Reader, headers map[string]string, checkSession bool) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, method, g.baseURL+path, body)
	if err != nil {
		return nil, fmt.Errorf("创建请求失败: %w", err)
	}

	req.Header.Set("User-Agent", defaultUserAgent)
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	resp, err := g.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求失败: %w", err)
	}
	defer resp.Body.Close()

	respBody, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("读取响应失败: %w", err)
	}

	if checkSession && isSessionExpiredBody(respBody) {
		return nil, ErrSessionExpired
	}

	return respBody, nil
}

// FetchCourses 获取课程列表（分页）
func (g *Grabber) FetchCourses(page, rows int) (*CoursePage, error) {
	if page < 1 {
		page = 1
	}
	if rows < 1 {
		rows = 20
	}

	form := url.Values{
		"sort":  {"kcrwdm"},
		"order": {"asc"},
		"page":  {strconv.Itoa(page)},
		"rows":  {strconv.Itoa(rows)},
	}

	body, err := g.doRequest(context.Background(), http.MethodPost, CourseListAPI, strings.NewReader(form.Encode()), map[string]string{
		"Content-Type":     "application/x-www-form-urlencoded; charset=UTF-8",
		"X-Requested-With": "XMLHttpRequest",
		"Accept":           "application/json, text/javascript, */*; q=0.01",
		"Referer":          g.baseURL + "/xsxklist!xsmhxsxk.action",
	}, true)
	if err != nil {
		return nil, err
	}

	var result struct {
		Rows  []json.RawMessage `json:"rows"`
		Total int               `json:"total"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		return nil, fmt.Errorf("解析响应失败: %w", err)
	}

	courses, err := parseCoursesFromRaw(result.Rows)
	if err != nil {
		return nil, err
	}

	return &CoursePage{
		Courses: courses,
		Total:   result.Total,
		Page:    page,
		Rows:    rows,
	}, nil
}

// FetchPageInfo 获取页面信息（调试用）
func (g *Grabber) FetchPageInfo() (string, error) {
	body, err := g.doRequest(context.Background(), http.MethodGet, PageInfoAPI, nil, map[string]string{
		"Accept":  "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		"Referer": g.baseURL + "/xsxklist!xsmhxsxk.action",
	}, false)
	if err != nil {
		return "", err
	}

	return string(body), nil
}

// CourseSchedule 课程上课时间
type CourseSchedule struct {
	Kcrwdm string `json:"kcrwdm"` // 课程ID
	Kcmc   string `json:"kcmc"`   // 课程名称
	Zc     string `json:"zc"`     // 周次
	Xq     string `json:"xq"`     // 星期
	Jcdm2  string `json:"jcdm2"`  // 节次代码
}

// FetchCourseSchedule 获取课程上课时间
func (g *Grabber) FetchCourseSchedule(kcrwdm string) ([]CourseSchedule, error) {
	params := url.Values{
		"kcrwdms": {kcrwdm},
	}

	body, err := g.doRequest(context.Background(), http.MethodGet, "/xsxklist!getSksj.action?"+params.Encode(), nil, map[string]string{
		"Accept":  "application/json, text/javascript, */*; q=0.01",
		"Referer": g.baseURL + "/xsxklist!xsmhxsxk.action",
	}, true)
	if err != nil {
		return nil, err
	}

	var schedules []CourseSchedule
	if err := json.Unmarshal(body, &schedules); err != nil {
		return nil, fmt.Errorf("解析响应失败: %w", err)
	}

	return schedules, nil
}

// FetchSelectedCourses 获取已选课程
func (g *Grabber) FetchSelectedCourses() ([]Course, error) {
	form := url.Values{
		"sort":  {"kcrwdm"},
		"order": {"asc"},
		"page":  {"1"},
		"rows":  {"500"},
	}

	body, err := g.doRequest(context.Background(), http.MethodPost, SelectedCourseAPI, strings.NewReader(form.Encode()), map[string]string{
		"Content-Type":     "application/x-www-form-urlencoded; charset=UTF-8",
		"X-Requested-With": "XMLHttpRequest",
		"Accept":           "application/json, text/javascript, */*; q=0.01",
		"Referer":          g.baseURL + "/xsxklist!xsmhxkList.action",
	}, true)
	if err != nil {
		return nil, err
	}

	var withRows struct {
		Rows []json.RawMessage `json:"rows"`
	}
	if err := json.Unmarshal(body, &withRows); err == nil && len(withRows.Rows) > 0 {
		return parseCoursesFromRaw(withRows.Rows)
	}

	var directArray []json.RawMessage
	if err := json.Unmarshal(body, &directArray); err == nil {
		return parseCoursesFromRaw(directArray)
	}

	return nil, fmt.Errorf("无法解析课程数据")
}

func parseCoursesFromRaw(rows []json.RawMessage) ([]Course, error) {
	var courses []Course
	for _, row := range rows {
		var raw map[string]interface{}
		if err := json.Unmarshal(row, &raw); err != nil {
			continue
		}

		course := Course{
			ID:       getString(raw, "kcrwdm"),
			Code:     getString(raw, "kcdm"),
			Name:     getString(raw, "kcmc"),
			Teacher:  getString(raw, "teaxm"),
			Category: getString(raw, "kcdlmc"),
			Type:     getString(raw, "kcflmc"),
			Credits:  getString(raw, "xf"),
			Hours:    getString(raw, "zxs"),
			Capacity: getInt(raw, "pkrs"),
			Enrolled: getInt(raw, "jxbrs"),
			Jxbdm:    getString(raw, "jxbdm"),
		}
		courses = append(courses, course)
	}
	return courses, nil
}

func getString(m map[string]interface{}, key string) string {
	if val, ok := m[key]; ok {
		if s, ok := val.(string); ok {
			return s
		}
		return fmt.Sprintf("%v", val)
	}
	return ""
}

func getInt(m map[string]interface{}, key string) int {
	if val, ok := m[key]; ok {
		switch v := val.(type) {
		case float64:
			return int(v)
		case string:
			if i, err := strconv.Atoi(v); err == nil {
				return i
			}
		}
	}
	return 0
}

// DropCourse 退选
func (g *Grabber) DropCourse(courseID, courseName, jxbdm string) GrabResult {
	return g.DropCourseContext(context.Background(), courseID, courseName, jxbdm)
}

// DropCourseContext 支持上下文取消的退选
func (g *Grabber) DropCourseContext(ctx context.Context, courseID, courseName, jxbdm string) GrabResult {
	res, err := g.dropCourse(ctx, courseID, courseName, jxbdm)
	if errors.Is(err, ErrSessionExpired) {
		g.notifySessionExpired()
	}
	return res
}

func (g *Grabber) dropCourse(ctx context.Context, courseID, courseName, jxbdm string) (GrabResult, error) {
	form := url.Values{
		"jxbdm":  {jxbdm},
		"kcrwdm": {courseID},
		"kcmc":   {courseName},
	}

	body, err := g.doRequest(ctx, http.MethodPost, DropCourseAPI, strings.NewReader(form.Encode()), map[string]string{
		"Content-Type":     "application/x-www-form-urlencoded; charset=UTF-8",
		"X-Requested-With": "XMLHttpRequest",
		"Accept":           "text/plain, */*; q=0.01",
		"Referer":          g.baseURL + "/xsxklist!xsmhxsxk.action",
	}, true)
	if err != nil {
		msg := err.Error()
		if errors.Is(err, ErrSessionExpired) {
			msg = "登录已失效，请重新导入 JSESSIONID"
		}
		return GrabResult{
			CourseID:   courseID,
			CourseName: courseName,
			Success:    false,
			Message:    msg,
			Time:       time.Now(),
		}, err
	}

	ret := strings.TrimSpace(string(body))
	if ret == "1" {
		return GrabResult{
			CourseID:   courseID,
			CourseName: courseName,
			Success:    true,
			Message:    "退选成功",
			Time:       time.Now(),
		}, nil
	}

	return GrabResult{
		CourseID:   courseID,
		CourseName: courseName,
		Success:    false,
		Message:    ret,
		Time:       time.Now(),
	}, nil
}

// SelectCourse 选课
func (g *Grabber) SelectCourse(courseID, courseName string) GrabResult {
	return g.SelectCourseContext(context.Background(), courseID, courseName)
}

// SelectCourseContext 支持上下文取消的选课
func (g *Grabber) SelectCourseContext(ctx context.Context, courseID, courseName string) GrabResult {
	res, err := g.selectCourse(ctx, courseID, courseName)
	if errors.Is(err, ErrSessionExpired) {
		g.notifySessionExpired()
	}
	return res
}

func (g *Grabber) selectCourse(ctx context.Context, courseID, courseName string) (GrabResult, error) {
	form := url.Values{
		"kcrwdm": {courseID},
		"kcmc":   {courseName},
	}

	body, err := g.doRequest(ctx, http.MethodPost, SelectCourseAPI, strings.NewReader(form.Encode()), map[string]string{
		"Content-Type":     "application/x-www-form-urlencoded; charset=UTF-8",
		"X-Requested-With": "XMLHttpRequest",
		"Accept":           "application/json, text/javascript, */*; q=0.01",
		"Referer":          g.baseURL + "/xskjcjxx!kjcjList.action",
	}, true)
	if err != nil {
		msg := err.Error()
		if errors.Is(err, ErrSessionExpired) {
			msg = "登录已失效，请重新导入 JSESSIONID"
		}
		return GrabResult{
			CourseID:   courseID,
			CourseName: courseName,
			Success:    false,
			Message:    msg,
			Time:       time.Now(),
		}, err
	}

	ret := strings.TrimSpace(string(body))
	if ret == "1" {
		return GrabResult{
			CourseID:   courseID,
			CourseName: courseName,
			Success:    true,
			Message:    "选课成功",
			Time:       time.Now(),
		}, nil
	}

	message := parseErrorMessage(ret)
	return GrabResult{
		CourseID:   courseID,
		CourseName: courseName,
		Success:    false,
		Message:    message,
		Time:       time.Now(),
	}, nil
}

func parseErrorMessage(ret string) string {
	switch {
	case strings.Contains(ret, "当前不是选课时间"):
		return "当前不是选课时间"
	case strings.Contains(ret, "选课人数超出"):
		return "课程已满"
	case strings.Contains(ret, "上课时间有冲突"):
		return "上课时间有冲突"
	case strings.Contains(ret, "您已经选了该门课程"):
		return "已选该课程"
	case strings.Contains(ret, "超出选课要求门数"):
		return "超出选课要求门数"
	default:
		return ret
	}
}

func shouldRemoveFromQueue(r GrabResult) bool {
	if r.Success {
		return true
	}
	switch r.Message {
	case "已选该课程", "上课时间有冲突", "超出选课要求门数":
		return true
	default:
		return false
	}
}

func (g *Grabber) appendResult(r GrabResult) {
	g.mutex.Lock()
	defer g.mutex.Unlock()
	g.results = append(g.results, r)
	if len(g.results) > maxGrabResults {
		excess := len(g.results) - maxGrabResults
		copy(g.results, g.results[excess:])
		clear(g.results[maxGrabResults:])
		g.results = g.results[:maxGrabResults]
	}
}

// StartGrabbing 开始抢课（并发版本）
func (g *Grabber) StartGrabbing(courseIDs []string, courseNames map[string]string, interval time.Duration) {
	// 拷贝并去重目标课程列表，避免调用方并发修改入参
	seen := make(map[string]struct{}, len(courseIDs))
	remaining := make([]string, 0, len(courseIDs))
	for _, id := range courseIDs {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		remaining = append(remaining, id)
	}
	if len(remaining) == 0 {
		return
	}

	names := make(map[string]string, len(courseNames))
	for k, v := range courseNames {
		names[k] = v
	}

	if interval <= 0 {
		interval = time.Second
	}

	g.mutex.Lock()
	if g.running {
		g.mutex.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	g.running = true
	g.runID++
	myRunID := g.runID
	g.cancel = cancel
	g.done = done
	g.mutex.Unlock()

	go func() {
		stopReason := "stopped"
		defer func() {
			cancel()
			g.mutex.Lock()
			isLatest := g.runID == myRunID
			if isLatest {
				g.running = false
				g.cancel = nil
			}
			onStop := g.onStop
			onExpired := g.onSessionExpired
			g.mutex.Unlock()

			if stopReason == "expired" && onExpired != nil {
				onExpired()
			}
			if isLatest && onStop != nil {
				onStop(stopReason)
			}
			close(done)
		}()

		ticker := time.NewTicker(interval)
		defer ticker.Stop()

		concurrency := len(remaining)
		if concurrency > 5 {
			concurrency = 5
		}
		sem := make(chan struct{}, concurrency)

		for {
			if ctx.Err() != nil {
				stopReason = "stopped"
				return
			}

			select {
			case <-ctx.Done():
				stopReason = "stopped"
				return
			case <-ticker.C:
				if ctx.Err() != nil {
					stopReason = "stopped"
					return
				}

				var wg sync.WaitGroup
				var roundMu sync.Mutex
				roundResults := make(map[string]GrabResult, len(remaining))
				var expired atomic.Bool

				for _, id := range remaining {
					if ctx.Err() != nil {
						break
					}
					select {
					case <-ctx.Done():
					case sem <- struct{}{}:
						if ctx.Err() != nil {
							<-sem
							break
						}
						wg.Add(1)
						go func(courseID string) {
							defer wg.Done()
							defer func() { <-sem }()

							name := names[courseID]
							result, err := g.selectCourse(ctx, courseID, name)
							if errors.Is(err, ErrSessionExpired) {
								if expired.CompareAndSwap(false, true) {
									cancel()
								}
								return
							}
							if err != nil && (errors.Is(err, context.Canceled) || ctx.Err() != nil) {
								return
							}

							g.appendResult(result)

							roundMu.Lock()
							roundResults[courseID] = result
							roundMu.Unlock()

							g.mutex.Lock()
							onResult := g.onResult
							g.mutex.Unlock()
							if onResult != nil {
								onResult(result)
							}

							if result.Success {
								fmt.Printf("[%s] ✓ 选课成功: %s\n", time.Now().Format("15:04:05"), name)
							} else {
								fmt.Printf("[%s] ✗ 选课失败: %s - %s\n", time.Now().Format("15:04:05"), name, result.Message)
							}
						}(id)
					}
					if ctx.Err() != nil {
						break
					}
				}

				wg.Wait()

				if expired.Load() {
					stopReason = "expired"
					return
				}
				if ctx.Err() != nil {
					stopReason = "stopped"
					return
				}

				// 仅依据本轮结果按 CourseID 精确过滤剩余课程，避免同名不同教学班误踢
				newRemaining := make([]string, 0, len(remaining))
				for _, id := range remaining {
					r, ok := roundResults[id]
					if !ok || !shouldRemoveFromQueue(r) {
						newRemaining = append(newRemaining, id)
					}
				}
				remaining = newRemaining

				if len(remaining) == 0 {
					fmt.Printf("[%s] 所有课程已选完\n", time.Now().Format("15:04:05"))
					stopReason = "completed"
					return
				}
			}
		}
	}()
}

// StopGrabbing 停止抢课（幂等、不阻塞，并立即取消在途请求）
func (g *Grabber) StopGrabbing() {
	g.mutex.Lock()
	cancel := g.cancel
	g.cancel = nil
	g.running = false
	g.mutex.Unlock()
	if cancel != nil {
		cancel()
	}
}

// Wait 等待当前或最近一次抢课协程完全退出
func (g *Grabber) Wait() {
	g.mutex.Lock()
	done := g.done
	g.mutex.Unlock()
	if done != nil {
		<-done
	}
}

func (g *Grabber) GetResults() []GrabResult {
	g.mutex.Lock()
	defer g.mutex.Unlock()
	out := make([]GrabResult, len(g.results))
	copy(out, g.results)
	return out
}

func (g *Grabber) ClearResults() {
	g.mutex.Lock()
	g.results = nil
	g.mutex.Unlock()
}

func (g *Grabber) IsRunning() bool {
	g.mutex.Lock()
	defer g.mutex.Unlock()
	return g.running
}
