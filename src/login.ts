// 登录视图：内置教务系统登录窗口（主入口）+ 手动导入 JSESSIONID（备用）
import { openLoginWindow, importSession, state, errMsg, toastErr } from "./store";
import { esc, refreshIcons } from "./ui";

export function renderLogin(root: HTMLElement, expired: boolean) {
  root.innerHTML = `
    <div class="login-wrap">
      <div class="login-card">
        <div class="login-brand">
          <span class="gh-logo"><i data-lucide="graduation-cap"></i></span>
          <div>
            <div class="login-title">广工抢课助手</div>
            <div class="login-sub">桌面版${state.version ? " v" + esc(state.version) : ""}</div>
          </div>
        </div>
        ${expired ? `<div class="login-expired">登录已失效，请重新登录教务系统</div>` : ""}
        <button id="ssoBtn" class="gh-btn gh-primary gh-block">
          <i data-lucide="log-in"></i>
          <span>登录教务系统</span>
        </button>
        <div id="ssoHint" class="login-hint" hidden>已打开登录窗口，完成认证后自动进入</div>
        <details class="login-manual">
          <summary>手动导入 JSESSIONID</summary>
          <div class="login-manual-body">
            <div class="login-manual-row">
              <input id="jsessionid" class="gh-input mono" type="text" spellcheck="false"
                     placeholder="粘贴 JSESSIONID" autocomplete="off" />
              <button id="importBtn" class="gh-btn gh-ghost"><span>导入</span></button>
            </div>
            <ol class="login-steps">
              <li>在浏览器登录教务系统 <span class="mono">jxfw.gdut.edu.cn</span></li>
              <li>按 <span class="mono">F12</span> 打开开发者工具，进入「应用 / Storage」→「Cookies」</li>
              <li>复制 <span class="mono">JSESSIONID</span> 的值粘贴到上方</li>
            </ol>
          </div>
        </details>
        <div class="login-foot">密码仅提交至广工官网，登出或退出自动清理 Cookie</div>
      </div>
    </div>
  `;
  refreshIcons(root);

  const ssoBtn = root.querySelector<HTMLButtonElement>("#ssoBtn")!;
  const ssoHint = root.querySelector<HTMLElement>("#ssoHint")!;
  const manual = root.querySelector<HTMLDetailsElement>(".login-manual")!;
  const input = root.querySelector<HTMLInputElement>("#jsessionid")!;
  const importBtn = root.querySelector<HTMLButtonElement>("#importBtn")!;

  ssoBtn.addEventListener("click", async () => {
    try {
      await openLoginWindow();
      ssoHint.hidden = false;
    } catch (e) {
      toastErr(errMsg(e));
    }
  });

  manual.addEventListener("toggle", () => {
    if (manual.open) input.focus();
  });

  const submitManual = async () => {
    const v = input.value.trim();
    if (!v) {
      toastErr("请先粘贴 JSESSIONID");
      return;
    }
    importBtn.disabled = true;
    (importBtn.firstElementChild as HTMLElement).textContent = "验证中…";
    try {
      await importSession(v);
    } catch (e) {
      toastErr(errMsg(e));
      importBtn.disabled = false;
      (importBtn.firstElementChild as HTMLElement).textContent = "导入";
    }
  };

  importBtn.addEventListener("click", submitManual);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitManual();
  });
}
