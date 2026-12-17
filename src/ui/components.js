import { escapeHtml } from "../core/text.js";
import { statusInfo } from "./layout.js";

export function glyph(id, size = 12) {
  return `<svg width="${size}" height="${size}" aria-hidden="true"><use href="#${id}"/></svg>`;
}

export function badge(status, overrideLabel) {
  const info = statusInfo(status);
  return `<span class="badge b-${escapeHtml(infoClass(status))}">${glyph(info.glyph)}${escapeHtml(overrideLabel || info.label)}</span>`;
}

const CLASS_BY_STATUS = {
  claimed: "claimed", already: "already", ok: "ok", inactive: "inactive", pending: "pending",
  partial: "partial", skipped: "skipped", rate_limited: "rate", login_required: "login",
  deferred: "defer", waiting: "wait", error: "error",
};
// 状态 → 徽章配色 class。导出是为了让说明页的词汇表复用同一份映射 ——
// 那里曾自己写一段 if/else，把 waiting 配成了绿色（全站其它地方是蓝色）。
export function infoClass(status) {
  return CLASS_BY_STATUS[status] || "error";
}

export function alertBox(kind, html) {
  const map = { bad: "bad", warn: "warn", info: "info" };
  const icon = kind === "info" ? "g-clock" : "g-tri";
  return `<div class="alert ${map[kind] || "info"}">${glyph(icon, 14)}<span>${html}</span></div>`;
}

// 工具声明的醒目提示（新增账号页顶部）：比 alertBox 更大、左边一条粗色带。
// 内容是工具自己写的普通文本，这里统一转义。
export function noticeBox(notice) {
  if (!notice) return "";
  const kind = ["bad", "warn", "info"].includes(notice.kind) ? notice.kind : "warn";
  const icon = kind === "info" ? "g-clock" : "g-tri";
  const title = notice.title ? `<div class="notice-t">${escapeHtml(notice.title)}</div>` : "";
  return `<div class="notice ${kind}" role="alert">${glyph(icon, 18)}<div>${title}<div>${escapeHtml(notice.text || "")}</div></div></div>`;
}

export function sectionHead(title, sub, rightHtml) {
  return `<div class="h"><h2>${escapeHtml(title)}</h2>${sub ? `<span class="sub">${escapeHtml(sub)}</span>` : ""}`
    + `${rightHtml ? `<span class="spacer"></span>${rightHtml}` : ""}</div>`;
}

export function emptyState({ title, lines, actions }) {
  return `<div class="empty"><div class="mark">${glyph("g-key", 22)}</div>
    <b class="cap">${escapeHtml(title)}</b>
    ${lines && lines.length ? `<p class="sub mt">${escapeHtml(lines.join(" "))}</p>` : ""}
    ${actions && actions.length ? `<div class="acts center mt">${actions.join("")}</div>` : ""}
  </div>`;
}

export function chip(text, off) {
  return `<span class="chip${off ? " off" : ""}">${escapeHtml(text)}</span>`;
}

export function button(href, text, style = "", small = false) {
  return `<a class="btn${style ? ` ${style}` : ""}${small ? " sm" : ""}" href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;
}
