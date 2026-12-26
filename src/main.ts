// 入口：登录态路由 + mygo 事件订阅
import "./style.css";
import { App, events } from "./mygo";
import { renderLogin } from "./login";
import { renderMain } from "./app";
import { initToastHost, refreshIcons } from "./ui";
import {
  state, emit, resetRenders, resetRunState, loadAll, fetchGrabResults, handleGrabEvent,
} from "./store";

const root = document.getElementById("app")!;
let view: "login" | "main" | null = null;

function showLogin(expired = false) {
  if (view === "login") return;
  view = "login";
  resetRenders();
  resetRunState();
  document.documentElement.style.setProperty("--dock-h", "0px");
  renderLogin(root, expired);
  refreshIcons();
}

async function showMain() {
  if (view === "main") return;
  view = "main";
  resetRenders();
  renderMain(root);
  await loadAll();
  await fetchGrabResults();
  emit();
}

initToastHost();

events.sessionChanged.on((ev) => {
  state.loggedIn = ev.loggedIn;
  if (ev.loggedIn) {
    showMain();
  } else {
    showLogin(ev.expired);
  }
});

events.grabUpdated.on((ev) => {
  handleGrabEvent(ev);
});

(async () => {
  try {
    const s = await App.status();
    state.version = s.version;
    state.loggedIn = s.loggedIn;
    if (s.loggedIn) await showMain();
    else showLogin();
  } catch {
    showLogin();
  }
})();
