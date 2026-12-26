// 主视图：课程列表 + 侧栏（抢课队列/已选）+ 抢课控制 + 停靠日志 + 详情弹窗
// 渲染原则：骨架只建一次；列表按课程 ID 复用节点、只改变化的属性；事件委托挂在容器上。
// 抢课期间每个事件都会 emit，整页 innerHTML 重建会吞点击、打断拖拽（见 HANDOFF.md）。
import {
  state, onRender, courseById, isSelected, isFull, remainOf, queueSlots, selectedFull,
  queueDiff, toggleWishlist, moveWishlist, setCategory, setSearch, setOnlyAvailable,
  setSort, startGrab, stopGrab, applyQueueChanges, dropCourse, fetchSchedule, clearLogs,
  loadCourses, loadInterval, saveInterval,
} from "./store";
import type { Course, CourseSchedule, GrabEvent, SortMode } from "./store";
import { esc, refreshIcons } from "./ui";
import { App } from "./mygo";

const WEEK_DAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const LS_LOG_OPEN = "gch.logOpen";
const LS_LOG_H = "gch.logH";
const LOG_MIN_H = 120;
const LIST_KEEP_H = 170; // 日志展开时列表至少保留约 3 行

let logOpen = localStorage.getItem(LS_LOG_OPEN) === "1";
let logH = parseInt(localStorage.getItem(LS_LOG_H) || "220", 10) || 220;
let logRenderedSeq = 0;
let logRenderedVersion = -1;
let chipsSig = "";
let runBtnSig = "";
let searchTimer: number | undefined;
let globalsBound = false;

const rowEls = new Map<string, HTMLElement>();
const wishEls = new Map<string, HTMLElement>();
const selEls = new Map<string, HTMLElement>();

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function renderMain(root: HTMLElement) {
  rowEls.clear();
  wishEls.clear();
  selEls.clear();
  logRenderedSeq = 0;
  logRenderedVersion = -1;
  chipsSig = "";
  runBtnSig = "";

  root.innerHTML = `
    <div class="gh-app">
      <div class="gh-body">
        <aside class="gh-side">
          <section class="gh-side-section gh-queue-sec">
            <div class="gh-side-head"><span>抢课队列</span><span id="wishCount" class="gh-badge">0</span></div>
            <div class="gh-favs" id="wishList"></div>
            <div class="gh-empty-sm" id="wishEmpty">在课程列表点「加入」，拖动调整发起顺序</div>
          </section>
          <section class="gh-side-section">
            <div class="gh-side-head"><span>已选</span><span id="selCount" class="gh-badge">0</span></div>
            <div class="gh-favs" id="selList"></div>
            <div class="gh-empty-sm" id="selEmpty">暂无已选课程</div>
          </section>
          <div class="gh-user">
            <span class="gh-user-info" id="semInfo"><b></b><small></small></span>
            <button id="logoutBtn" class="gh-icon-btn" title="退出登录" aria-label="退出登录"><i data-lucide="log-out"></i></button>
          </div>
        </aside>
        <main class="gh-main" id="mainCol">
          <header class="gh-header" id="mainHeader">
            <div class="gh-header-inner">
              <div class="gh-toolbar">
                <label class="gh-search">
                  <i data-lucide="search"></i>
                  <input id="q" type="search" placeholder="搜索课程或教师" spellcheck="false" />
                </label>
                <div class="gh-run-group">
                  <label class="gh-interval" title="抢课间隔">
                    <span>间隔</span>
                    <input id="interval" type="number" min="1" max="60" />
                    <span>秒</span>
                  </label>
                  <button id="refreshBtn" class="gh-icon-btn" title="刷新课程" aria-label="刷新课程"><i data-lucide="refresh-cw"></i></button>
                  <button id="runBtn" class="gh-btn gh-primary gh-run"></button>
                </div>
              </div>
              <div class="gh-subbar">
                <div class="gh-chips" id="chips"></div>
                <div class="gh-filters">
                  <button id="onlyAvail" class="gh-chip gh-toggle" aria-pressed="false">仅看有余量</button>
                  <div class="gh-seg" id="sortSeg" role="group" aria-label="排序">
                    <button data-sort="default">默认</button>
                    <button data-sort="remain">余量优先</button>
                  </div>
                </div>
              </div>
            </div>
          </header>
          <div class="gh-list" id="courseList">
            <div class="gh-list-inner" id="courseRows"></div>
            <div class="gh-empty" id="courseEmpty" hidden></div>
          </div>
          <section class="gh-dock" id="logDock" aria-label="抢课日志" hidden>
            <div class="gh-dock-handle" id="dockHandle" title="拖动调整高度，双击收起"></div>
            <div class="gh-log-head">
              <span>抢课日志</span>
              <span class="gh-badge" id="logCount">0</span>
              <button id="logClear" class="gh-btn gh-ghost gh-xs">清空</button>
            </div>
            <div class="gh-log-list" id="logList"></div>
          </section>
        </main>
      </div>
      <footer class="gh-ticker">
        <span class="gh-tick-dot" id="tickDot"></span>
        <span class="gh-tick-msg" id="tickMsg">就绪</span>
        <span class="gh-tick-stats" id="tickStats"></span>
        <button id="applyBtn" class="gh-btn gh-xs gh-apply" hidden>应用更改</button>
        <button id="logToggle" class="gh-icon-btn" title="抢课日志" aria-label="抢课日志" aria-expanded="false"><i data-lucide="chevron-up"></i></button>
      </footer>
      <div class="gh-modal" id="modal"></div>
    </div>
  `;
  refreshIcons(root);

  bindToolbar();
  bindFilters();
  bindCourseList();
  bindSidebar();
  bindDock();
  bindTicker();
  bindModal();
  bindGlobals();

  onRender(renderAll);
  renderAll();
  if (logOpen) applyDockHeight();
}

function renderAll() {
  renderChips();
  renderFilters();
  renderSem();
  renderRunBtn();
  renderCourses();
  renderWishlist();
  renderSelected();
  renderTicker();
  renderDock();
}

// ---------- DOM 小工具：只在值变化时写 ----------

function setText(el: Element, v: string) {
  if (el.textContent !== v) el.textContent = v;
}

function setAttr(el: Element, name: string, v: string | null) {
  if (v === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== v) {
    el.setAttribute(name, v);
  }
}

function setClass(el: Element, cls: string) {
  if (el.className !== cls) el.className = cls;
}

function setHidden(el: HTMLElement, hidden: boolean) {
  if (el.hidden !== hidden) el.hidden = hidden;
}

/**
 * 按 key 复用子节点：已有节点只 patch，顺序不对才移动，新节点才创建（并只对它替换图标）。
 * keepDetached=true 时被过滤掉的节点留在缓存里，筛选切回来直接复用。
 */
function syncKeyed<T>(
  box: HTMLElement,
  map: Map<string, HTMLElement>,
  items: T[],
  key: (t: T) => string,
  create: (t: T) => HTMLElement,
  patch: (el: HTMLElement, t: T) => void,
  keepDetached = false
) {
  let cursor = box.firstElementChild as HTMLElement | null;
  const want = new Set<string>();
  for (const it of items) {
    const k = key(it);
    want.add(k);
    let el = map.get(k);
    if (!el) {
      el = create(it);
      refreshIcons(el);
      map.set(k, el);
    }
    patch(el, it);
    if (el === cursor) cursor = cursor.nextElementSibling as HTMLElement | null;
    else box.insertBefore(el, cursor);
  }
  while (cursor) {
    const next = cursor.nextElementSibling as HTMLElement | null;
    cursor.remove();
    cursor = next;
  }
  if (!keepDetached) {
    for (const k of [...map.keys()]) if (!want.has(k)) map.delete(k);
  }
}

function catOf(c: Course): string {
  return c.kcflmc || c.kcdlmc || "";
}

function capCls(c: Course): "is-full" | "is-warn" | "is-ok" {
  if (isFull(c)) return "is-full";
  if ((c.pkrs || 0) > 0 && remainOf(c) <= 5) return "is-warn";
  return "is-ok";
}

function remainText(c: Course): string {
  if ((c.pkrs || 0) === 0) return "—";
  return isFull(c) ? "已满" : `剩\u00A0${remainOf(c)}`;
}

// ---------- 工具栏 ----------

function bindToolbar() {
  const q = $<HTMLInputElement>("q");
  q.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => setSearch(q.value.trim()), 180);
  });

  $("refreshBtn").addEventListener("click", () => loadCourses());

  const interval = $<HTMLInputElement>("interval");
  interval.value = String(loadInterval());
  interval.addEventListener("change", () => {
    let v = parseInt(interval.value, 10);
    if (!(v >= 1)) v = 1;
    if (v > 60) v = 60;
    interval.value = String(v);
    saveInterval(v);
  });

  $("runBtn").addEventListener("click", toggleRun);
}

function toggleRun() {
  if (state.applying) return;
  if (state.running) stopGrab();
  else startGrab();
}

function renderRunBtn() {
  const btn = $<HTMLButtonElement>("runBtn");
  const n = state.wishlist.length;
  let icon = "play";
  let label = n > 0 ? `开始抢课\u00A0·\u00A0${n}` : "开始抢课";
  let stop = false;
  let disabled = false;
  let title = "Ctrl+Enter";
  if (state.applying) {
    icon = "refresh-cw";
    label = "重启中…";
    stop = true;
    disabled = true;
  } else if (state.running) {
    icon = "square";
    label = "停止抢课";
    stop = true;
  } else if (n === 0) {
    disabled = true;
    title = "抢课队列为空";
  } else if (selectedFull()) {
    disabled = true;
    title = `已选满 ${state.selected.length}/${state.semester?.limit}`;
  }
  const sig = `${icon}|${label}`;
  if (sig !== runBtnSig) {
    runBtnSig = sig;
    btn.innerHTML = `<i data-lucide="${icon}"></i><span>${esc(label)}</span>`;
    refreshIcons(btn);
  }
  btn.classList.toggle("is-stop", stop);
  btn.disabled = disabled;
  setAttr(btn, "title", title);

  $<HTMLInputElement>("interval").disabled = state.running;
  $("refreshBtn").classList.toggle("is-spin", state.loadingCourses);
}

// ---------- 次栏：分类 + 筛选 + 排序 ----------

function bindFilters() {
  const chips = $("chips");
  chips.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".gh-chip");
    if (el) setCategory(el.dataset.cat || "");
  });
  chips.addEventListener("scroll", updateChipMask, { passive: true });
  chips.addEventListener(
    "wheel",
    (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (chips.scrollWidth <= chips.clientWidth) return;
      e.preventDefault();
      chips.scrollLeft += e.deltaY;
    },
    { passive: false }
  );

  $("onlyAvail").addEventListener("click", () => setOnlyAvailable(!state.onlyAvailable));
  $("sortSeg").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-sort]");
    if (b) setSort(b.dataset.sort as SortMode);
  });
}

function renderChips() {
  const box = $("chips");
  const counts = new Map<string, number>();
  state.courses.forEach((c) => {
    const cat = catOf(c);
    if (cat) counts.set(cat, (counts.get(cat) || 0) + 1);
  });
  const cats = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const sig = cats.join("\u0001");
  if (sig !== chipsSig) {
    chipsSig = sig;
    box.innerHTML = [{ key: "", label: "全部" }, ...cats.map((k) => ({ key: k, label: k }))]
      .map((ch) => `<button class="gh-chip" data-cat="${esc(ch.key)}">${esc(ch.label)}</button>`)
      .join("");
  }
  box.querySelectorAll<HTMLElement>(".gh-chip").forEach((el) => {
    el.classList.toggle("is-on", (el.dataset.cat || "") === state.category);
  });
  updateChipMask();
}

function updateChipMask() {
  const box = document.getElementById("chips");
  if (!box) return;
  box.classList.toggle("more-l", box.scrollLeft > 1);
  box.classList.toggle("more-r", box.scrollLeft + box.clientWidth < box.scrollWidth - 1);
}

function renderFilters() {
  const t = $("onlyAvail");
  t.classList.toggle("is-on", state.onlyAvailable);
  setAttr(t, "aria-pressed", String(state.onlyAvailable));
  $("sortSeg").querySelectorAll<HTMLElement>("[data-sort]").forEach((b) => {
    const on = b.dataset.sort === state.sort;
    b.classList.toggle("is-on", on);
    setAttr(b, "aria-pressed", String(on));
  });
}

function renderSem() {
  const box = $("semInfo");
  const b = box.querySelector("b")!;
  const small = box.querySelector("small")!;
  const s = state.semester;
  if (!s) {
    setText(b, "已登录");
    setText(small, "未获取到选课阶段");
    return;
  }
  setText(b, [s.semester, s.courseType].filter(Boolean).join(" · "));
  const parts = [s.stage];
  if (s.limit > 0) parts.push(`限选\u00A0${s.limit}\u00A0门`);
  parts.push(s.canDrop ? "可退选" : "不可退选");
  setText(small, parts.filter(Boolean).join(" · "));
}

// ---------- 课程列表 ----------

interface RowRefs {
  name: HTMLElement;
  meta: HTMLElement;
  remain: HTMLElement;
  raw: HTMLElement;
  bar: HTMLElement;
  act: HTMLButtonElement;
}
const rowRefs = new WeakMap<HTMLElement, RowRefs>();

interface RowCtx {
  run: Set<string>;
  queue: Set<string>;
  sel: Set<string>;
}

function visibleCourses(): Course[] {
  let list = state.courses;
  if (state.category) list = list.filter((c) => catOf(c) === state.category);
  if (state.search) {
    const q = state.search.toLowerCase();
    list = list.filter(
      (c) =>
        c.kcmc.toLowerCase().includes(q) ||
        (c.teaxm || "").toLowerCase().includes(q) ||
        (c.kcdm || "").toLowerCase().includes(q)
    );
  }
  if (state.onlyAvailable) list = list.filter((c) => !isFull(c));
  if (state.sort === "remain") {
    const rank = (c: Course) => (isFull(c) ? -1 : remainOf(c));
    list = [...list].sort((a, b) => rank(b) - rank(a));
  }
  return list;
}

function createRow(c: Course): HTMLElement {
  const el = document.createElement("div");
  el.className = "gh-row";
  el.dataset.id = c.kcrwdm;
  el.innerHTML = `
    <div class="gh-cell-main">
      <div class="gh-name"><span class="gh-run-dot"></span><button class="gh-name-btn" data-act="detail"></button></div>
      <div class="gh-meta"></div>
    </div>
    <div class="gh-cap">
      <div class="gh-cap-top"><b class="gh-remain"></b><span class="gh-cap-raw"></span></div>
      <div class="gh-bar"><span></span></div>
    </div>
    <div class="gh-acts"><button class="gh-btn gh-act" data-act="toggle"></button></div>`;
  rowRefs.set(el, {
    name: el.querySelector(".gh-name-btn")!,
    meta: el.querySelector(".gh-meta")!,
    remain: el.querySelector(".gh-remain")!,
    raw: el.querySelector(".gh-cap-raw")!,
    bar: el.querySelector(".gh-bar span")!,
    act: el.querySelector(".gh-act")!,
  });
  return el;
}

function patchRow(el: HTMLElement, c: Course, ctx: RowCtx) {
  const r = rowRefs.get(el)!;
  const id = c.kcrwdm;
  const cap = c.pkrs || 0;
  const enr = c.jxbrs || 0;
  setClass(el, `gh-row ${capCls(c)}${ctx.run.has(id) ? " is-run" : ""}`);
  setText(r.name, c.kcmc);
  setAttr(r.name, "title", c.kcmc);
  setText(r.meta, [c.teaxm || "未知教师", `${c.xf || "?"}\u00A0学分`, catOf(c) || "-"].join("  ·  "));
  setText(r.remain, remainText(c));
  setText(r.raw, `${enr}/${cap}`);
  const pct = cap > 0 ? Math.min(100, Math.round((enr / cap) * 100)) : 0;
  const w = `${pct}%`;
  if (r.bar.style.width !== w) r.bar.style.width = w;

  let label: string;
  let hover: string | null = null;
  let mod: string;
  let title: string | null = null;
  if (ctx.sel.has(id)) {
    label = "已选";
    mod = "is-sel";
  } else if (ctx.queue.has(id)) {
    label = "已加入";
    hover = "移出";
    mod = "is-in";
  } else if (isFull(c)) {
    label = "蹲";
    mod = "is-wait";
    title = "已满，加入抢课队列等余量";
  } else {
    label = "加入";
    mod = "is-add";
  }
  setClass(r.act, `gh-btn gh-act ${mod}`);
  setAttr(r.act, "data-label", label);
  setAttr(r.act, "data-hover", hover);
  setAttr(r.act, "aria-label", hover ? `${label}，点击移出` : label);
  setAttr(r.act, "title", title);
  r.act.disabled = mod === "is-sel";
}

function renderCourses() {
  const rows = $("courseRows");
  const empty = $("courseEmpty");
  const list = visibleCourses();

  if (state.courses.length === 0) {
    syncKeyed(rows, rowEls, [] as Course[], (c) => c.kcrwdm, createRow, () => {}, true);
    setHidden(empty, false);
    const html = state.loadingCourses
      ? `<span class="gh-spin"></span>正在加载课程…`
      : "暂无课程，点右上角刷新";
    if (empty.innerHTML !== html) empty.innerHTML = html;
    return;
  }

  // 课程列表刷新后，丢掉已不存在课程的缓存节点
  if (rowEls.size > state.courses.length) {
    const ids = new Set(state.courses.map((c) => c.kcrwdm));
    for (const k of [...rowEls.keys()]) if (!ids.has(k)) rowEls.delete(k);
  }

  const snap = state.activeSnapshot;
  const ctx: RowCtx = {
    run: new Set(state.running ? snap ?? state.wishlist : []),
    queue: new Set(state.wishlist),
    sel: new Set(state.selected.map((c) => c.kcrwdm)),
  };
  syncKeyed(rows, rowEls, list, (c) => c.kcrwdm, createRow, (el, c) => patchRow(el, c, ctx), true);

  setHidden(empty, list.length > 0);
  if (list.length === 0) setText(empty, "没有匹配的课程");
}

function bindCourseList() {
  $("courseRows").addEventListener("click", (e) => {
    const actEl = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
    const id = actEl?.closest<HTMLElement>(".gh-row")?.dataset.id;
    if (!actEl || !id) return;
    const c = courseById(id);
    if (!c) return;
    if (actEl.dataset.act === "detail") openDetail(c, actEl);
    else if (actEl.dataset.act === "toggle" && !isSelected(id)) toggleWishlist(id);
  });
}

// ---------- 侧栏：抢课队列 ----------

type QItem =
  | { kind: "q"; id: string; n: number; cand: boolean; pending: boolean }
  | { kind: "sep" }
  | { kind: "gone"; id: string };

function qKey(it: QItem): string {
  return it.kind === "sep" ? "sep" : `${it.kind}:${it.id}`;
}

function createQItem(it: QItem): HTMLElement {
  const el = document.createElement("div");
  if (it.kind === "sep") {
    el.className = "gh-q-sep";
    el.setAttribute("role", "separator");
    el.innerHTML = `<span>候补</span>`;
    return el;
  }
  el.dataset.id = it.id;
  if (it.kind === "q") {
    el.className = "gh-fav gh-q";
    el.draggable = true;
    el.title = "拖动调整发起顺序";
    el.innerHTML = `
      <span class="gh-q-idx"></span>
      <span class="gh-fav-txt"><span class="gh-fav-name"></span><span class="gh-fav-meta"></span></span>
      <span class="gh-tag">待生效</span>
      <span class="gh-dot"></span>
      <button class="gh-x" data-act="remove" title="移出队列" aria-label="移出队列"><i data-lucide="x"></i></button>`;
  } else {
    el.className = "gh-fav gh-q is-gone";
    el.innerHTML = `
      <span class="gh-q-idx">–</span>
      <span class="gh-fav-txt"><span class="gh-fav-name"></span><span class="gh-fav-meta">待移出 · 应用更改前仍在抢</span></span>
      <button class="gh-x" data-act="restore" title="放回队列" aria-label="放回队列"><i data-lucide="undo-2"></i></button>`;
  }
  return el;
}

function patchQItem(el: HTMLElement, it: QItem) {
  if (it.kind === "sep") return;
  const c = courseById(it.id);
  setText(el.querySelector(".gh-fav-name")!, c?.kcmc || it.id);
  if (it.kind === "gone") return;
  el.classList.toggle("is-cand", it.cand);
  el.classList.toggle("is-pending", it.pending);
  setText(el.querySelector(".gh-q-idx")!, String(it.n));
  setText(
    el.querySelector(".gh-fav-meta")!,
    c ? `${c.teaxm || "-"}  ·  ${remainText(c)}` : "-"
  );
  setClass(el.querySelector(".gh-dot")!, `gh-dot ${c ? capCls(c) : ""}`);
}

function renderWishlist() {
  const box = $("wishList");
  setText($("wishCount"), String(state.wishlist.length));

  const diff = queueDiff();
  const snap = new Set(state.activeSnapshot ?? []);
  const slots = queueSlots();
  const items: QItem[] = [];
  state.wishlist.forEach((id, i) => {
    if (slots !== null && i === slots) items.push({ kind: "sep" });
    items.push({
      kind: "q",
      id,
      n: i + 1,
      cand: slots !== null && i >= slots,
      pending: !!diff && !snap.has(id),
    });
  });
  diff?.removed.forEach((id) => items.push({ kind: "gone", id }));

  syncKeyed(box, wishEls, items, qKey, createQItem, patchQItem);
  setHidden($("wishEmpty"), items.length > 0);
}

function bindSidebar() {
  $("logoutBtn").addEventListener("click", () => App.logout());

  const box = $("wishList");
  box.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
    const id = btn?.closest<HTMLElement>(".gh-q")?.dataset.id;
    if (!btn || !id) return;
    if (btn.dataset.act === "remove" && state.wishlist.includes(id)) toggleWishlist(id);
    if (btn.dataset.act === "restore" && !state.wishlist.includes(id)) toggleWishlist(id);
  });

  // 拖拽排序：节点在抢课事件期间不会被替换，拖拽不会中断
  let dragId: string | null = null;
  const clearMarks = () =>
    box.querySelectorAll(".drop-above, .drop-below").forEach((n) => n.classList.remove("drop-above", "drop-below"));
  const target = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>(".gh-q[draggable='true']");

  box.addEventListener("dragstart", (e) => {
    const it = target(e);
    if (!it) return;
    dragId = it.dataset.id!;
    it.classList.add("dragging");
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", dragId);
    }
  });
  box.addEventListener("dragend", () => {
    box.querySelector(".dragging")?.classList.remove("dragging");
    clearMarks();
    dragId = null;
  });
  box.addEventListener("dragover", (e) => {
    const it = target(e);
    if (!it || !dragId) return;
    e.preventDefault();
    const from = state.wishlist.indexOf(dragId);
    const to = state.wishlist.indexOf(it.dataset.id!);
    const cls = from === to ? "" : from < to ? "drop-below" : "drop-above";
    if (cls && it.classList.contains(cls)) return;
    clearMarks();
    if (cls) it.classList.add(cls);
  });
  box.addEventListener("dragleave", (e) => {
    const it = target(e);
    if (it && !it.contains(e.relatedTarget as Node | null)) it.classList.remove("drop-above", "drop-below");
  });
  box.addEventListener("drop", (e) => {
    const it = target(e);
    if (!it || !dragId) return;
    e.preventDefault();
    clearMarks();
    const from = state.wishlist.indexOf(dragId);
    const to = state.wishlist.indexOf(it.dataset.id!);
    dragId = null;
    if (from >= 0 && to >= 0) moveWishlist(from, to);
  });

  $("selList").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-act='drop']");
    const id = btn?.closest<HTMLElement>(".gh-sel")?.dataset.id;
    if (!btn || !id || btn.disabled) return;
    const c = state.selected.find((x) => x.kcrwdm === id);
    if (!c) return;
    const label = btn.firstElementChild as HTMLElement;
    if (btn.dataset.confirm !== "1") {
      btn.dataset.confirm = "1";
      btn.classList.add("is-confirm");
      label.textContent = "确认?";
      window.setTimeout(() => {
        if (btn.dataset.confirm !== "1") return;
        btn.dataset.confirm = "0";
        btn.classList.remove("is-confirm");
        label.textContent = "退选";
      }, 2600);
      return;
    }
    btn.dataset.confirm = "0";
    btn.classList.remove("is-confirm");
    label.textContent = "退选中…";
    btn.disabled = true;
    dropCourse(c).finally(() => {
      btn.disabled = false;
      label.textContent = "退选";
    });
  });
}

// ---------- 侧栏：已选 ----------

function createSel(c: Course): HTMLElement {
  const el = document.createElement("div");
  el.className = "gh-fav gh-sel";
  el.dataset.id = c.kcrwdm;
  el.innerHTML = `
    <span class="gh-fav-txt"><span class="gh-fav-name"></span><span class="gh-fav-meta"></span></span>
    <button class="gh-x gh-drop" data-act="drop" aria-label="退选"><span>退选</span></button>`;
  return el;
}

function patchSel(el: HTMLElement, c: Course) {
  setText(el.querySelector(".gh-fav-name")!, c.kcmc);
  setText(el.querySelector(".gh-fav-meta")!, `${c.teaxm || "-"}  ·  ${c.jxbrs || 0}/${c.pkrs || 0}`);
  setHidden(el.querySelector<HTMLElement>(".gh-drop")!, state.semester?.canDrop === false);
}

function renderSelected() {
  const limit = state.semester?.limit ?? 0;
  setText($("selCount"), limit > 0 ? `${state.selected.length}/${limit}` : String(state.selected.length));
  syncKeyed($("selList"), selEls, state.selected, (c) => c.kcrwdm, createSel, patchSel);
  setHidden($("selEmpty"), state.selected.length > 0);
}

// ---------- ticker ----------

function bindTicker() {
  $("logToggle").addEventListener("click", () => setLogOpen(!logOpen));
  $("applyBtn").addEventListener("click", () => applyQueueChanges());
}

function logLine(l: GrabEvent): string {
  if (l.kind === "result") return `${l.courseName || ""}：${l.message || ""}`;
  if (l.kind === "queue") return `${l.courseName || ""} ${l.message || ""}`;
  return l.message || "";
}

function renderTicker() {
  const msg = $("tickMsg");
  const dot = $("tickDot");
  const diff = queueDiff();
  const last = state.logs[state.logs.length - 1];

  let text: string;
  let warn = false;
  if (state.applying) {
    text = "正在按新队列重启抢课…";
  } else if (diff) {
    const parts: string[] = [];
    if (diff.added.length) parts.push(`新增 ${diff.added.length}`);
    if (diff.removed.length) parts.push(`移出 ${diff.removed.length}`);
    if (diff.reordered) parts.push("顺序已调整");
    text = `队列改动未生效：${parts.join(" · ")}`;
    warn = true;
  } else if (state.running) {
    text = last ? logLine(last) : `抢课中 · 队列\u00A0${state.wishlist.length}\u00A0门`;
  } else if (selectedFull()) {
    text = `已选满 ${state.selected.length}/${state.semester?.limit}`;
    warn = true;
  } else {
    text = last ? logLine(last) : "就绪";
  }
  setText(msg, text);
  msg.classList.toggle("is-warn", warn);
  setClass(dot, `gh-tick-dot${state.running ? (diff ? " is-warn" : " is-live") : ""}`);
  setHidden($("applyBtn"), !diff || state.applying);
  renderTickStats();
}

function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const hh = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return hh > 0 ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
}

function renderTickStats() {
  const el = document.getElementById("tickStats");
  if (!el) return;
  const parts: string[] = [];
  if (state.running) parts.push(state.startedAt ? fmtDur(Date.now() - state.startedAt) : "运行中");
  if (state.running || state.attempts > 0) {
    parts.push(`尝试\u00A0${state.attempts}`, `成功\u00A0${state.successes}`);
  }
  setText(el, parts.join("  ·  "));
}

// ---------- 停靠日志 ----------

function setLogOpen(open: boolean) {
  logOpen = open;
  localStorage.setItem(LS_LOG_OPEN, open ? "1" : "0");
  renderDock();
  if (open) applyDockHeight();
  else document.documentElement.style.setProperty("--dock-h", "0px");
}

function clampLogH(h: number): number {
  const main = document.getElementById("mainCol");
  const header = document.getElementById("mainHeader");
  if (!main || !header) return h;
  const max = Math.max(LOG_MIN_H, Math.min(main.clientHeight * 0.55, main.clientHeight - header.offsetHeight - LIST_KEEP_H));
  return Math.round(Math.min(Math.max(h, LOG_MIN_H), max));
}

function applyDockHeight() {
  const dock = document.getElementById("logDock");
  if (!dock || !logOpen) return;
  const h = clampLogH(logH);
  dock.style.height = `${h}px`;
  document.documentElement.style.setProperty("--dock-h", `${h}px`);
}

function bindDock() {
  const dock = $("logDock");
  const handle = $("dockHandle");
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const startH = dock.offsetHeight;
    dock.classList.add("is-resizing");
    const move = (ev: PointerEvent) => {
      logH = clampLogH(startH + (startY - ev.clientY));
      applyDockHeight();
    };
    const end = () => {
      dock.classList.remove("is-resizing");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      localStorage.setItem(LS_LOG_H, String(logH));
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  });
  handle.addEventListener("dblclick", () => setLogOpen(false));

  $("logClear").addEventListener("click", async () => {
    try {
      await App.clearGrabResults();
    } catch {
      /* 忽略 */
    }
    clearLogs();
  });
}

function logEntryEl(l: GrabEvent): HTMLElement {
  const el = document.createElement("div");
  const kind = l.kind === "result" ? (l.success ? "ok" : "fail") : l.kind === "queue" ? "q" : "info";
  el.className = `gh-log-entry ${kind}`;
  el.innerHTML = `<span class="gh-log-time">${esc(l.time)}</span><span class="gh-log-msg">${esc(logLine(l))}</span>`;
  return el;
}

function renderDock() {
  const dock = $("logDock");
  setHidden(dock, !logOpen);
  const toggle = $("logToggle");
  toggle.classList.toggle("is-open", logOpen);
  setAttr(toggle, "aria-expanded", String(logOpen));
  if (!logOpen) return; // 收起时不动日志 DOM，展开时按序号补齐

  setText($("logCount"), String(state.logs.length));
  const list = $("logList");
  if (logRenderedVersion !== state.logsVersion) {
    logRenderedVersion = state.logsVersion;
    logRenderedSeq = 0;
    list.innerHTML = "";
  }
  if (state.logs.length === 0) {
    if (!list.firstElementChild) list.innerHTML = `<div class="gh-empty-sm">暂无日志</div>`;
    return;
  }
  const fresh = state.logs.filter((l) => (l.seq || 0) > logRenderedSeq);
  if (fresh.length === 0) return;
  list.querySelector(".gh-empty-sm")?.remove();

  // 新日志插在顶部；用户往下翻看旧日志时补偿 scrollTop，视口不跳
  // 补偿量按新插入节点自身高度算：到 300 条上限后底部同时裁掉旧条目，scrollHeight 不变
  const top = list.scrollTop;
  const added: HTMLElement[] = [];
  const frag = document.createDocumentFragment();
  for (let i = fresh.length - 1; i >= 0; i--) {
    const el = logEntryEl(fresh[i]);
    added.push(el);
    frag.appendChild(el);
  }
  list.insertBefore(frag, list.firstChild);
  if (top > 0) {
    const first = added[0];
    const last = added[added.length - 1];
    const h = last.offsetTop + last.offsetHeight - first.offsetTop;
    list.scrollTop = top + h;
  }
  while (list.children.length > 300) list.lastElementChild!.remove();
  logRenderedSeq = fresh[fresh.length - 1].seq || logRenderedSeq;
}

// ---------- 全局：快捷键 / 窗口尺寸 / 计时 ----------

function bindGlobals() {
  if (globalsBound) return;
  globalsBound = true;

  document.addEventListener("keydown", (e) => {
    if (!document.getElementById("courseList")) return; // 登录页
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault(); // 拦掉 WebView2 自带查找栏
      const q = $<HTMLInputElement>("q");
      q.focus();
      q.select();
      return;
    }
    if (mod && e.key === "Enter") {
      e.preventDefault();
      toggleRun();
      return;
    }
    if (e.key === "Escape") {
      if (detailCourse) {
        e.preventDefault();
        closeModal();
      } else if (logOpen) {
        setLogOpen(false);
      } else {
        const q = $<HTMLInputElement>("q");
        if (q.value || state.search) {
          e.preventDefault();
          clearTimeout(searchTimer);
          q.value = "";
          setSearch("");
        }
      }
    }
  });

  window.addEventListener("resize", () => {
    if (!document.getElementById("logDock")) return;
    applyDockHeight();
    updateChipMask();
  });

  window.setInterval(() => {
    if (state.running) renderTickStats();
  }, 1000);
}

// ---------- 详情弹窗 ----------

let detailCourse: Course | null = null;
let detailReturn: HTMLElement | null = null;

function bindModal() {
  const modal = $("modal");
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });
}

function closeModal() {
  const modal = $("modal");
  modal.classList.remove("open");
  modal.innerHTML = "";
  detailCourse = null;
  const back = detailReturn;
  detailReturn = null;
  if (back?.isConnected) back.focus();
}

/** 周次按连续段合并：[1..8, 10..16] → "1–8, 10–16" */
function weekRuns(weeks: number[]): string {
  const ws = [...new Set(weeks)].sort((a, b) => a - b);
  const runs: string[] = [];
  let start = ws[0];
  let prev = ws[0];
  for (let i = 1; i <= ws.length; i++) {
    const w = ws[i];
    if (w === prev + 1) {
      prev = w;
      continue;
    }
    runs.push(start === prev ? `${start}` : `${start}–${prev}`);
    start = prev = w;
  }
  return runs.join(", ");
}

function byNum(a: string, b: string): number {
  return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0) || a.localeCompare(b);
}

function scheduleHTML(schedules: CourseSchedule[]): string {
  const weeks = schedules.map((s) => parseInt(s.zc || "0", 10)).filter((w) => w > 0);
  const grouped = new Map<number, Set<string>>();
  schedules.forEach((s) => {
    const xq = parseInt(s.xq || "0", 10) || 0;
    if (!grouped.has(xq)) grouped.set(xq, new Set());
    (s.jcdm2 || "").split(",").forEach((j) => j.trim() && grouped.get(xq)!.add(j.trim()));
  });
  const days = [...grouped.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([xq, periods]) => {
      const day = WEEK_DAYS[xq - 1] || `周${xq}`;
      const ps = [...periods].sort(byNum).join(",");
      return `<span class="gh-schedule-item">${esc(day)}${ps ? `&nbsp;${esc(ps)}&nbsp;节` : ""}</span>`;
    })
    .join("");
  const wk = weeks.length ? `<div class="gh-weeks">第&nbsp;${esc(weekRuns(weeks))}&nbsp;周</div>` : "";
  return wk + days;
}

function openDetail(c: Course, from: HTMLElement) {
  detailCourse = c;
  detailReturn = from;
  const modal = $("modal");
  const inQueue = state.wishlist.includes(c.kcrwdm);
  const selected = isSelected(c.kcrwdm);
  const foot = selected
    ? `<button class="gh-btn gh-ghost" disabled>已选</button>`
    : inQueue
      ? `<button id="mAct" class="gh-btn gh-ghost">移出队列</button>`
      : `<button id="mAct" class="gh-btn gh-primary">加入队列</button>`;
  modal.innerHTML = `
    <div class="gh-modal-box" role="dialog" aria-modal="true" aria-labelledby="mTitle">
      <div class="gh-modal-head">
        <h3 id="mTitle">${esc(c.kcmc)}</h3>
        <button id="mClose" class="gh-icon-btn" aria-label="关闭"><i data-lucide="x"></i></button>
      </div>
      <div class="gh-modal-body">
        <span class="gh-detail-label">教师</span>
        <span class="gh-detail-val">${esc(c.teaxm) || "-"}</span>
        <span class="gh-detail-label">学分</span>
        <span class="gh-detail-val">${c.xf ? `${esc(c.xf)}&nbsp;学分` : "-"}</span>
        <span class="gh-detail-label">分类</span>
        <span class="gh-detail-val">${esc(catOf(c)) || "-"}</span>
        <span class="gh-detail-label">余量</span>
        <span class="gh-detail-val gh-detail-remain ${capCls(c)}"><b>${esc(remainText(c))}</b><span class="gh-cap-raw">${c.jxbrs || 0}/${c.pkrs || 0}</span></span>
        <span class="gh-detail-label">上课时间</span>
        <div id="mSchedule" class="gh-schedule"><span class="gh-spin"></span></div>
      </div>
      <div class="gh-modal-foot">${foot}</div>
    </div>
  `;
  modal.classList.add("open");
  refreshIcons(modal);

  const close = modal.querySelector<HTMLButtonElement>("#mClose")!;
  close.addEventListener("click", closeModal);
  close.focus();
  modal.querySelector("#mAct")?.addEventListener("click", () => {
    toggleWishlist(c.kcrwdm);
    closeModal();
  });

  fetchSchedule(c.kcrwdm)
    .then((schedules) => {
      if (detailCourse?.kcrwdm !== c.kcrwdm) return;
      const box = modal.querySelector("#mSchedule")!;
      if (!schedules || schedules.length === 0) box.textContent = "暂无上课时间信息";
      else box.innerHTML = scheduleHTML(schedules);
    })
    .catch(() => {
      if (detailCourse?.kcrwdm !== c.kcrwdm) return;
      modal.querySelector("#mSchedule")!.textContent = "获取失败";
    });
}
