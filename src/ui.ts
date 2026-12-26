// DOM 小工具 + toast + 图标刷新
import { createIcons, icons } from "lucide";

export function h(html: string): HTMLElement {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild as HTMLElement;
}

export function esc(s: string | undefined | null): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 只替换 root 内尚未渲染的 <i data-lucide>；局部更新时传入新插入的节点 */
export function refreshIcons(root: Element | Document = document) {
  createIcons({ icons, root, attrs: { width: 15, height: 15 } });
}

export function initToastHost() {
  document.addEventListener("gch-toast", (e) => {
    const { msg, kind } = (e as CustomEvent).detail as { msg: string; kind: "ok" | "err" };
    let host = document.getElementById("toastHost");
    if (!host) {
      host = h(`<div id="toastHost" class="gh-toasts" aria-live="polite"></div>`);
      document.body.appendChild(host);
    }
    const t = h(`<div class="gh-toast ${kind === "err" ? "is-err" : ""}"></div>`);
    t.innerHTML = kind === "err" ? "✕" : "✓";
    const span = document.createElement("span");
    span.textContent = msg;
    t.appendChild(span);
    host.appendChild(t);
    while (host.children.length > 4) host.firstElementChild!.remove();
    setTimeout(() => t.classList.add("out"), 2600);
    setTimeout(() => t.remove(), 3000);
  });
}
