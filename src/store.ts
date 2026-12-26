// 全局状态 + 动作：视图只读 state，动作改 state 后 emit。
import { App } from "./mygo";

export interface Course {
  kcrwdm: string;
  kcdm?: string;
  kcmc: string;
  teaxm?: string;
  kcdlmc?: string;
  kcflmc?: string;
  xf?: string;
  zxs?: string;
  pkrs?: number;
  jxbrs?: number;
  jxbdm?: string;
}

export interface CourseSchedule {
  kcrwdm: string;
  kcmc?: string;
  zc?: string;
  xq?: string;
  jcdm2?: string;
}

export interface GrabResult {
  course_id?: string;
  course_name?: string;
  success: boolean;
  message?: string;
  time?: string;
}

export interface SemesterInfo {
  semester: string;
  courseType: string;
  stage: string;
  limit: number;
  canDrop: boolean;
}

export interface GrabEvent {
  kind: string; // result | running | finished（后端）；queue（前端：队列自动移出记录）
  courseId?: string;
  courseName?: string;
  success: boolean;
  message?: string;
  time?: string;
  seq?: number; // 前端递增序号，日志增量渲染用
}

export type SortMode = "default" | "remain";

export interface State {
  loggedIn: boolean;
  version: string;
  courses: Course[];
  wishlist: string[]; // 抢课队列：有序课程ID，顺序 = 发起顺序
  selected: Course[];
  semester: SemesterInfo | null;
  running: boolean;
  applying: boolean; // 「应用更改」重启中
  /** 本次运行实际发给后端的队列；null = 未运行或未知（进入主界面时后端已在跑） */
  activeSnapshot: string[] | null;
  attempts: number;
  successes: number;
  startedAt: number | null;
  logs: GrabEvent[];
  logsVersion: number; // 日志被整体替换/清空时递增
  category: string; // '' = 全部
  search: string;
  onlyAvailable: boolean;
  sort: SortMode;
  loadingCourses: boolean;
}

export const state: State = {
  loggedIn: false,
  version: "",
  courses: [],
  wishlist: [],
  selected: [],
  semester: null,
  running: false,
  applying: false,
  activeSnapshot: null,
  attempts: 0,
  successes: 0,
  startedAt: null,
  logs: [],
  logsVersion: 0,
  category: "",
  search: "",
  onlyAvailable: false,
  sort: "default",
  loadingCourses: false,
};

type Listener = () => void;
const listeners = new Set<Listener>();

export function onRender(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 切换视图时清掉旧视图的渲染监听，避免渲染进已卸载的 DOM */
export function resetRenders() {
  listeners.clear();
}

export function emit() {
  listeners.forEach((fn) => fn());
}

// ---------- localStorage ----------

const LS_WISHLIST = "gch.wishlist";
const LS_INTERVAL = "gch.interval";

export function loadWishlist(ids: string[]) {
  try {
    const raw = localStorage.getItem(LS_WISHLIST);
    if (!raw) return;
    const saved = JSON.parse(raw) as string[];
    const known = new Set(ids);
    state.wishlist = saved.filter((id) => known.has(id) && !isSelected(id));
  } catch {
    /* 忽略损坏的存档 */
  }
}

function saveWishlist() {
  localStorage.setItem(LS_WISHLIST, JSON.stringify(state.wishlist));
}

export function loadInterval(): number {
  const v = parseInt(localStorage.getItem(LS_INTERVAL) || "1", 10);
  return v >= 1 && v <= 60 ? v : 1;
}

export function saveInterval(sec: number) {
  localStorage.setItem(LS_INTERVAL, String(sec));
}

// ---------- 派生 ----------

export function courseById(id: string): Course | undefined {
  return state.courses.find((c) => c.kcrwdm === id);
}

export function isSelected(id: string): boolean {
  return state.selected.some((c) => c.kcrwdm === id);
}

export function remainOf(c: Course): number {
  return Math.max(0, (c.pkrs || 0) - (c.jxbrs || 0));
}

export function isFull(c: Course): boolean {
  const cap = c.pkrs || 0;
  return cap > 0 && (c.jxbrs || 0) >= cap;
}

/** 还能再选几门；null = 限选数未知，不区分候补 */
export function queueSlots(): number | null {
  const limit = state.semester?.limit ?? 0;
  if (limit <= 0) return null;
  return Math.max(0, limit - state.selected.length);
}

export function selectedFull(): boolean {
  const limit = state.semester?.limit ?? 0;
  return limit > 0 && state.selected.length >= limit;
}

export interface QueueDiff {
  added: string[];
  removed: string[];
  reordered: boolean;
}

/** 运行中队列相对已发出快照的改动；未运行或快照未知时返回 null */
export function queueDiff(): QueueDiff | null {
  const snap = state.activeSnapshot;
  if (!state.running || !snap) return null;
  const now = new Set(state.wishlist);
  const was = new Set(snap);
  const added = state.wishlist.filter((id) => !was.has(id));
  const removed = snap.filter((id) => !now.has(id));
  const keptNow = state.wishlist.filter((id) => was.has(id));
  const keptWas = snap.filter((id) => now.has(id));
  const reordered = keptNow.some((id, i) => id !== keptWas[i]);
  if (added.length === 0 && removed.length === 0 && !reordered) return null;
  return { added, removed, reordered };
}

// ---------- 动作 ----------

export function toggleWishlist(id: string) {
  const i = state.wishlist.indexOf(id);
  if (i >= 0) state.wishlist.splice(i, 1);
  else state.wishlist.push(id);
  saveWishlist();
  emit();
}

export function moveWishlist(from: number, to: number) {
  if (to < 0 || to >= state.wishlist.length || from === to) return;
  const [item] = state.wishlist.splice(from, 1);
  state.wishlist.splice(to, 0, item);
  saveWishlist();
  emit();
}

export function clearWishlist() {
  state.wishlist = [];
  saveWishlist();
  emit();
}

export function setCategory(cat: string) {
  state.category = cat;
  emit();
}

export function setSearch(q: string) {
  state.search = q;
  emit();
}

export function setOnlyAvailable(v: boolean) {
  state.onlyAvailable = v;
  emit();
}

export function setSort(m: SortMode) {
  state.sort = m;
  emit();
}

let logSeq = 0;

export function pushLog(ev: GrabEvent) {
  ev.seq = ++logSeq;
  state.logs.push(ev);
  if (state.logs.length > 300) state.logs.splice(0, state.logs.length - 300);
}

export function clearLogs() {
  state.logs = [];
  state.logsVersion++;
  emit();
}

function nowHMS(): string {
  return new Date().toTimeString().slice(0, 8);
}

/** 登出/切回登录页时清掉运行态 */
export function resetRunState() {
  state.running = false;
  state.applying = false;
  state.activeSnapshot = null;
  state.startedAt = null;
  state.attempts = 0;
  state.successes = 0;
}

// 与 internal/grabber shouldRemoveFromQueue 保持一致：这些结果会让后端把课移出本次队列
const TERMINAL_FAIL = ["已选该课程", "上课时间有冲突", "超出选课要求门数"];

function isTerminal(ev: GrabEvent): boolean {
  if (ev.success) return true;
  const m = ev.message || "";
  return TERMINAL_FAIL.some((t) => m.includes(t));
}

/** 后端 grabUpdated 事件入口 */
export async function handleGrabEvent(ev: GrabEvent) {
  if (ev.kind === "result") {
    pushLog(ev);
    state.attempts++;
    if (ev.success) state.successes++;
    const id = ev.courseId || "";
    if (id && isTerminal(ev)) {
      if (state.activeSnapshot) state.activeSnapshot = state.activeSnapshot.filter((x) => x !== id);
      const i = state.wishlist.indexOf(id);
      if (i >= 0) {
        state.wishlist.splice(i, 1);
        saveWishlist();
        pushLog({
          kind: "queue",
          courseId: id,
          courseName: ev.courseName,
          success: ev.success,
          message: `已移出抢课队列（${ev.success ? "已抢到" : ev.message}）`,
          time: nowHMS(),
        });
      }
    }
    if (ev.success) {
      toastOk(`抢到「${ev.courseName}」`);
      if (state.loggedIn) {
        await loadSelected();
        emit();
        loadCourses();
      }
    }
    emit();
    return;
  }

  if (ev.kind === "running") {
    state.running = true;
    emit();
    return;
  }

  if (ev.kind === "finished") {
    // 「应用更改」重启期间旧协程可能晚到一个 finished，忽略，由重启流程最后统一对齐
    if (state.applying) return;
    let stillRunning = false;
    try {
      stillRunning = await App.grabRunning();
    } catch {
      /* 视为已停止 */
    }
    if (stillRunning) return;
    pushLog(ev);
    state.running = false;
    state.activeSnapshot = null;
    state.startedAt = null;
    emit();
    if (!state.loggedIn) return;
    toastOk(ev.message || "抢课已结束");
    await loadSelected();
    emit();
    loadCourses();
  }
}

// ---------- IPC 封装 ----------

export async function openLoginWindow(): Promise<void> {
  await App.openLoginWindow();
}

export async function importSession(jsessionid: string): Promise<void> {
  await App.importSession(jsessionid); // 成功后 sessionChanged 事件驱动切换视图
}

export async function loadAll() {
  await Promise.all([loadSemester(), loadCourses(), loadSelected()]);
  loadWishlist(state.courses.map((c) => c.kcrwdm));
  emit();
}

export async function loadSemester() {
  try {
    state.semester = await App.semesterInfo();
  } catch {
    state.semester = null;
  }
}

export async function loadCourses() {
  state.loadingCourses = true;
  emit();
  try {
    state.courses = await App.listCourses();
  } catch (e) {
    toastErr(errMsg(e));
  } finally {
    state.loadingCourses = false;
    emit();
  }
}

export async function loadSelected() {
  try {
    state.selected = await App.selectedCourses();
  } catch {
    /* 静默，登录态失效会走 sessionChanged */
  }
}

/** 开始抢课；keepStats = 「应用更改」重启时沿用本次计时与计数 */
export async function startGrab(keepStats = false): Promise<boolean> {
  if (state.wishlist.length === 0) {
    toastErr("抢课队列为空");
    return false;
  }
  if (selectedFull()) {
    toastErr(`已选满 ${state.selected.length}/${state.semester?.limit}，先退选再抢`);
    return false;
  }
  const ids = [...state.wishlist];
  const names: Record<string, string> = {};
  ids.forEach((id) => {
    const c = courseById(id);
    if (c) names[id] = c.kcmc;
  });
  const interval = loadInterval();
  try {
    await App.startGrab(ids, names, interval);
  } catch (e) {
    toastErr(errMsg(e));
    return false;
  }
  state.running = true;
  state.activeSnapshot = ids;
  pushLog({
    kind: "info",
    success: false,
    message: keepStats
      ? `已应用更改，按新队列重新开抢 · ${ids.length} 门`
      : `开始抢课 · 队列 ${ids.length} 门 · 间隔 ${interval} 秒`,
    time: nowHMS(),
  });
  if (!keepStats || state.startedAt === null) {
    state.startedAt = Date.now();
    if (!keepStats) {
      state.attempts = 0;
      state.successes = 0;
    }
  }
  emit();
  return true;
}

export async function stopGrab() {
  try {
    await App.stopGrab();
  } catch {
    /* finished 事件会兜底 */
  }
  state.running = false;
  state.activeSnapshot = null;
  state.startedAt = null;
  emit();
}

/** 把运行中的队列改动推给后端：停止后按当前队列重新开抢 */
export async function applyQueueChanges() {
  if (!state.running || state.applying) return;
  state.applying = true;
  emit();
  try {
    try {
      await App.stopGrab();
    } catch {
      /* 继续重启 */
    }
    state.running = false;
    if (state.wishlist.length === 0) {
      state.activeSnapshot = null;
      state.startedAt = null;
      toastOk("抢课队列已清空，已停止抢课");
      return;
    }
    await startGrab(true);
  } finally {
    state.applying = false;
    try {
      state.running = await App.grabRunning();
    } catch {
      /* 保持当前值 */
    }
    if (!state.running) {
      state.activeSnapshot = null;
      state.startedAt = null;
    }
    emit();
  }
}

export async function dropCourse(c: Course) {
  const r = await App.dropCourse(c.kcrwdm, c.kcmc, c.jxbdm || "");
  if (r.success) {
    toastOk(r.message || "退选成功");
    await loadSelected();
    emit();
  } else {
    toastErr(r.message || "退选失败");
  }
}

export async function fetchSchedule(kcrwdm: string): Promise<CourseSchedule[]> {
  return App.courseSchedule(kcrwdm);
}

export async function fetchGrabResults() {
  try {
    state.running = await App.grabRunning();
    const results = await App.grabResults();
    state.logs = [];
    results.forEach((r) =>
      pushLog({
        kind: "result",
        courseId: r.course_id,
        courseName: r.course_name,
        success: r.success,
        message: r.message,
        time: r.time ? r.time.slice(11, 19) : "",
      })
    );
    state.logsVersion++;
    // 进入主界面时后端已在跑：不知道开始时间与发出的队列
    state.activeSnapshot = null;
    state.startedAt = null;
    state.attempts = results.length;
    state.successes = results.filter((r) => r.success).length;
  } catch {
    /* 未登录时静默 */
  }
}

// ---------- toast / 错误 ----------

export function errMsg(e: unknown): string {
  const anyE = e as { message?: string };
  return anyE?.message || String(e);
}

export function toastOk(msg: string) {
  showToast(msg, "ok");
}

export function toastErr(msg: string) {
  showToast(msg, "err");
}

function showToast(msg: string, kind: "ok" | "err") {
  document.dispatchEvent(new CustomEvent("gch-toast", { detail: { msg, kind } }));
}
