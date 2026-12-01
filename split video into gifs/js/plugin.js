/**
 * plugin.js — UI + nối Eagle API cho "Split video into GIFs".
 *
 * Luồng: lấy video đang chọn (eagle.item.getSelected, poll khi plugin đang mở) →
 * phân tích từng frame (core.analyzeScenes) → chọn cut theo độ nhạy
 * (core.pickCuts, chạy lại tức thì khi kéo slider) → preview GIF nhỏ tạo nền,
 * play khi hover → xuất GIF từng shot vào thư mục tạm → eagle.item.addFromPath
 * vào library (folder "<tên> – GIFs" hoặc cùng folder video) → xoá file tạm.
 *
 * Trạng thái detect được cache theo item id trong phiên; thiết lập lưu localStorage.
 * FFmpeg: js/ffmpeg-locate.js (extraModule → thư mục FFmpeg plugin của Eagle → PATH).
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL, fileURLToPath } = require("node:url");

const VIDEO_EXTS = new Set([
  "mp4", "mov", "m4v", "webm", "mkv", "avi", "wmv", "flv",
  "mpg", "mpeg", "ts", "mts", "m2ts", "3gp", "ogv", "gif",
]);
const SETTINGS_KEY = "split-video-into-gifs.settings";
const POLL_MS = 1000;
const PREVIEW = { fps: 10, maxSeconds: 6, concurrency: 2 };
const THUMB_WIDTH = 640; // đủ nét khi zoom lớn
const ZOOM = { min: 110, max: 560, step: 20, default: 180 };

/**
 * Độ rộng preview GIF theo bề rộng ô thực tế (grid kéo giãn ô cho đầy hàng nên ô
 * có thể rộng hơn giá trị slider). Chia bậc để không tạo lại liên tục.
 */
const previewWidthFor = (cell) => (cell <= 250 ? 240 : cell <= 380 ? 360 : cell <= 520 ? 480 : 640);
const DEFAULTS = {
  sensitivity: 60,
  minShot: 0.5,
  maxShot: 0,
  fps: 12,
  width: 480,
  dither: "bayer",
  newFolder: true,
  autoDetect: true,
  hoverPlay: true,
  zoom: ZOOM.default,
};

let core = null;
let locateFfmpeg = null;
let bins = null; // { ffmpeg, ffprobe }
let videos = []; // đang hiển thị
const cache = new Map(); // item.id -> video state
let selectionKey = "";
let busy = false; // detect / convert đang chạy
let abort = null;
let hovered = null; // segment đang hover
let previewRunning = 0;
let sessionDir = null;

const $ = (sel) => document.querySelector(sel);

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const segKey = (s) => `${s.start.toFixed(3)}-${s.end.toFixed(3)}`;

// ---------- Settings ----------

const loadSettings = () => {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
  } catch {
    saved = {};
  }
  const s = { ...DEFAULTS, ...saved };
  $("#sensitivity").value = s.sensitivity;
  $("#out-sensitivity").textContent = s.sensitivity;
  $("#min-shot").value = s.minShot;
  $("#max-shot").value = s.maxShot;
  $("#fps").value = s.fps;
  $("#width").value = s.width;
  $("#dither").value = s.dither;
  $("#new-folder").checked = s.newFolder;
  $("#auto-detect").checked = s.autoDetect;
  $("#hover-play").checked = s.hoverPlay;
  $("#zoom").value = s.zoom;
  applyZoom();
};

const cellSize = () => Number($("#zoom").value) || ZOOM.default;

/** Bề rộng ô preview đang hiển thị (px); chưa có ô thì dùng giá trị slider. */
const renderedCellWidth = () => {
  const w = document.querySelector(".seg")?.getBoundingClientRect().width;
  return w > 0 ? w : cellSize();
};

const applyZoom = () => $("#videos").style.setProperty("--cell", `${cellSize()}px`);

let zoomSaveTimer = null;
const setZoom = (value) => {
  const z = Math.min(ZOOM.max, Math.max(ZOOM.min, Math.round(value / 10) * 10));
  $("#zoom").value = z;
  applyZoom();
  clearTimeout(zoomSaveTimer);
  zoomSaveTimer = setTimeout(() => {
    saveSettings();
    pumpPreviews(); // ô to hơn → tạo lại preview nét hơn
    if (hovered) setHovered(hovered, { force: true });
  }, 250);
};

const settings = () => ({
  sensitivity: Math.min(100, Math.max(0, Number($("#sensitivity").value) || 0)),
  minShot: Math.max(0, Number($("#min-shot").value) || 0),
  maxShot: Math.max(0, Number($("#max-shot").value) || 0),
  fps: Math.min(50, Math.max(1, Number($("#fps").value) || 12)),
  width: Math.max(0, Number($("#width").value) || 0),
  dither: $("#dither").value,
  newFolder: $("#new-folder").checked,
  autoDetect: $("#auto-detect").checked,
  hoverPlay: $("#hover-play").checked,
  zoom: cellSize(),
});

const saveSettings = () => {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings()));
  } catch {
    /* localStorage đầy/không có — bỏ qua */
  }
};

// ---------- UI helpers ----------

const setStatus = (text, isError = false) => {
  const el = $("#status");
  el.textContent = text;
  el.title = text;
  el.classList.toggle("error", isError);
};

const setProgress = (v) => ($("#progress").value = v);

const updateControls = () => {
  $("#btn-detect").disabled = busy || !bins || !videos.length;
  $("#btn-refresh").disabled = busy;
  $("#btn-cancel").disabled = !busy;
  const anySelected = videos.some((v) => v.segments.some((s) => s.on && s.state !== "done"));
  $("#btn-convert").disabled = busy || !bins || !anySelected;
  for (const el of document.querySelectorAll(".seg-tools button")) el.disabled = busy;
};

const setBusy = (b) => {
  busy = b;
  updateControls();
  if (!b) pumpPreviews();
};

const applyTheme = (theme) => {
  const t = String(theme || eagle.app?.theme || "").toUpperCase();
  document.body.classList.toggle("light", t === "LIGHT" || t === "LIGHTGRAY");
};

// ---------- Temp files ----------

const removeQuiet = (p) => {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* file tạm, bỏ qua */
  }
};

/** Thư mục tạm của phiên (preview GIF + file xuất); dọn phiên cũ khi mở plugin. */
const tmpDir = (name) => {
  if (!sessionDir) {
    const base = path.join(eagle.os.tmpdir(), "eagle-split-gifs");
    try {
      for (const old of fs.readdirSync(base)) removeQuiet(path.join(base, old));
    } catch {
      /* chưa có thư mục */
    }
    sessionDir = path.join(base, String(Date.now()));
  }
  const dir = path.join(sessionDir, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

// ---------- FFmpeg ----------

const initFfmpeg = async () => {
  const found = await locateFfmpeg(eagle);
  console.log("[ffmpeg]", found.source, found.tried);
  bins = found.ffmpeg ? { ffmpeg: found.ffmpeg, ffprobe: found.ffprobe } : null;
  $("#ffmpeg-missing").hidden = !!bins;
  $("#ffmpeg-missing").title = found.tried.join("\n");
  if (!bins) setStatus("Không tìm thấy FFmpeg (rê chuột vào thông báo để xem đã thử những đâu)", true);
  updateControls();
};

// ---------- Render ----------

const segmentLabel = (s) => `${core.formatTime(s.start)} → ${core.formatTime(s.end)}`;

const cellImgSrc = (s) => (hovered === s && s.preview ? s.preview : s.thumb || "");

const STATE_LABEL = { done: "✓ đã import", fail: "lỗi", busy: "đang xuất…" };

const render = () => {
  const root = $("#videos");
  if (!videos.length) {
    root.innerHTML = `<p class="empty">Chọn một hoặc nhiều video trong Eagle — plugin tự nhận.</p>`;
    updateControls();
    return;
  }
  root.innerHTML = videos
    .map((v, vi) => {
      const meta = v.info
        ? `${v.info.width}×${v.info.height} · ${core.formatTime(v.info.duration)} · ${v.info.fps.toFixed(2)} fps`
        : v.item.ext.toUpperCase();
      const count = v.analysis
        ? ` · ${v.segments.length} shot (${v.segments.filter((s) => s.on && s.state !== "done").length} chọn)`
        : v.detecting
          ? " · đang detect…"
          : "";
      const segs = v.segments
        .map((s, si) => {
          const state = s.state ? `<span class="state ${s.state}">${STATE_LABEL[s.state]}</span>` : "";
          const play = s.preview ? `<span class="play" title="Hover để xem">▶</span>` : "";
          return `<div class="seg ${s.on && s.state !== "done" ? "on" : ""}" data-v="${vi}" data-s="${si}" title="${escapeHtml(s.error || "Bấm để chọn/bỏ · hover để xem GIF")}">
            <img src="${escapeHtml(cellImgSrc(s))}"><span class="badge">#${si + 1}</span>${state}${play}
            <span class="loading" hidden>đang tạo preview…</span>
            <div class="info"><span>${segmentLabel(s)}</span><span>${(s.end - s.start).toFixed(1)}s</span></div>
          </div>`;
        })
        .join("");
      const tools = v.segments.length
        ? `<div class="seg-tools">
            <button data-act="all" data-v="${vi}">Chọn tất cả</button>
            <button data-act="none" data-v="${vi}">Bỏ chọn</button>
          </div>`
        : "";
      return `<div class="video">
        <div class="video-head">
          <img src="${escapeHtml(v.item.thumbnailURL || "")}">
          <span class="name" title="${escapeHtml(v.item.filePath)}">${escapeHtml(v.item.name)}.${escapeHtml(v.item.ext)}</span>
          <span class="meta">${escapeHtml(meta + count)}</span>
        </div>
        <div class="segments">${segs}</div>
        ${tools}
      </div>`;
    })
    .join("");
  updateControls();
};

/** Cập nhật đúng một ô (không render lại cả lưới → GIF đang chạy không bị reset). */
const refreshCell = (s) => {
  for (const [vi, v] of videos.entries()) {
    const si = v.segments.indexOf(s);
    if (si < 0) continue;
    const cell = document.querySelector(`.seg[data-v="${vi}"][data-s="${si}"]`);
    if (!cell) return;
    const img = cell.querySelector("img");
    const src = cellImgSrc(s);
    if (img.getAttribute("src") !== src) img.setAttribute("src", src);
    cell.querySelector(".loading").hidden = !(hovered === s && !s.preview && s.previewState !== "fail");
    if (s.preview && !cell.querySelector(".play")) {
      cell.insertAdjacentHTML("beforeend", `<span class="play" title="Hover để xem">▶</span>`);
    }
    return;
  }
};

// ---------- Selection ----------

const syncSelection = async ({ force = false } = {}) => {
  if (busy && !force) return;
  let items = [];
  try {
    items = await eagle.item.getSelected();
  } catch (err) {
    console.warn("getSelected lỗi", err);
    return;
  }
  const picked = items.filter((it) => VIDEO_EXTS.has(String(it.ext).toLowerCase()));
  // chọn sang thứ khác (ảnh, không chọn gì) thì giữ nguyên kết quả đang xem
  if (!picked.length && videos.length && !force) return;
  const key = picked.map((it) => it.id).join("|");
  if (key === selectionKey && !force) return;
  selectionKey = key;

  videos = picked.map((item) => {
    let v = cache.get(item.id);
    if (!v || v.item.filePath !== item.filePath || v.item.modifiedAt !== item.modifiedAt) {
      v = { item, info: null, analysis: null, segments: [], detecting: false };
      cache.set(item.id, v);
    } else {
      v.item = item;
    }
    return v;
  });
  hovered = null;
  render();
  const skipped = items.length - picked.length;
  if (!items.length) setStatus("Chưa chọn item nào trong Eagle");
  else setStatus(`${picked.length} video${skipped ? ` (bỏ qua ${skipped} file không phải video)` : ""}`);
  setProgress(0);

  if (bins && settings().autoDetect && videos.some((v) => !v.analysis)) await detectAll();
  else pumpPreviews();
};

// ---------- Detect ----------

/** Dựng segment từ analysis + độ nhạy hiện tại; giữ thumb/preview/trạng thái của shot không đổi. */
const resegmentVideo = (v, opts) => {
  // nhớ mọi shot từng có (theo mốc thời gian) để kéo slider qua lại không mất preview
  v.segCache ??= new Map();
  const cuts = core.pickCuts(v.analysis, { sensitivity: opts.sensitivity / 100 });
  v.segments = core.buildSegments(cuts, v.info.duration, opts).map((s) => {
    const key = segKey(s);
    let seg = v.segCache.get(key);
    if (seg) return Object.assign(seg, { index: s.index });
    seg = { ...s, on: true, thumb: null, preview: null, previewState: null, state: null, error: null };
    v.segCache.set(key, seg);
    return seg;
  });
  if (hovered && !v.segments.includes(hovered)) hovered = null;
};

const fillThumbs = async (v, signal, onStep) => {
  const dir = tmpDir("thumbs");
  const todo = v.segments.filter((s) => !s.thumb);
  for (const [i, s] of todo.entries()) {
    if (signal?.aborted) throw new core.CancelledError();
    const out = path.join(dir, `${v.item.id}-${segKey(s)}.jpg`);
    try {
      await core.extractFrame(bins.ffmpeg, v.item.filePath, (s.start + s.end) / 2, out, THUMB_WIDTH);
      s.thumb = pathToFileURL(out).href; // file tạm của phiên, dọn khi thoát plugin
    } catch (err) {
      console.warn("thumbnail lỗi", err);
    }
    onStep?.((i + 1) / todo.length);
    if (i % 6 === 5) render();
  }
  render();
};

const detectAll = async ({ force = false } = {}) => {
  if (!videos.length || !bins || busy) return;
  const opts = settings();
  const targets = force || videos.every((v) => v.analysis) ? videos : videos.filter((v) => !v.analysis);
  abort = new AbortController();
  const { signal } = abort;
  setBusy(true);
  try {
    for (const [ti, v] of targets.entries()) {
      const label = `[${ti + 1}/${targets.length}] ${v.item.name}`;
      const base = ti / targets.length;
      const span = 1 / targets.length;
      v.detecting = true;
      render();
      setStatus(`${label}: đọc thông tin…`);
      v.info = await core.probe(bins.ffprobe, v.item.filePath);
      setStatus(`${label}: đang phân tích từng frame…`);
      v.analysis = await core.analyzeScenes(bins.ffmpeg, v.item.filePath, {
        duration: v.info.duration,
        fps: v.info.fps,
        signal,
        onProgress: (p) => setProgress(base + span * 0.85 * p),
      });
      v.detecting = false;
      v.segCache = new Map(); // phân tích mới → bỏ shot cũ
      resegmentVideo(v, opts);
      setStatus(`${label}: ${v.segments.length} shot, đang tạo ảnh preview…`);
      await fillThumbs(v, signal, (p) => setProgress(base + span * (0.85 + 0.15 * p)));
    }
    const total = videos.reduce((n, v) => n + v.segments.length, 0);
    setStatus(`Xong: ${total} shot. Kéo “Độ nhạy” nếu thiếu/thừa cut, hover để xem, bỏ chọn shot không cần rồi Convert.`);
    setProgress(1);
  } catch (err) {
    if (err instanceof core.CancelledError) setStatus("Đã huỷ detect");
    else {
      console.error(err);
      setStatus(`Lỗi detect: ${err.message}`, true);
    }
  } finally {
    for (const v of videos) v.detecting = false;
    if (abort?.signal === signal) abort = null;
    setBusy(false);
    render();
    // slider bị kéo trong lúc detect → áp dụng ngay
    const now = settings();
    if (now.sensitivity !== opts.sensitivity || now.minShot !== opts.minShot || now.maxShot !== opts.maxShot) {
      scheduleResegment();
    }
  }
};

/** Đổi độ nhạy / shot tối thiểu / tối đa: chia lại ngay từ analysis đã có. */
let resegmentTimer = null;
let resegmenting = null; // Promise của lần chia lại đang tạo thumbnail
const scheduleResegment = () => {
  clearTimeout(resegmentTimer);
  resegmentTimer = setTimeout(async () => {
    const ready = videos.filter((v) => v.analysis);
    if (!ready.length) return;
    if (resegmenting) {
      // đang tạo thumbnail cho lần kéo trước → huỷ, chờ xong rồi làm lại
      abort?.abort();
      await resegmenting;
    } else if (busy) return; // detect/convert: detectAll tự áp dụng lại khi xong
    const opts = settings();
    for (const v of ready) resegmentVideo(v, opts);
    render();
    abort = new AbortController();
    const { signal } = abort;
    setBusy(true);
    let finish;
    resegmenting = new Promise((r) => (finish = r));
    try {
      for (const v of ready) await fillThumbs(v, signal);
      const total = ready.reduce((n, v) => n + v.segments.length, 0);
      setStatus(`Độ nhạy ${opts.sensitivity}: ${total} shot`);
    } catch (err) {
      if (!(err instanceof core.CancelledError)) setStatus(`Lỗi: ${err.message}`, true);
    } finally {
      if (abort?.signal === signal) abort = null;
      resegmenting = null;
      setBusy(false);
      render();
      finish();
    }
  }, 150);
};

// ---------- Hover preview ----------

/** Shot cần (tạo lại) preview: chưa có, hoặc preview nhỏ hơn cỡ ô hiện tại. */
const wantsPreview = (s) =>
  s.previewState !== "busy" && s.previewState !== "fail" &&
  (!s.preview || (s.previewWidth || 0) < previewWidthFor(renderedCellWidth()));

const nextPreviewJob = () => {
  if (hovered && wantsPreview(hovered)) {
    const v = videos.find((x) => x.segments.includes(hovered));
    if (v) return { v, s: hovered };
  }
  for (const v of videos) for (const s of v.segments) if (wantsPreview(s)) return { v, s };
  return null;
};

const makePreview = async ({ v, s }) => {
  s.previewState = "busy";
  const width = previewWidthFor(renderedCellWidth());
  // tên file theo độ rộng: không ghi đè GIF đang hiển thị, URL mới tự bust cache
  const out = path.join(tmpDir("previews"), `${v.item.id}-${segKey(s)}-w${width}.gif`);
  try {
    const seg = { start: s.start, end: Math.min(s.end, s.start + PREVIEW.maxSeconds) };
    await core.makeGif(bins.ffmpeg, v.item.filePath, seg, out, { fps: PREVIEW.fps, width, dither: "bayer" });
    s.preview = pathToFileURL(out).href;
    s.previewWidth = width;
    s.previewState = null;
  } catch (err) {
    console.warn("preview lỗi", err);
    s.previewState = s.preview ? null : "fail"; // đã có bản nhỏ thì giữ bản nhỏ
    if (s.preview) s.previewWidth = Infinity; // đừng thử lại vô hạn
  }
  refreshCell(s);
};

/** Tạo preview GIF nền (shot đang hover trước); dừng khi đang detect/convert. */
const pumpPreviews = () => {
  if (!bins || busy || !$("#hover-play").checked) return;
  while (previewRunning < PREVIEW.concurrency) {
    const job = nextPreviewJob();
    if (!job) return;
    previewRunning++;
    job.s.previewState = "busy";
    makePreview(job).finally(() => {
      previewRunning--;
      pumpPreviews();
    });
  }
};

const setHovered = (s, { force = false } = {}) => {
  if (hovered === s && !force) return;
  const prev = hovered;
  hovered = s;
  if (prev && prev !== s) refreshCell(prev);
  if (!s) return;
  refreshCell(s);
  if (!bins || !$("#hover-play").checked || !wantsPreview(s)) return;
  if (previewRunning >= PREVIEW.concurrency) {
    // hàng nền đang đầy → chạy riêng shot đang hover để không phải chờ
    const v = videos.find((x) => x.segments.includes(s));
    if (v) makePreview({ v, s });
  } else pumpPreviews();
};

// ---------- Convert ----------

const safeName = (s) => s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim() || "video";

const convertAll = async () => {
  const opts = settings();
  const jobs = videos.flatMap((v) => v.segments.filter((s) => s.on && s.state !== "done").map((s) => ({ v, s })));
  if (!jobs.length) {
    setStatus("Không còn shot nào để convert (đã import hết hoặc chưa chọn)");
    return;
  }
  abort = new AbortController();
  const { signal } = abort;
  setBusy(true);
  const dir = tmpDir(`out-${Date.now()}`);
  const folderFor = new Map();
  let done = 0;
  let failed = 0;
  try {
    for (const [ji, { v, s }] of jobs.entries()) {
      if (signal.aborted) throw new core.CancelledError();
      const shotNo = String(s.index + 1).padStart(2, "0");
      const name = `${v.item.name} - shot ${shotNo}`;
      setStatus(`[${ji + 1}/${jobs.length}] ${name}`);
      s.state = "busy";
      s.error = null;
      render();
      try {
        if (!folderFor.has(v)) {
          let folders = [...(v.item.folders || [])];
          if (opts.newFolder) {
            const folder = await eagle.folder.create({
              name: `${v.item.name} – GIFs`,
              ...(folders[0] ? { parent: folders[0] } : {}),
            });
            folders = [folder.id];
          }
          folderFor.set(v, folders);
        }
        const out = path.join(dir, `${safeName(name)}.gif`);
        await core.makeGif(bins.ffmpeg, v.item.filePath, s, out, {
          fps: opts.fps,
          width: opts.width,
          dither: opts.dither,
          signal,
          onProgress: (p) => setProgress((ji + p) / jobs.length),
        });
        await eagle.item.addFromPath(out, {
          name,
          tags: [...(v.item.tags || []), "auto-cut-gif"],
          folders: folderFor.get(v),
          website: v.item.url || "",
          annotation: `Cắt từ "${v.item.name}.${v.item.ext}" · ${segmentLabel(s)} · ${opts.fps} fps`,
        });
        removeQuiet(out);
        s.state = "done";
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
      }
      render();
    }
    setProgress(1);
    setStatus(`Đã import ${done} GIF${failed ? `, ${failed} lỗi (rê chuột vào shot đỏ để xem)` : ""}`, failed > 0);
  } catch (err) {
    if (err instanceof core.CancelledError) setStatus(`Đã huỷ (đã import ${done} GIF)`);
    else {
      console.error(err);
      setStatus(`Lỗi: ${err.message}`, true);
    }
  } finally {
    removeQuiet(dir);
    if (abort?.signal === signal) abort = null;
    setBusy(false);
    render();
  }
};

// ---------- Wiring ----------

const wireUi = () => {
  $("#sensitivity").addEventListener("input", (e) => {
    $("#out-sensitivity").textContent = e.target.value;
    saveSettings();
    scheduleResegment();
  });
  for (const id of ["#min-shot", "#max-shot"]) {
    $(id).addEventListener("change", () => {
      saveSettings();
      scheduleResegment();
    });
  }
  for (const id of ["#fps", "#width", "#dither", "#new-folder", "#auto-detect"]) {
    $(id).addEventListener("change", saveSettings);
  }
  $("#auto-detect").addEventListener("change", () => {
    if ($("#auto-detect").checked && !busy && videos.some((v) => !v.analysis)) detectAll();
  });
  $("#hover-play").addEventListener("change", () => {
    saveSettings();
    pumpPreviews();
  });
  // Zoom preview: slider, Ctrl + lăn chuột, Ctrl + = / − / 0.
  // preventDefault để Electron không zoom cả trang thay vì lưới preview.
  $("#zoom").addEventListener("input", (e) => setZoom(Number(e.target.value)));
  window.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom(cellSize() + (e.deltaY < 0 ? ZOOM.step : -ZOOM.step));
    },
    { passive: false },
  );
  document.addEventListener("keydown", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    if (e.key === "=" || e.key === "+") setZoom(cellSize() + ZOOM.step * 2);
    else if (e.key === "-" || e.key === "_") setZoom(cellSize() - ZOOM.step * 2);
    else if (e.key === "0") setZoom(ZOOM.default);
    else return;
    e.preventDefault();
  });

  $("#btn-refresh").addEventListener("click", () => syncSelection({ force: true }));
  $("#btn-detect").addEventListener("click", () => detectAll({ force: true }));
  $("#btn-convert").addEventListener("click", convertAll);
  $("#btn-cancel").addEventListener("click", () => abort?.abort());
  $("#btn-install-ffmpeg").addEventListener("click", async () => {
    await eagle.extraModule?.ffmpeg?.install?.();
    await initFfmpeg();
    if (bins) await syncSelection({ force: true });
  });

  const grid = $("#videos");
  // Phòng khi Eagle chặn file:// trong trang plugin (eagleplugin://): đọc file và
  // thay bằng data URL. 'error' của <img> không bubble → bắt ở capture phase.
  const dataUrlCache = new Map();
  grid.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      const src = img?.getAttribute?.("src") || "";
      if (img.tagName !== "IMG" || !src.startsWith("file:")) return;
      try {
        let data = dataUrlCache.get(src);
        if (!data) {
          const file = fileURLToPath(src);
          const mime = file.endsWith(".gif") ? "image/gif" : "image/jpeg";
          data = `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
          dataUrlCache.set(src, data);
        }
        img.setAttribute("src", data);
      } catch (err) {
        console.warn("không đọc được ảnh preview", src, err);
      }
    },
    true,
  );
  grid.addEventListener("click", (e) => {
    if (busy) return;
    const tool = e.target.closest("button[data-act]");
    if (tool) {
      const v = videos[Number(tool.dataset.v)];
      for (const s of v.segments) if (s.state !== "done") s.on = tool.dataset.act === "all";
      render();
      return;
    }
    const cell = e.target.closest(".seg");
    if (!cell) return;
    const s = videos[Number(cell.dataset.v)].segments[Number(cell.dataset.s)];
    if (s.state === "done") return;
    s.on = !s.on;
    cell.classList.toggle("on", s.on);
    updateControls();
  });
  grid.addEventListener("mouseover", (e) => {
    const cell = e.target.closest(".seg");
    setHovered(cell ? videos[Number(cell.dataset.v)]?.segments[Number(cell.dataset.s)] || null : null);
  });
  grid.addEventListener("mouseleave", () => setHovered(null));
};

let ready = null;
let pollTimer = null;

const startPolling = () => {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (!document.hidden) syncSelection();
  }, POLL_MS);
};

eagle.onPluginCreate((plugin) => {
  core = require(path.join(plugin.path, "js", "core.js"));
  ({ locateFfmpeg } = require(path.join(plugin.path, "js", "ffmpeg-locate.js")));
  const start = async () => {
    loadSettings();
    wireUi();
    applyTheme();
    await initFfmpeg();
    await syncSelection({ force: true });
    startPolling();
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
  startPolling();
  await syncSelection();
});

eagle.onPluginHide(() => clearInterval(pollTimer));

eagle.onThemeChanged?.((theme) => applyTheme(theme));

eagle.onPluginBeforeExit(() => {
  abort?.abort();
  clearInterval(pollTimer);
  if (sessionDir) removeQuiet(sessionDir);
});
