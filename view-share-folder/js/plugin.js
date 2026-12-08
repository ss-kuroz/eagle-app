/**
 * plugin.js — "Share folder": bấm plugin (hoặc phím tắt gán trong Eagle Preferences →
 * Shortcuts → Plugin) là share ngay folder đang chọn, bật Live sync, copy link.
 *
 * Folder đã có share thì đồng bộ lại và trả đúng link cũ. Tuỳ chọn lấy từ "Mặc định
 * khi share" của plugin View Share (settings.json dùng chung); token tự tìm trong .env.
 * Live sync chạy trong plugin View Share (background service), không phải ở đây.
 * Các file js/publish.js, eagle-share.js, settings.js, ffmpeg-locate.js là bản copy
 * từ ../view-share/js (scripts/sync-shared.mjs).
 */
"use strict";

const path = require("node:path");

let pub = null;
let es = null;
let st = null;
let pluginPath = "";
let bins = null;
let job = null;

const $ = (s) => document.querySelector(s);
const fmtSize = (n) => {
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};

const applyTheme = (theme) => {
  const t = String(theme || eagle.app?.theme || "").toUpperCase();
  document.body.classList.toggle("light", t === "LIGHT" || t === "LIGHTGRAY");
};

const say = (msg, err = false) => {
  $("#state").textContent = msg;
  $("#state").className = `state ${err ? "err" : "muted"}`;
};

const setProgress = (p) => {
  $("#progress").hidden = !p;
  if (!p) return;
  const frac = p.bytesTotal ? p.bytesDone / p.bytesTotal : p.total ? p.done / p.total : 0;
  $("#progress").firstElementChild.style.width = `${Math.round(frac * 100)}%`;
  say(
    p.phase === "scan"
      ? "Đang đọc folder…"
      : p.phase === "optimize"
        ? `Nén ảnh để xem trên web ${p.done}/${p.total}…`
      : p.phase === "preview"
        ? `Tạo video preview ${p.done}/${p.total}…`
        : p.phase === "manifest"
          ? "Đang ghi trang…"
          : `Upload ${p.done}/${p.total} file · ${fmtSize(p.bytesDone)} / ${fmtSize(p.bytesTotal)}`,
  );
};

const copy = async (text) => {
  try {
    if (eagle.clipboard?.writeText) eagle.clipboard.writeText(text);
    else await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
};

const shareSelected = async () => {
  if (job) return;
  $("#btn-again").hidden = true;
  $("#result").hidden = true;
  const cfg = st.loadSettings(pluginPath);
  if (!cfg.token) {
    say("Chưa có admin token: mở plugin View Share → Kết nối Cloudflare để nhập.", true);
    return;
  }
  const [folder] = await eagle.folder.getSelected();
  if (!folder) {
    $("#folder-name").textContent = "— chưa chọn folder —";
    say("Chọn một folder ở sidebar Eagle rồi bấm lại plugin.", true);
    $("#btn-again").hidden = false;
    return;
  }
  $("#folder-name").textContent = folder.name;
  $("#folder-info").textContent = "";
  job = new AbortController();
  $("#btn-cancel").hidden = false;
  try {
    const api = pub.createApi({ baseUrl: cfg.storeUrl, publicUrl: cfg.baseUrl, token: cfg.token });
    say("Đang kiểm tra share…");
    const { shares } = await api.list(job.signal);
    const existing = es.findShare(shares, eagle, folder.id);
    const defaults = st.publishOptions(cfg.defaults);
    // Share có sẵn: giữ tuỳ chọn cũ nhưng luôn bật live sync (đúng ý "share folder này").
    const opts = existing ? { ...es.optsOfShare(existing, defaults), liveSync: true } : defaults;
    $("#folder-info").textContent = existing ? "Đã có share — đồng bộ lại, giữ link cũ" : "Share mới";
    const res = await es.shareFolder({
      eagle, pub, api, folderId: folder.id, share: existing, opts, bins,
      tmpBase: path.join(eagle.os.tmpdir(), "eagle-view-share"),
      onProgress: setProgress, signal: job.signal,
    });
    setProgress(null);
    $("#result").hidden = false;
    $("#result-url").value = res.url;
    const copied = await copy(res.url);
    const live = opts.liveSync ? " · live sync bật (khi View Share đang chạy)" : "";
    say(`${copied ? "Đã copy link. " : ""}${res.itemCount} item · upload ${res.uploaded} file (${fmtSize(res.bytes)})${live}`);
  } catch (err) {
    setProgress(null);
    const cleaned = typeof err.cleanedUp === "number" ? ` · đã dọn ${err.cleanedUp} file dở trên server` : "";
    say((job?.signal.aborted ? "Đã huỷ." : err.message) + cleaned, true);
    console.error(err);
  } finally {
    job = null;
    $("#btn-cancel").hidden = true;
    $("#btn-again").hidden = false;
  }
};

let ready = null;

eagle.onPluginCreate((plugin) => {
  pluginPath = plugin.path;
  pub = require(path.join(plugin.path, "js", "publish.js"));
  es = require(path.join(plugin.path, "js", "eagle-share.js"));
  st = require(path.join(plugin.path, "js", "settings.js"));
  const { locateFfmpeg } = require(path.join(plugin.path, "js", "ffmpeg-locate.js"));
  const start = async () => {
    applyTheme();
    $("#btn-copy").addEventListener("click", () => copy($("#result-url").value));
    $("#btn-open").addEventListener("click", () => {
      const url = $("#result-url").value;
      return eagle.shell?.openExternal ? eagle.shell.openExternal(url) : window.open(url, "_blank");
    });
    $("#btn-cancel").addEventListener("click", () => job?.abort());
    $("#btn-again").addEventListener("click", shareSelected);
    const found = await locateFfmpeg(eagle);
    bins = found.ffmpeg ? { ffmpeg: found.ffmpeg, ffprobe: found.ffprobe } : null;
  };
  ready =
    document.readyState === "loading"
      ? new Promise((resolve) => document.addEventListener("DOMContentLoaded", () => resolve(start())))
      : start();
});

// Mỗi lần bấm plugin (hoặc phím tắt) là share folder đang chọn.
eagle.onPluginRun(async () => {
  await ready;
  await shareSelected();
});

eagle.onThemeChanged?.((theme) => applyTheme(theme));

eagle.onPluginBeforeExit(() => job?.abort());
