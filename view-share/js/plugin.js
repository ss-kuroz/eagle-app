/**
 * plugin.js — "View Share": quản lý share + live sync (background service).
 *
 * Plugin chạy ở serviceMode nên khởi động cùng Eagle (cửa sổ ẩn) và giữ live sync
 * (js/live-sync.js) cho các share bật Live sync của library đang mở. Bấm icon plugin
 * là mở cửa sổ quản lý: danh sách share (dung lượng trên server, Live sync bật/tắt, đồng bộ
 * ngay, ngừng share = xoá trên server), upload dở, mặc định khi share, và share nhanh
 * folder đang chọn.
 *
 * Plugin "Share folder" (../view-share-folder) dùng chung settings.json + kho server; share
 * nó tạo sẽ được live sync ở đây sau lượt refresh danh sách kế tiếp (≤ 60 s).
 * File nằm trên server (view-share-store, upload qua Tailscale); Worker chỉ phục vụ.
 */
"use strict";

const path = require("node:path");

const POLL_FOLDER_MS = 1000;
const REFRESH_LIST_MS = 15000; // thấy share mới bật live sync (từ plugin View Share Folder) sau ≤ 15 s

let pub = null; // js/publish.js
let es = null; // js/eagle-share.js
let st = null; // js/settings.js
let sync = null; // live-sync instance
let pluginPath = "";
let bins = null; // { ffmpeg, ffprobe }
let api = null;
let cfg = null; // settings đã load
let shares = []; // /api/admin/shares (kể cả upload dở: orphan = true)
let totalBytes = 0;
let folder = null; // folder đang chọn { id, name }
let job = null; // AbortController của publish tay
let toggling = null;
let visible = false;
let folderTimer = null;

const $ = (s) => document.querySelector(s);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtSize = (n) => {
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};
const fmtDate = (ms) =>
  ms ? new Date(ms).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", dateStyle: "short", timeStyle: "short" }) : "";
const fmtTime = (ms) =>
  ms ? new Date(ms).toLocaleTimeString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit" }) : "";

const applyTheme = (theme) => {
  const t = String(theme || eagle.app?.theme || "").toUpperCase();
  document.body.classList.toggle("light", t === "LIGHT" || t === "LIGHTGRAY");
};

// Một publish tại một thời điểm (tay hoặc live sync).
let lockChain = Promise.resolve();
let locked = false;
const withLock = (fn) => {
  const run = lockChain.then(async () => {
    locked = true;
    try {
      return await fn();
    } finally {
      locked = false;
    }
  });
  lockChain = run.catch(() => {});
  return run;
};

// ---------------------------------------------------------------- settings / kết nối

const readDefaultsUi = () => ({
  subfolders: $("#d-subfolders").checked,
  originals: $("#d-originals").checked,
  maxOriginalMB: Math.max(0, Number($("#d-max").value) || 0),
  previews: $("#d-previews").checked,
  liveSync: $("#d-live").checked,
});

const fillDefaultsUi = (d) => {
  $("#d-subfolders").checked = d.subfolders;
  $("#d-originals").checked = d.originals;
  $("#d-max").value = d.maxOriginalMB;
  $("#d-previews").checked = d.previews && Boolean(bins);
  $("#d-live").checked = d.liveSync;
};

const setConn = (state, msg = "") => {
  const pill = $("#conn-state");
  pill.className = `pill ${state === "ok" ? "ok" : state === "err" ? "err" : ""}`;
  pill.textContent = state === "ok" ? "đã kết nối" : state === "err" ? "lỗi" : "chưa kiểm tra";
  $("#conn-msg").textContent = msg;
  $("#conn-msg").className = state === "err" ? "err" : "muted";
};

const showTokenSource = () => {
  $("#token-src").textContent = !cfg.token
    ? "Chưa có token. Dán EAGLE_VIEW_SHARE_TOKEN (trong file .env của bạn) vào ô dưới, cùng địa chỉ kho và Worker."
    : cfg.tokenSource === "settings"
      ? `Token đã lưu trong ${cfg.file}`
      : `Token tự lấy từ ${cfg.tokenSource}`;
};

const connect = async ({ save = false } = {}) => {
  if (save) {
    const token = $("#token").value.trim();
    st.saveSettings({ baseUrl: $("#base-url").value.trim(), storeUrl: $("#store-url").value.trim(), ...(token ? { token } : {}) });
    cfg = st.loadSettings(pluginPath);
    showTokenSource();
  }
  try {
    api = pub.createApi({ baseUrl: cfg.storeUrl, publicUrl: cfg.baseUrl, token: cfg.token });
    const ping = await api.ping();
    setConn("ok", `kho ${api.baseUrl} · còn trống ${fmtSize(ping.freeBytes || 0)} · link qua ${api.publicUrl}`);
    await refreshShares();
    return true;
  } catch (err) {
    api = null;
    setConn("err", err.message);
    $("#conn").open = true;
    $("#shares").innerHTML = `<p class="err">${esc(err.message)}</p>`;
    return false;
  } finally {
    updateButtons();
  }
};

// ---------------------------------------------------------------- folder đang chọn

const shareForFolder = (folderId) => es.findShare(shares, eagle, folderId);

const syncFolder = async (force = false) => {
  let sel = [];
  try {
    sel = await eagle.folder.getSelected();
  } catch {
    return;
  }
  const f = sel[0] || null;
  if (!force && (f?.id || null) === (folder?.id || null)) return;
  if (job) return;
  if (!f) {
    folder = null;
    $("#production").checked = false;
    $("#folder-name").textContent = "— chưa chọn folder —";
    $("#folder-info").textContent = "Chọn một folder ở sidebar của Eagle.";
    $("#result").hidden = true;
    updateButtons();
    return;
  }
  folder = { id: f.id, name: f.name };
  const existing = shareForFolder(f.id);
  $("#folder-name").textContent = f.name;
  $("#folder-info").textContent = "Đang đếm…";
  $("#title").value = existing && existing.title !== existing.source?.folderName ? existing.title : "";
  $("#title").placeholder = f.name;
  $("#production").checked = existing?.options?.production === true;
  $("#use-pass").checked = Boolean(existing?.hasPassword);
  $("#password").value = "";
  $("#result").hidden = !existing;
  if (existing && api) $("#result-url").value = api.shareUrl(existing.id);
  updateButtons();
  try {
    const direct = (await es.itemsIn(eagle, f.id)).length;
    const kids = (f.children || []).length;
    if (folder?.id === f.id) $("#folder-info").textContent = `${direct} item trực tiếp${kids ? ` · ${kids} folder con` : ""}`;
  } catch (err) {
    $("#folder-info").textContent = err.message;
  }
};

// ---------------------------------------------------------------- UI state

const updateButtons = () => {
  const busy = Boolean(job || toggling);
  const existing = folder ? shareForFolder(folder.id) : null;
  $("#btn-publish").disabled = busy || !folder || !api;
  $("#btn-publish").textContent = existing ? "Cập nhật share" : "Share folder này";
  $("#btn-publish-new").hidden = !existing;
  $("#btn-publish-new").disabled = busy || !api;
  $("#btn-unshare").hidden = !existing || busy;
  $("#btn-cancel").hidden = !job;
  $("#password").hidden = !$("#use-pass").checked;
  $("#password").placeholder = existing?.hasPassword ? "Để trống = giữ mật khẩu cũ" : "Mật khẩu";
  $("#d-previews").disabled = !bins;
  for (const id of ["#production", "#use-pass", "#password", "#title", "#btn-test"]) $(id).disabled = busy || (id === "#production" && !folder);
  for (const b of document.querySelectorAll(".share button")) b.disabled = busy || b.dataset.off === "1";
};

const setProgress = (p) => {
  const bar = $("#progress");
  bar.hidden = !p;
  if (!p) return;
  const frac = p.bytesTotal ? p.bytesDone / p.bytesTotal : p.total ? p.done / p.total : 0;
  bar.firstElementChild.style.width = `${Math.round(frac * 100)}%`;
  $("#pub-msg").textContent =
    p.phase === "scan"
      ? "Đang đọc folder…"
      : p.phase === "optimize"
        ? `Nén ảnh để xem trên web ${p.done}/${p.total}…`
      : p.phase === "preview"
        ? `Tạo video preview ${p.done}/${p.total}…`
        : p.phase === "manifest"
          ? "Đang ghi trang…"
          : `Upload ${p.done}/${p.total} file · ${fmtSize(p.bytesDone)} / ${fmtSize(p.bytesTotal)}`;
  $("#pub-msg").className = "muted";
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

const openUrl = (url) => (eagle.shell?.openExternal ? eagle.shell.openExternal(url) : window.open(url, "_blank"));

const tmpBase = () => path.join(eagle.os.tmpdir(), "eagle-view-share");

// ---------------------------------------------------------------- publish tay

const doPublish = async ({ folderId, share, opts, password, title }) => {
  job = new AbortController();
  updateButtons();
  $("#result").hidden = true;
  setProgress({ phase: "scan" });
  if (locked) $("#pub-msg").textContent = "Đợi live sync xong…";
  try {
    const res = await withLock(() =>
      es.shareFolder({
        eagle, pub, api, folderId, share, opts, bins, tmpBase: tmpBase(), password, title,
        onProgress: setProgress, signal: job.signal,
      }),
    );
    setProgress(null);
    sync?.markPublished(res.id, res.signature);
    const skipped = res.skipped.length ? ` · bỏ qua ${res.skipped.length} item thiếu file` : "";
    if (res.warnings.length) console.warn("[view-share] preview lỗi:", res.warnings);
    const warn = res.warnings.length ? ` · ${res.warnings.length} video không tạo được preview (xem DevTools)` : "";
    $("#pub-msg").textContent = `Xong: ${res.itemCount} item · upload ${res.uploaded} file (${fmtSize(res.bytes)}), dùng lại ${res.reused}${skipped}${warn}`;
    $("#pub-msg").className = "muted";
    $("#result").hidden = false;
    $("#result-url").value = res.url;
    await copy(res.url);
    await refreshShares();
    return res;
  } catch (err) {
    setProgress(null);
    const cleaned =
      err.cleanedUp == null ? (err.cleanedUp === null ? " · dọn kho lỗi, bấm “Dọn upload dở” bên dưới" : "") : ` · đã dọn ${err.cleanedUp} file dở trên server`;
    $("#pub-msg").textContent = (job?.signal.aborted ? "Đã huỷ." : err.message) + cleaned;
    $("#pub-msg").className = "err";
    console.error(err);
    await refreshShares();
    return null;
  } finally {
    job = null;
    updateButtons();
  }
};

const passwordOption = (existing) => {
  if (!$("#use-pass").checked) return existing?.hasPassword ? "" : undefined;
  const pw = $("#password").value;
  if (pw) return pw;
  if (existing?.hasPassword) return undefined;
  throw new Error("Nhập mật khẩu hoặc bỏ chọn “Bảo vệ bằng mật khẩu”");
};

const publishSelected = async (forceNew = false) => {
  if (!folder || !api) return;
  const existing = forceNew ? null : shareForFolder(folder.id);
  let password;
  try {
    password = passwordOption(existing);
  } catch (err) {
    $("#pub-msg").textContent = err.message;
    $("#pub-msg").className = "err";
    return;
  }
  const defaults = st.publishOptions(readDefaultsUi());
  await doPublish({
    folderId: folder.id,
    share: existing,
    // Share có sẵn giữ tuỳ chọn của nó; share mới theo mặc định.
    opts: { ...(existing ? es.optsOfShare(existing, defaults) : defaults), production: $("#production").checked },
    password,
    title: $("#title").value.trim() || undefined,
  });
};

// ---------------------------------------------------------------- danh sách share

const shareErrors = (id, state) => {
  const live = state?.status.get(id);
  const incoming = state?.noteErrors.get(id);
  return [
    live?.error ? `Live sync · ${live.error}` : "",
    incoming ? `Web → Eagle · ${incoming}` : "",
  ].filter(Boolean);
};

const liveText = (s, state) => {
  if (!s.options?.liveSync || !state) return "";
  if (!state.watched.includes(s.id)) return '<span class="muted">· live sync (library khác)</span>';
  const stt = state.status.get(s.id);
  if (!stt) return '<span class="live-on">· live sync</span>';
  if (stt.ok === false && !stt.syncing) return "";
  return `<span class="live-on">· live sync ${esc(stt.syncing || !stt.at ? stt.msg : `${fmtTime(stt.at)} ✓`)}</span>`;
};

const renderShares = () => {
  $("#storage").textContent = shares.length ? `· ${fmtSize(totalBytes)} trên server` : "";
  if (!api) return;
  if (!shares.length) {
    $("#shares").innerHTML = '<p class="muted">Chưa có share nào. Chọn folder rồi bấm “Share folder này”, hoặc dùng plugin “Share folder”.</p>';
    return;
  }
  const state = sync?.state();
  const orphans = shares.filter((s) => s.orphan);
  const rows = shares
    .map((s) => {
      if (s.orphan) {
        return `<div class="share orphan failed" data-id="${esc(s.id)}">
        <div class="meta"><b>Upload dở (chưa có trang)</b><span>${esc(`${s.objects} file · ${fmtSize(s.bytes)} · ${fmtDate(s.updatedAt)}`)}</span></div>
        <button data-act="delete" class="danger">Xoá file</button>
      </div>`;
      }
      const cur = folder && shareForFolder(folder.id)?.id === s.id;
      const here = Boolean(es.findShare([s], eagle, s.source?.folderId));
      const opts = [
        `${s.itemCount} item`,
        fmtSize(s.bytes || 0),
        s.options?.originals === false ? "chỉ preview" : null,
        s.hasPassword ? "🔒" : null,
        `cập nhật ${fmtDate(s.updatedAt)}`,
      ].filter(Boolean);
      const live = Boolean(s.options?.liveSync);
      const off = here ? "0" : "1";
      const errors = shareErrors(s.id, state);
      return `<div class="share ${cur ? "current" : ""} ${errors.length ? "failed" : ""}" data-id="${esc(s.id)}">
        <div class="meta"><b title="${esc(`${s.source?.library || ""} › ${s.source?.folderName || ""}`)}">${esc(s.title)}</b><span>${esc(opts.join(" · "))} ${liveText(s, state)}</span>
          ${errors.map(message => `<div class="share-error">⚠ ${esc(message)}</div>`).join("")}
          <button class="production" data-act="production" role="switch" title="Cho phép người xem sửa mô tả và đổi trạng thái trên web" aria-checked="${s.options?.production === true}"
            aria-label="Dùng cho sản xuất · ${esc(s.title)}">${toggling === s.id ? "Đang lưu…" : "Dùng cho sản xuất"}</button>
        </div>
        <button data-act="copy">Copy link</button>
        <button data-act="open">Mở</button>
        <button data-act="live" data-off="${off}" class="${live ? "on" : ""}" title="${here ? "Bật/tắt tự cập nhật khi folder đổi" : "Folder thuộc library khác — mở library đó để chỉnh"}">${live ? "Live ✓" : "Live"}</button>
        <button data-act="sync" data-off="${off}" title="Đồng bộ ngay từ folder trong Eagle (giữ link)">Đồng bộ</button>
        <button data-act="delete" class="danger" title="Xoá trang và mọi file trên server">Ngừng share</button>
      </div>`;
    })
    .join("");
  const cleanup = orphans.length
    ? `<button data-act="cleanup" class="cleanup danger">Dọn ${orphans.length} upload dở (${fmtSize(orphans.reduce((n, s) => n + s.bytes, 0))})</button>`
    : "";
  $("#shares").innerHTML = rows + cleanup;
  updateButtons();
};

const renderLiveState = (state) => {
  const n = state?.watched.length || 0;
  const failed = shares.filter(s => !s.orphan && shareErrors(s.id, state).length);
  const pill = $("#live-state");
  pill.textContent = `Live sync: ${n} folder` + (failed.length ? ` · ${failed.length} link lỗi` : "");
  pill.className = `pill ${failed.length ? "err" : n ? "live" : ""}`;
  pill.title = failed.map(s => `${s.title} — ${shareErrors(s.id, state).join(" · ")}`).join("\n");
  if (visible) renderShares();
};

const refreshShares = async () => {
  if (!api) return;
  try {
    ({ shares, totalBytes } = await api.list());
    sync?.setShares(shares);
    if (visible) renderShares();
  } catch (err) {
    if (visible) $("#shares").innerHTML = `<p class="err">${esc(err.message)}</p>`;
  }
  updateButtons();
};

/** Ngừng share: xoá manifest + mọi file trên server. Trả true nếu đã xoá. */
const unshare = async (s) => {
  const what = s.orphan
    ? `Xoá ${s.objects} file upload dở (${fmtSize(s.bytes)}) trên server?`
    : `Ngừng share “${s.title}”?\n\nLink sẽ ngừng hoạt động và ${s.objects} file (${fmtSize(s.bytes)}) trên server bị xoá vĩnh viễn. Folder trong Eagle không bị ảnh hưởng.`;
  if (!confirm(what)) return false;
  try {
    await withLock(() => api.remove(s.id));
  } catch (err) {
    alert(err.message);
  }
  await refreshShares();
  return true;
};

const onShareAction = async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn || job || toggling) return;
  if (btn.dataset.act === "cleanup") {
    const orphans = shares.filter((s) => s.orphan);
    if (!confirm(`Xoá ${orphans.length} upload dở (${fmtSize(orphans.reduce((n, s) => n + s.bytes, 0))}) trên server?\nChỉ làm khi không có máy nào đang publish.`)) return;
    btn.disabled = true;
    for (const s of orphans) await withLock(() => api.remove(s.id)).catch((err) => alert(err.message));
    await refreshShares();
    return;
  }
  const id = btn.closest(".share").dataset.id;
  const s = shares.find((x) => x.id === id);
  const url = api.shareUrl(id);
  const defaults = st.publishOptions(readDefaultsUi());
  switch (btn.dataset.act) {
    case "production": {
      const enabled = s.options?.production !== true;
      toggling = id;
      renderShares();
      try {
        const result = await withLock(() => api.setProduction(id, enabled));
        const current = shares.find(row => row.id === id);
        if (current) {
          current.options = { ...current.options, production: result.production };
          current.updatedAt = result.updatedAt;
          sync?.setShares(shares);
        }
        if (folder && shareForFolder(folder.id)?.id === id) $("#production").checked = enabled;
      } catch (err) {
        alert("Không lưu được chế độ sản xuất. " + err.message);
      } finally {
        toggling = null;
        renderShares();
        updateButtons();
      }
      break;
    }
    case "copy":
      btn.textContent = (await copy(url)) ? "Đã copy ✓" : "Lỗi copy";
      setTimeout(() => (btn.textContent = "Copy link"), 1500);
      break;
    case "open":
      openUrl(url);
      break;
    case "live":
      await doPublish({ folderId: s.source.folderId, share: s, opts: { ...es.optsOfShare(s, defaults), liveSync: !s.options?.liveSync } });
      break;
    case "sync":
      await doPublish({ folderId: s.source.folderId, share: s, opts: es.optsOfShare(s, defaults) });
      break;
    case "delete":
      btn.disabled = true;
      if (!(await unshare(s))) btn.disabled = false;
      break;
  }
};

// ---------------------------------------------------------------- wiring

const wireUi = () => {
  $("#base-url").value = cfg.baseUrl;
  $("#store-url").value = cfg.storeUrl;
  $("#token").value = cfg.tokenSource === "settings" ? cfg.token : "";
  showTokenSource();
  fillDefaultsUi(cfg.defaults);
  if (!cfg.token) $("#conn").open = true;

  $("#btn-test").addEventListener("click", () => connect({ save: true }));
  $("#btn-refresh").addEventListener("click", () => syncFolder(true));
  $("#btn-reload-list").addEventListener("click", refreshShares);
  $("#btn-publish").addEventListener("click", () => publishSelected(false));
  $("#btn-publish-new").addEventListener("click", () => publishSelected(true));
  $("#btn-cancel").addEventListener("click", () => job?.abort());
  $("#btn-unshare").addEventListener("click", async () => {
    const s = folder && shareForFolder(folder.id);
    if (!s || job || !(await unshare(s))) return;
    $("#result").hidden = true;
    $("#pub-msg").textContent = "Đã ngừng share và xoá file trên server.";
    $("#pub-msg").className = "muted";
    updateButtons();
  });
  $("#use-pass").addEventListener("change", updateButtons);
  for (const id of ["#d-subfolders", "#d-originals", "#d-max", "#d-previews", "#d-live"]) {
    $(id).addEventListener("change", () => st.saveSettings({ defaults: readDefaultsUi() }));
  }
  $("#btn-copy").addEventListener("click", () => copy($("#result-url").value));
  $("#btn-open").addEventListener("click", () => openUrl($("#result-url").value));
  $("#shares").addEventListener("click", onShareAction);
};

const show = async () => {
  visible = true;
  cfg = st.loadSettings(pluginPath); // plugin Share folder có thể vừa đổi mặc định
  fillDefaultsUi(cfg.defaults);
  renderShares();
  await refreshShares();
  await syncFolder(true);
  clearInterval(folderTimer);
  folderTimer = setInterval(() => syncFolder(false), POLL_FOLDER_MS);
};

const hide = () => {
  visible = false;
  clearInterval(folderTimer);
};

let ready = null;

eagle.onPluginCreate((plugin) => {
  pluginPath = plugin.path;
  pub = require(path.join(plugin.path, "js", "publish.js"));
  es = require(path.join(plugin.path, "js", "eagle-share.js"));
  st = require(path.join(plugin.path, "js", "settings.js"));
  const { createLiveSync } = require(path.join(plugin.path, "js", "live-sync.js"));
  const { locateFfmpeg } = require(path.join(plugin.path, "js", "ffmpeg-locate.js"));
  const start = async () => {
    cfg = st.loadSettings(pluginPath);
    const found = await locateFfmpeg(eagle);
    console.log("[ffmpeg]", found.source, found.tried);
    bins = found.ffmpeg ? { ffmpeg: found.ffmpeg, ffprobe: found.ffprobe } : null;
    if (!bins) {
      $("#d-previews-label").title = ["Không tìm thấy FFmpeg — cài FFmpeg Dependency Plugin của Eagle.", ...found.tried].join("\n");
      $("#d-previews-label").textContent += " ⚠ Chưa tìm thấy FFmpeg — cài FFmpeg Dependency Plugin của Eagle, không thì video có thể không phát được trên iPhone/iPad.";
      $("#d-previews-label").classList.add("err");
    }
    wireUi();
    applyTheme();
    sync = createLiveSync({
      eagle, pub, es, withLock, tmpBase: tmpBase(),
      getApi: () => api,
      getBins: () => bins,
      onState: renderLiveState,
    });
    if (cfg.token) await connect();
    sync.start();
    setInterval(refreshShares, REFRESH_LIST_MS);
  };
  ready =
    document.readyState === "loading"
      ? new Promise((resolve) => document.addEventListener("DOMContentLoaded", () => resolve(start())))
      : start();
});

eagle.onPluginShow(async () => {
  await ready;
  await show();
});

eagle.onPluginHide(() => hide());

eagle.onLibraryChanged?.(async () => {
  await ready;
  sync?.resetLibrary();
  folder = null;
  await refreshShares();
  sync?.tick();
});

eagle.onThemeChanged?.((theme) => applyTheme(theme));

eagle.onPluginBeforeExit(() => {
  job?.abort();
  sync?.stop();
});
