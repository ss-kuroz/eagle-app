/**
 * plugin.js — UI + nối Eagle API cho "Video Scene Picker".
 *
 * Luồng: plugin poll eagle.item.getSelected() khi đang mở → selection video đổi thì
 * tự detect cut (ffmpeg scene filter, core.js) và hiện một ảnh đại diện cho mỗi
 * scene → người dùng chọn ảnh (click, Shift+click chọn dải, double-click xem lớn)
 * → Import: xuất frame full-res vào thư mục tạm → eagle.item.addFromPath vào
 * library (folder "<tên video> – Scenes" hoặc cùng folder video) → xoá file tạm.
 *
 * Kết quả detect được cache theo item id trong phiên, nên chọn lại video cũ là hiện
 * ngay, giữ nguyên ảnh đã chọn/đã import.
 *
 * FFmpeg: js/ffmpeg-locate.js — extraModule.ffmpeg, rồi thư mục FFmpeg plugin của
 * Eagle (%APPDATA%\Eagle\Plugins\ffmpeg-*), rồi PATH/vị trí cài phổ biến.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const VIDEO_EXTS = new Set([
  "mp4", "mov", "m4v", "webm", "mkv", "avi", "wmv", "flv",
  "mpg", "mpeg", "ts", "mts", "m2ts", "3gp", "ogv", "gif",
]);
const POLL_MS = 800;
const THUMB_WIDTH = 360;
const THUMB_CONCURRENCY = 3;
const CACHE_LIMIT = 40;
const SETTINGS_KEY = "video-scene-picker.settings";

let core = null;
let bins = null; // { ffmpeg, ffprobe }
let videos = []; // video đang hiển thị
const cache = new Map(); // item.id -> video state
let selectionKey = null;
let detectJob = null; // AbortController của lần detect đang chạy
let importJob = null; // AbortController của lần import đang chạy
let lastClick = null; // { vi, si } cho Shift+click
let lightbox = null; // { vi, si }
let tmpBase = null;

const $ = (sel) => document.querySelector(sel);

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const settings = () => ({
  auto: $("#auto").checked,
  threshold: Number($("#threshold").value),
  minShot: Math.max(0, Number($("#min-shot").value) || 0),
  frameMode: $("#frame-mode").value,
  format: $("#format").value,
  newFolder: $("#new-folder").checked,
  zoom: Number($("#zoom").value),
});

const saveSettings = () => {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings()));
  } catch {
    /* localStorage không bắt buộc */
  }
};

const restoreSettings = () => {
  let s;
  try {
    s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
  } catch {
    s = null;
  }
  if (!s) return;
  if (typeof s.auto === "boolean") $("#auto").checked = s.auto;
  if (s.threshold) $("#threshold").value = s.threshold;
  if (s.minShot != null) $("#min-shot").value = s.minShot;
  if (s.frameMode) $("#frame-mode").value = s.frameMode;
  if (s.format) $("#format").value = s.format;
  if (typeof s.newFolder === "boolean") $("#new-folder").checked = s.newFolder;
  if (s.zoom) $("#zoom").value = s.zoom;
};

const setStatus = (text, isError = false) => {
  const el = $("#status");
  el.textContent = text;
  el.title = text;
  el.classList.toggle("error", isError);
};

const setProgress = (v) => ($("#progress").value = v);

const selectedCount = () =>
  videos.reduce((n, v) => n + (v.scenes || []).filter((s) => s.on && s.state !== "done").length, 0);

const updateControls = () => {
  const importing = !!importJob;
  const n = selectedCount();
  $("#btn-import").disabled = importing || !bins || n === 0;
  $("#btn-import").textContent = n ? `Import ${n} ảnh vào Eagle` : "Import ảnh đã chọn";
  $("#btn-detect").disabled = importing || !bins || !videos.length;
  $("#btn-refresh").disabled = importing;
  $("#btn-cancel").disabled = !importing && !detectJob;
  for (const el of document.querySelectorAll(".settings input, .settings select, .video-head .tools button")) {
    if (el.id !== "zoom") el.disabled = importing;
  }
};

const applyTheme = (theme) => {
  const t = String(theme || eagle.app?.theme || "").toUpperCase();
  document.body.classList.toggle("light", t === "LIGHT" || t === "LIGHTGRAY");
};

const applyZoom = () => $("#videos").style.setProperty("--cell", `${$("#zoom").value}px`);

// ---------- FFmpeg ----------

let locateFfmpeg = null; // từ js/ffmpeg-locate.js, nạp trong onPluginCreate

const initFfmpeg = async () => {
  const found = await locateFfmpeg(eagle);
  console.log("[ffmpeg]", found.source, found.tried);
  bins = found.ffmpeg ? { ffmpeg: found.ffmpeg, ffprobe: found.ffprobe } : null;
  $("#ffmpeg-missing").hidden = !!bins;
  $("#ffmpeg-missing").title = found.tried.join("\n");
  if (!bins) setStatus("Không tìm thấy FFmpeg (rê chuột vào thông báo để xem đã thử những đâu)", true);
  updateControls();
};

// ---------- Temp files ----------

const tmpDir = (name) => {
  if (!tmpBase) tmpBase = path.join(eagle.os.tmpdir(), "eagle-scene-picker", String(Date.now()));
  const dir = path.join(tmpBase, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const removeQuiet = (p) => {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* file tạm, bỏ qua */
  }
};

const readAsDataUrl = (file) => {
  const data = fs.readFileSync(file).toString("base64");
  removeQuiet(file);
  return `data:image/jpeg;base64,${data}`;
};

// ---------- Render ----------

let renderQueued = false;
const scheduleRender = () => {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
};

const sceneLabel = (s) => `${core.formatTime(s.start)} → ${core.formatTime(s.end)}`;

const render = () => {
  const root = $("#videos");
  if (!videos.length) {
    root.innerHTML = `<p class="empty">Chọn một hoặc nhiều video trong Eagle — scene sẽ tự hiện ở đây.</p>`;
    updateControls();
    return;
  }
  root.innerHTML = videos
    .map((v, vi) => {
      const scenes = v.scenes || [];
      const meta = v.info
        ? `${v.info.width}×${v.info.height} · ${core.formatTime(v.info.duration)} · ${v.info.fps.toFixed(2)} fps`
        : String(v.item.ext).toUpperCase();
      const count = v.scenes ? ` · ${scenes.length} scene (${scenes.filter((s) => s.on).length} chọn)` : "";
      const err = v.error ? ` · lỗi: ${v.error}` : "";
      const ar = v.info ? `--ar:${v.info.width} / ${v.info.height}` : "";
      const cells = scenes
        .map((s, si) => {
          const state = s.state
            ? `<span class="state ${s.state}">${{ done: "✓ đã import", fail: "lỗi", busy: "…" }[s.state]}</span>`
            : "";
          const img = s.thumb ? `<img src="${s.thumb}" loading="lazy">` : `<img>`;
          const tip = s.error || "Click: chọn/bỏ · Shift+click: chọn dải · Double-click: xem lớn";
          return `<div class="seg ${s.on ? "on" : ""}" data-v="${vi}" data-s="${si}" title="${escapeHtml(tip)}">
            ${img}<span class="badge">#${si + 1}</span>${state}
            <div class="info"><span>${core.formatTime(s.time)}</span><span>${(s.end - s.start).toFixed(1)}s</span></div>
          </div>`;
        })
        .join("");
      const tools = scenes.length
        ? `<span class="tools">
            <button data-act="all" data-v="${vi}">Chọn tất cả</button>
            <button data-act="none" data-v="${vi}">Bỏ chọn</button>
          </span>`
        : "";
      return `<div class="video ${v.loading ? "loading" : ""}">
        <div class="video-head">
          <img src="${escapeHtml(v.item.thumbnailURL || "")}">
          <span class="name" title="${escapeHtml(v.item.filePath)}">${escapeHtml(v.item.name)}.${escapeHtml(v.item.ext)}</span>
          <span class="meta">${escapeHtml(meta + count + err)}</span>
          ${tools}
        </div>
        <div class="segments" style="${ar}">${cells}</div>
      </div>`;
    })
    .join("");
  updateControls();
  if (lightbox) renderLightbox();
};

// ---------- Detect ----------

/** Đảm bảo video có info, cuts, scenes và thumbnail khớp thiết lập hiện tại. */
const ensureVideo = async (v, opts, signal, onProgress) => {
  if (!v.info) v.info = await core.probe(bins.ffprobe, v.item.filePath);

  const cutKey = opts.threshold.toFixed(2);
  if (v.cutKey !== cutKey) {
    v.cuts = await core.detectCuts(bins.ffmpeg, v.item.filePath, {
      threshold: opts.threshold,
      duration: v.info.duration,
      signal,
      onProgress: (p) => onProgress?.(0.7 * p),
    });
    v.cutKey = cutKey;
  }

  const sceneKey = `${cutKey}|${opts.minShot}|${opts.frameMode}`;
  if (v.sceneKey !== sceneKey) {
    // Giữ trạng thái chọn/đã import khi scene vẫn trùng mốc bắt đầu.
    const old = new Map((v.scenes || []).map((s) => [s.start.toFixed(2), s]));
    v.scenes = core.buildScenes(v.cuts, v.info.duration, { minShot: opts.minShot }).map((s) => {
      const time = core.pickTime(s, opts.frameMode, v.info.fps);
      const prev = old.get(s.start.toFixed(2));
      const sameFrame = prev && Math.abs(prev.time - time) < 1e-3;
      return {
        ...s,
        time,
        on: prev?.on ?? false,
        state: prev?.state === "done" && sameFrame ? "done" : null,
        thumb: sameFrame ? prev.thumb : null,
        big: sameFrame ? prev.big : null,
      };
    });
    v.sceneKey = sceneKey;
    scheduleRender();
  }

  const missing = v.scenes.filter((s) => !s.thumb);
  if (!missing.length) return;
  const dir = tmpDir("thumbs");
  let done = 0;
  await core.mapLimit(missing, THUMB_CONCURRENCY, async (s) => {
    if (signal.aborted) throw new core.CancelledError();
    const out = path.join(dir, `${v.item.id}-${s.time.toFixed(3)}.jpg`);
    try {
      await core.extractFrame(bins.ffmpeg, v.item.filePath, s.time, out, { width: THUMB_WIDTH, quality: 4, signal });
      s.thumb = readAsDataUrl(out);
    } catch (err) {
      if (err instanceof core.CancelledError) throw err;
      console.warn("thumbnail lỗi", err);
      s.error = `Không tạo được preview: ${err.message}`;
    }
    onProgress?.(0.7 + (0.3 * ++done) / missing.length);
    scheduleRender();
  });
};

const detectAll = async () => {
  detectJob?.abort();
  if (!bins || !videos.length || importJob) return;
  const job = new AbortController();
  detectJob = job;
  const opts = settings();
  const list = [...videos];
  updateControls();
  try {
    for (const [vi, v] of list.entries()) {
      const label = list.length > 1 ? `[${vi + 1}/${list.length}] ${v.item.name}` : v.item.name;
      setStatus(`${label}: đang detect scene…`);
      v.loading = true;
      v.error = null;
      scheduleRender();
      try {
        await ensureVideo(v, opts, job.signal, (p) => setProgress((vi + p) / list.length));
      } catch (err) {
        if (err instanceof core.CancelledError) throw err;
        console.error(err);
        v.error = err.message.split("\n")[0];
      } finally {
        v.loading = false;
        scheduleRender();
      }
    }
    const total = list.reduce((n, v) => n + (v.scenes?.length || 0), 0);
    const failed = list.filter((v) => v.error).length;
    setProgress(1);
    setStatus(
      `${total} scene${failed ? ` · ${failed} video lỗi` : ""} — click để chọn ảnh, rồi bấm Import.`,
      failed > 0,
    );
  } catch (err) {
    if (!(err instanceof core.CancelledError)) {
      console.error(err);
      setStatus(`Lỗi detect: ${err.message}`, true);
    }
  } finally {
    if (detectJob === job) {
      detectJob = null;
      updateControls();
    }
  }
};

// ---------- Selection ----------

const remember = (item) => {
  let v = cache.get(item.id);
  if (!v || v.item.modificationTime !== item.modificationTime || v.item.filePath !== item.filePath) {
    v = { item, info: null, cuts: null, cutKey: null, sceneKey: null, scenes: null, folderId: null };
    cache.set(item.id, v);
  } else {
    v.item = item; // tag/folder có thể đã đổi
    cache.delete(item.id);
    cache.set(item.id, v);
  }
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return v;
};

/**
 * Đọc selection hiện tại của Eagle. force = bấm tay (luôn detect lại theo
 * selection); không force = poll (chỉ phản ứng khi tập video đổi).
 */
const syncSelection = async ({ force = false } = {}) => {
  if (importJob) return;
  const items = await eagle.item.getSelected();
  const picked = items.filter((it) => VIDEO_EXTS.has(String(it.ext).toLowerCase()));
  const key = picked.map((it) => it.id).join(",");
  if (!force && key === selectionKey) return;
  selectionKey = key;

  if (!picked.length) {
    if (force || !videos.length) {
      videos = [];
      render();
      setStatus(items.length ? "Selection không có video nào" : "Chưa chọn item nào trong Eagle");
    }
    // Đang xem kết quả mà chuyển sang chọn ảnh/file khác: giữ nguyên màn hình.
    return;
  }
  videos = picked.map(remember);
  lastClick = null;
  closeLightbox();
  setProgress(0);
  render();
  const skipped = items.length - picked.length;
  if (skipped) setStatus(`Bỏ qua ${skipped} file không phải video`);
  await detectAll();
};

let polling = false;
const poll = async () => {
  if (polling || document.hidden || !$("#auto").checked || !bins) return;
  polling = true;
  try {
    await syncSelection();
  } catch (err) {
    console.warn("poll selection lỗi", err);
  } finally {
    polling = false;
  }
};

// ---------- Import ----------

/** Folder tree (hoặc list phẳng có children) -> [{ id, name, parent }], mỗi id một lần. */
const flattenFolders = (folders) => {
  const byId = new Map();
  const walk = (list, parent) => {
    for (const f of list || []) {
      const prev = byId.get(f.id);
      byId.set(f.id, { id: f.id, name: f.name, parent: f.parent ?? parent ?? prev?.parent ?? null });
      walk(f.children, f.id);
    }
  };
  walk(folders, null);
  return [...byId.values()];
};

/** Folder "<tên> – Scenes" dưới folder gốc của video; dùng lại nếu đã có. */
const sceneFolderFor = async (v) => {
  if (v.folderId) return [v.folderId];
  const parent = v.item.folders?.[0] || null;
  const name = `${v.item.name} – Scenes`;
  try {
    const all = flattenFolders(await eagle.folder.getAll());
    const hit = all.find((f) => f.name === name && (f.parent || null) === parent);
    if (hit) return [(v.folderId = hit.id)];
  } catch (err) {
    console.warn("không đọc được danh sách folder, tạo mới", err);
  }
  const folder = await eagle.folder.create({ name, ...(parent ? { parent } : {}) });
  v.folderId = folder.id;
  return [folder.id];
};

const safeName = (s) => s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim() || "video";

const importSelected = async () => {
  const opts = settings();
  const jobs = videos.flatMap((v) => (v.scenes || []).filter((s) => s.on && s.state !== "done").map((s) => ({ v, s })));
  if (!jobs.length) return setStatus("Chưa chọn ảnh nào");
  detectJob?.abort();
  const job = new AbortController();
  importJob = job;
  updateControls();
  const dir = tmpDir("import");
  let done = 0;
  let failed = 0;
  try {
    for (const [ji, { v, s }] of jobs.entries()) {
      if (job.signal.aborted) throw new core.CancelledError();
      const sceneNo = String(s.index + 1).padStart(2, "0");
      const name = `${v.item.name} - scene ${sceneNo}`;
      setStatus(`[${ji + 1}/${jobs.length}] ${name}`);
      setProgress(ji / jobs.length);
      s.state = "busy";
      s.error = null;
      scheduleRender();
      const out = path.join(dir, `${safeName(name)}.${opts.format}`);
      try {
        const folders = opts.newFolder ? await sceneFolderFor(v) : [...(v.item.folders || [])];
        await core.extractFrame(bins.ffmpeg, v.item.filePath, s.time, out, { width: 0, quality: 2, signal: job.signal });
        await eagle.item.addFromPath(out, {
          name,
          tags: [...(v.item.tags || []), "video-scene"],
          folders,
          website: v.item.url || "",
          annotation: `Scene #${s.index + 1} từ "${v.item.name}.${v.item.ext}" · frame ${core.formatTime(s.time)} · scene ${sceneLabel(s)}`,
        });
        s.state = "done";
        s.on = false;
        done++;
      } catch (err) {
        if (err instanceof core.CancelledError) {
          s.state = null;
          throw err;
        }
        console.error(err);
        s.state = "fail";
        s.error = err.message;
        failed++;
      } finally {
        removeQuiet(out);
        scheduleRender();
      }
    }
    setProgress(1);
    setStatus(`Đã import ${done} ảnh${failed ? `, ${failed} lỗi (rê chuột vào ô đỏ để xem)` : ""}`, failed > 0);
  } catch (err) {
    if (err instanceof core.CancelledError) setStatus(`Đã huỷ (đã import ${done} ảnh)`);
    else {
      console.error(err);
      setStatus(`Lỗi: ${err.message}`, true);
    }
  } finally {
    importJob = null;
    updateControls();
    scheduleRender();
  }
};

// ---------- Lightbox ----------

const currentLb = () => (lightbox ? videos[lightbox.vi]?.scenes?.[lightbox.si] : null);

const renderLightbox = () => {
  const s = currentLb();
  if (!s) return closeLightbox();
  const v = videos[lightbox.vi];
  $("#lightbox").hidden = false;
  const src = s.big || s.thumb || "";
  if ($("#lb-img").getAttribute("src") !== src) $("#lb-img").setAttribute("src", src);
  $("#lb-info").textContent =
    `${v.item.name} · scene #${s.index + 1}/${v.scenes.length} · frame ${core.formatTime(s.time)} · ${sceneLabel(s)}`;
  $("#lb-toggle").textContent = s.state === "done" ? "✓ Đã import" : s.on ? "✓ Đã chọn" : "Chọn ảnh này";
  $("#lb-toggle").classList.toggle("primary", !!s.on);
};

const loadBig = async (v, s) => {
  if (s.big || s.loadingBig || !bins) return;
  s.loadingBig = true;
  const out = path.join(tmpDir("big"), `${v.item.id}-${s.time.toFixed(3)}.jpg`);
  try {
    await core.extractFrame(bins.ffmpeg, v.item.filePath, s.time, out, { width: 1600, quality: 3 });
    s.big = readAsDataUrl(out);
    if (currentLb() === s) renderLightbox();
  } catch (err) {
    console.warn("preview lớn lỗi", err);
  } finally {
    s.loadingBig = false;
  }
};

const openLightbox = (vi, si) => {
  lightbox = { vi, si };
  renderLightbox();
  const v = videos[vi];
  loadBig(v, v.scenes[si]);
};

const closeLightbox = () => {
  lightbox = null;
  $("#lightbox").hidden = true;
};

const stepLightbox = (d) => {
  const n = videos[lightbox.vi].scenes.length;
  openLightbox(lightbox.vi, Math.min(n - 1, Math.max(0, lightbox.si + d)));
};

const toggleScene = (s) => {
  if (importJob || s.state === "done" || s.state === "busy") return;
  s.on = !s.on;
  scheduleRender();
};

// ---------- Wiring ----------

const wireUi = () => {
  restoreSettings();
  $("#out-threshold").textContent = Number($("#threshold").value).toFixed(2);
  applyZoom();

  $("#threshold").addEventListener("input", (e) => {
    $("#out-threshold").textContent = Number(e.target.value).toFixed(2);
  });
  for (const id of ["#threshold", "#min-shot", "#frame-mode"]) {
    $(id).addEventListener("change", () => {
      saveSettings();
      detectAll();
    });
  }
  for (const id of ["#format", "#new-folder", "#auto"]) $(id).addEventListener("change", saveSettings);
  $("#auto").addEventListener("change", () => $("#auto").checked && poll());
  $("#zoom").addEventListener("input", applyZoom);
  $("#zoom").addEventListener("change", saveSettings);
  // Ctrl + lăn chuột / Ctrl + = − 0 cũng zoom lưới (chặn Electron zoom cả trang).
  const zoomBy = (delta, reset = false) => {
    const z = $("#zoom");
    const next = reset ? Number(z.defaultValue) : Number(z.value) + delta;
    z.value = Math.min(Number(z.max), Math.max(Number(z.min), next));
    applyZoom();
    clearTimeout(zoomBy.timer);
    zoomBy.timer = setTimeout(saveSettings, 250);
  };
  window.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 20 : -20);
    },
    { passive: false },
  );
  document.addEventListener("keydown", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    if (e.key === "=" || e.key === "+") zoomBy(40);
    else if (e.key === "-" || e.key === "_") zoomBy(-40);
    else if (e.key === "0") zoomBy(0, true);
    else return;
    e.preventDefault();
  });

  $("#btn-refresh").addEventListener("click", () => syncSelection({ force: true }));
  $("#btn-detect").addEventListener("click", detectAll);
  $("#btn-import").addEventListener("click", importSelected);
  $("#btn-cancel").addEventListener("click", () => {
    importJob?.abort();
    detectJob?.abort();
    setStatus("Đã huỷ");
  });
  $("#btn-install-ffmpeg").addEventListener("click", async () => {
    await eagle.extraModule?.ffmpeg?.install?.();
    await initFfmpeg();
    if (bins) await syncSelection({ force: true });
  });

  $("#videos").addEventListener("click", (e) => {
    const tool = e.target.closest("button[data-act]");
    if (tool) {
      if (importJob) return;
      const v = videos[Number(tool.dataset.v)];
      for (const s of v.scenes || []) if (s.state !== "done") s.on = tool.dataset.act === "all";
      scheduleRender();
      return;
    }
    const cell = e.target.closest(".seg");
    if (!cell || importJob) return;
    const vi = Number(cell.dataset.v);
    const si = Number(cell.dataset.s);
    const scenes = videos[vi].scenes;
    if (e.shiftKey && lastClick?.vi === vi) {
      const target = !scenes[si].on;
      const [a, b] = [Math.min(lastClick.si, si), Math.max(lastClick.si, si)];
      for (let i = a; i <= b; i++) if (scenes[i].state !== "done") scenes[i].on = target;
      scheduleRender();
    } else {
      toggleScene(scenes[si]);
    }
    lastClick = { vi, si };
  });

  $("#videos").addEventListener("dblclick", (e) => {
    const cell = e.target.closest(".seg");
    if (!cell) return;
    // Hai click của double-click đã toggle hai lần (về như cũ) — chỉ cần mở preview.
    openLightbox(Number(cell.dataset.v), Number(cell.dataset.s));
  });

  $("#lb-toggle").addEventListener("click", (e) => {
    e.currentTarget.blur(); // để Space không kích hoạt nút lần nữa
    const s = currentLb();
    if (s) toggleScene(s);
  });
  $("#lightbox").addEventListener("click", (e) => {
    if (e.target.id === "lightbox" || e.target.id === "lb-img") closeLightbox();
  });
  document.addEventListener("keydown", (e) => {
    if (!lightbox) return;
    if (e.key === "Escape") closeLightbox();
    else if (e.key === "ArrowRight") stepLightbox(1);
    else if (e.key === "ArrowLeft") stepLightbox(-1);
    else if (e.key === " " || e.key === "Enter") {
      const s = currentLb();
      if (s) toggleScene(s);
    } else return;
    e.preventDefault();
  });
};

let ready = null;

eagle.onPluginCreate((plugin) => {
  core = require(path.join(plugin.path, "js", "core.js"));
  ({ locateFfmpeg } = require(path.join(plugin.path, "js", "ffmpeg-locate.js")));
  const start = async () => {
    wireUi();
    applyTheme();
    await initFfmpeg();
    await syncSelection({ force: true });
    setInterval(poll, POLL_MS);
  };
  ready =
    document.readyState === "loading"
      ? new Promise((resolve) => document.addEventListener("DOMContentLoaded", () => resolve(start())))
      : start();
});

eagle.onPluginRun(async () => {
  await ready;
  if (!bins) await initFfmpeg();
  await syncSelection();
});

eagle.onPluginShow(async () => {
  await ready;
  await poll();
});

eagle.onThemeChanged?.((theme) => applyTheme(theme));

eagle.onPluginBeforeExit(() => {
  importJob?.abort();
  detectJob?.abort();
  if (tmpBase) removeQuiet(tmpBase);
});
