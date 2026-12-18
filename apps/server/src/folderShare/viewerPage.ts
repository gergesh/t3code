// oxlint-disable effecttsgo/node-builtin-import -- hashes the constant page once at load, outside any request
import * as NodeCrypto from "node:crypto";

/**
 * The page a folder link opens: one self-contained document with no build step and no T3 bundle,
 * so it loads fast on a phone and nothing in it can reach the app's origin state. It talks only
 * to its own `api/list` and `file` routes, with relative URLs under `/api/share/<token>/`, so the script
 * never holds the token. Every name from the host is written with `textContent`.
 */
const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1c1c1e;--muted:#6b6b70;--line:#e4e4e7;--hover:#f4f4f5;--accent:#2563eb}
@media(prefers-color-scheme:dark){:root{--bg:#111113;--fg:#f2f2f3;--muted:#9a9aa0;--line:#2a2a2e;--hover:#1b1b1e;--accent:#6ea0ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{position:sticky;top:0;z-index:2;background:var(--bg);border-bottom:1px solid var(--line);padding:10px 8px}
.wrap{max-width:960px;margin:0 auto;padding:0 8px}
.crumbs{display:flex;flex-wrap:wrap;gap:2px 6px;align-items:center;font-weight:600;min-height:24px}
.crumbs a{color:var(--fg);text-decoration:none;max-width:40vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.crumbs a:hover{color:var(--accent)}
.crumbs span{color:var(--muted)}
.bar{display:flex;gap:8px;align-items:center;margin-top:8px;color:var(--muted);font-size:13px}
.bar .grow{flex:1}
select,button{font:inherit;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:4px 8px;cursor:pointer}
button:hover,select:hover{background:var(--hover)}
main{max-width:960px;margin:0 auto;padding:0 8px 48px}
.row{display:grid;grid-template-columns:28px 1fr auto auto 32px;gap:10px;align-items:center;padding:9px 8px;border-bottom:1px solid var(--line);cursor:pointer}
.row:hover{background:var(--hover)}
.row .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .meta{color:var(--muted);font-size:13px;white-space:nowrap}
.row .dl{color:var(--muted);text-decoration:none;text-align:center;padding:4px}
.row .dl:hover{color:var(--accent)}
.badge{width:28px;height:28px;border-radius:6px;display:grid;place-items:center;font-size:9px;font-weight:700;text-transform:uppercase;background:var(--line);color:var(--muted)}
.badge.dir{background:var(--accent);color:var(--bg)}
.empty,.more{padding:24px;text-align:center;color:var(--muted)}
.more button{padding:8px 16px}
@media(max-width:560px){.row{grid-template-columns:28px 1fr 32px}.row .meta{display:none}.row .name{white-space:normal;word-break:break-word}}
#viewer{position:fixed;inset:0;z-index:5;background:#0c0c0d;display:none;flex-direction:column;color:#fff}
#viewer.open{display:flex}
#viewer .top{display:flex;gap:8px;align-items:center;padding:10px 12px}
#viewer .top .title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#viewer .top a,#viewer .top button{color:#fff;background:rgba(255,255,255,.14);border:0;border-radius:6px;padding:6px 10px;text-decoration:none;font-size:14px}
#viewer .stage{flex:1;min-height:0;display:grid;place-items:center;padding:0 8px 12px}
#viewer img,#viewer video,#viewer iframe{max-width:100%;max-height:100%;border:0}
#viewer iframe{width:100%;height:100%;background:#fff}
#viewer audio{width:min(560px,100%)}
#viewer pre{margin:0;width:100%;height:100%;overflow:auto;background:#161618;padding:12px;border-radius:8px;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
`;

const SCRIPT = `
(() => {
  "use strict";
  const IMAGE = new Set(["png","jpg","jpeg","gif","webp","avif","bmp","svg"]);
  const VIDEO = new Set(["mp4","m4v","webm","mov","ogv","mkv"]);
  const AUDIO = new Set(["mp3","m4a","aac","wav","flac","ogg","opus"]);
  const TEXT = new Set(["txt","md","log","json","csv","tsv","yml","yaml","toml","ini","xml","srt","vtt","js","ts","tsx","jsx","py","rb","go","rs","c","h","cpp","java","sh","css","sql","html"]);
  const TEXT_PREVIEW_BYTES = 262144;
  const state = { path: "", sort: "name", dir: "asc", entries: [], next: null, total: 0, token: 0 };
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    }
    node.append(...kids);
    return node;
  };
  const ext = (name) => { const i = name.lastIndexOf("."); return i < 0 ? "" : name.slice(i + 1).toLowerCase(); };
  const kindOf = (entry) => {
    if (entry.kind === "directory") return "dir";
    const e = ext(entry.name);
    return IMAGE.has(e) ? "image" : VIDEO.has(e) ? "video" : AUDIO.has(e) ? "audio" : e === "pdf" ? "pdf" : TEXT.has(e) ? "text" : "file";
  };
  const join = (base, name) => (base ? base + "/" + name : name);
  const fileUrl = (path, download) => "file?path=" + encodeURIComponent(path) + (download ? "&download=1" : "");
  const sizeText = (bytes) => {
    if (bytes < 1024) return bytes + " B";
    const units = ["KB", "MB", "GB", "TB"];
    let value = bytes / 1024, i = 0;
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
    return value.toFixed(value < 10 ? 1 : 0) + " " + units[i];
  };
  const dateText = (ms) => ms ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
  const pathFromHash = () => { try { return decodeURIComponent(location.hash.slice(2)); } catch { return ""; } };
  const goto = (path) => { location.hash = "#/" + encodeURIComponent(path).replaceAll("%2F", "/"); };

  const renderCrumbs = (shareName) => {
    const box = $("crumbs");
    box.replaceChildren();
    const parts = state.path ? state.path.split("/") : [];
    box.append(el("a", { href: "#/", text: shareName }));
    let acc = "";
    for (const part of parts) {
      acc = join(acc, part);
      const target = acc;
      box.append(el("span", { text: "/" }), el("a", { href: "#/" + encodeURIComponent(target).replaceAll("%2F", "/"), text: part }));
    }
  };

  const renderRows = () => {
    const list = $("list");
    list.replaceChildren();
    if (state.entries.length === 0) list.append(el("div", { class: "empty", text: "This folder is empty." }));
    state.entries.forEach((entry, index) => {
      const kind = kindOf(entry);
      const path = join(state.path, entry.name);
      const dl = kind === "dir"
        ? el("div", { class: "dl" })
        : el("a", { class: "dl", href: fileUrl(path, true), title: "Download", "aria-label": "Download " + entry.name, text: "\\u2193" });
      dl.addEventListener("click", (event) => event.stopPropagation());
      const row = el("div", { class: "row", role: "link", tabindex: "0" },
        el("div", { class: "badge" + (kind === "dir" ? " dir" : ""), text: kind === "dir" ? "dir" : ext(entry.name).slice(0, 4) }),
        el("div", { class: "name", text: entry.name }),
        el("div", { class: "meta", text: kind === "dir" ? "" : sizeText(entry.size) }),
        el("div", { class: "meta", text: dateText(entry.modifiedAt) }),
        dl);
      const open = () => (kind === "dir" ? goto(path) : preview(index));
      row.addEventListener("click", open);
      row.addEventListener("keydown", (event) => { if (event.key === "Enter") open(); });
      list.append(row);
    });
    const more = $("more");
    more.replaceChildren();
    if (state.next !== null) {
      more.append(el("button", { text: "Load more (" + state.entries.length + " of " + state.total + ")", onclick: () => load(true) }));
    }
  };

  const load = async (append) => {
    const ticket = ++state.token;
    const params = new URLSearchParams({ path: state.path, sort: state.sort, dir: state.dir });
    if (append && state.next !== null) params.set("cursor", String(state.next));
    let body;
    try {
      const response = await fetch("api/list?" + params, { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      body = await response.json();
    } catch {
      if (ticket !== state.token) return;
      $("list").replaceChildren(el("div", { class: "empty", text: "This folder is not available." }));
      $("more").replaceChildren();
      return;
    }
    if (ticket !== state.token) return;
    state.entries = append ? state.entries.concat(body.listing.entries) : body.listing.entries;
    state.next = body.listing.nextCursor;
    state.total = body.listing.total;
    document.title = (state.path ? state.path.split("/").pop() + " \\u2013 " : "") + body.name;
    renderCrumbs(body.name);
    $("count").textContent = state.total + (state.total === 1 ? " item" : " items");
    renderRows();
  };

  let current = -1;
  const closePreview = () => { const v = $("viewer"); v.classList.remove("open"); $("stage").replaceChildren(); current = -1; };
  const previewable = () => state.entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => kindOf(entry) !== "dir" && kindOf(entry) !== "file");
  const preview = async (index) => {
    const entry = state.entries[index];
    const kind = kindOf(entry);
    const path = join(state.path, entry.name);
    if (kind === "file") { location.href = fileUrl(path, true); return; }
    current = index;
    const stage = $("stage");
    stage.replaceChildren();
    $("title").textContent = entry.name;
    $("download").href = fileUrl(path, true);
    $("viewer").classList.add("open");
    const url = fileUrl(path, false);
    if (kind === "image") stage.append(el("img", { src: url, alt: entry.name }));
    else if (kind === "video") stage.append(el("video", { src: url, controls: "", autoplay: "", playsinline: "" }));
    else if (kind === "audio") stage.append(el("audio", { src: url, controls: "", autoplay: "" }));
    else if (kind === "pdf") stage.append(el("iframe", { src: url, title: entry.name }));
    else {
      const pre = el("pre", { text: "Loading\\u2026" });
      stage.append(pre);
      try {
        const response = await fetch(url, { headers: { Range: "bytes=0-" + (TEXT_PREVIEW_BYTES - 1) } });
        const text = await response.text();
        if (current === index) pre.textContent = text + (entry.size > TEXT_PREVIEW_BYTES ? "\\n\\n\\u2026 (first " + sizeText(TEXT_PREVIEW_BYTES) + " shown)" : "");
      } catch { if (current === index) pre.textContent = "This file cannot be shown."; }
    }
  };
  const step = (delta) => {
    const items = previewable();
    const at = items.findIndex((item) => item.index === current);
    const next = items[at + delta];
    if (next) preview(next.index);
  };

  $("close").addEventListener("click", closePreview);
  $("prev").addEventListener("click", () => step(-1));
  $("next").addEventListener("click", () => step(1));
  document.addEventListener("keydown", (event) => {
    if (current < 0) return;
    if (event.key === "Escape") closePreview();
    else if (event.key === "ArrowLeft") step(-1);
    else if (event.key === "ArrowRight") step(1);
  });
  $("sort").addEventListener("change", (event) => { state.sort = event.target.value; load(false); });
  $("dir").addEventListener("click", () => { state.dir = state.dir === "asc" ? "desc" : "asc"; $("dir").textContent = state.dir === "asc" ? "\\u2191" : "\\u2193"; load(false); });
  const onRoute = () => { closePreview(); state.path = pathFromHash(); state.entries = []; state.next = null; load(false); };
  window.addEventListener("hashchange", onRoute);
  onRoute();
})();
`;

const BODY = `<header><div class="wrap">
<div class="crumbs" id="crumbs"></div>
<div class="bar"><span id="count"></span><span class="grow"></span>
<select id="sort" aria-label="Sort by"><option value="name">Name</option><option value="modified">Modified</option><option value="size">Size</option></select>
<button id="dir" type="button" aria-label="Reverse order">↑</button></div>
</div></header>
<main><div id="list"></div><div class="more" id="more"></div></main>
<div id="viewer" role="dialog" aria-modal="true"><div class="top"><button id="prev" type="button" aria-label="Previous">‹</button><button id="next" type="button" aria-label="Next">›</button><span class="title" id="title"></span><a id="download" href="#" download>Download</a><button id="close" type="button" aria-label="Close">✕</button></div><div class="stage" id="stage"></div></div>`;

const hash = (source: string) =>
  `'sha256-${NodeCrypto.createHash("sha256").update(source).digest("base64")}'`;

/** Scripts and styles run only if they are these exact bytes; media, fetch and frames stay on this origin. */
export const FOLDER_SHARE_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": [
    "default-src 'none'",
    `script-src ${hash(SCRIPT)}`,
    `style-src ${hash(STYLE)}`,
    "img-src 'self'",
    "media-src 'self'",
    "frame-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
} as const;

export const FOLDER_SHARE_PAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>Shared folder</title><style>${STYLE}</style></head><body>${BODY}<script>${SCRIPT}</script></body></html>`;
