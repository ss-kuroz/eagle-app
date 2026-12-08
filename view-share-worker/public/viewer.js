/**
 * viewer.js — trang xem share Eagle (/s/<id>).
 *
 * Đọc /api/view/<id> (401 → form mật khẩu → POST /api/view/<id>/unlock), dựng cây
 * folder, lưới ảnh justified và lightbox. Trạng thái nằm trên hash
 * (#f=<folderId>&i=<itemId>) để nút Back của điện thoại đóng lightbox / lên folder.
 *
 * Status quay/chụp (Chưa làm / Đã làm / Tạm hoãn): WebSocket /api/view/<id>/live nhận
 * snapshot + mọi lần đổi từ thiết bị khác; đổi status = POST /api/view/<id>/status
 * (cập nhật ngay trên máy này, lỗi thì trả lại như cũ).
 */

const IMG = new Set(["jpg", "jpeg", "jfif", "png", "gif", "webp", "avif", "bmp", "svg", "ico", "apng"]);
const VID = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
const AUD = new Set(["mp3", "wav", "ogg", "m4a", "aac", "flac", "opus"]);

const $ = (s) => document.querySelector(s);
const shareId = decodeURIComponent(location.pathname.split("/")[2] || "");

let M = null; // manifest
const folderById = new Map(); // id -> { node, parent }
let view = []; // item ids đang hiển thị (thứ tự lưới)
let lbIndex = -1;
let lbPushed = false; // lightbox mở bằng pushState → đóng bằng history.back()
const activeTags = new Set();
const statuses = new Map(); // itemId -> "done" | "hold" (không có = "todo")
const ST_LABEL = { todo: "Chưa làm", done: "Đã làm", hold: "Tạm hoãn" };
const stOf = (id) => statuses.get(id) || "todo";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const fileUrl = (key, dl = false) => `/f/${encodeURIComponent(shareId)}/${key}${dl ? "?dl=1" : ""}`;

const fmtSize = (n) => {
  if (!n && n !== 0) return "";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};

const fmtDate = (ms) =>
  ms ? new Date(ms).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", dateStyle: "medium", timeStyle: "short" }) : "";

const kindOf = (it) => {
  if (it.preview) return "video";
  const e = (it.ext || "").toLowerCase();
  if (IMG.has(e)) return "image";
  if (VID.has(e)) return "video";
  if (AUD.has(e)) return "audio";
  if (e === "pdf") return "pdf";
  return "other";
};

// ---------------------------------------------------------------- hash state

const readHash = () => {
  const p = new URLSearchParams(location.hash.slice(1));
  return { f: p.get("f") || M.root.id, i: p.get("i") };
};

const writeHash = ({ f, i }, push = true) => {
  const p = new URLSearchParams();
  if (f && f !== M.root.id) p.set("f", f);
  if (i) p.set("i", i);
  const h = p.toString() ? `#${p}` : location.pathname + location.search;
  if (push) history.pushState(null, "", h);
  else history.replaceState(null, "", h);
  render();
};

// ---------------------------------------------------------------- data

const indexFolders = (node, parent = null) => {
  folderById.set(node.id, { node, parent });
  for (const c of node.children || []) indexFolders(c, node.id);
};

const deepItems = (node, out = []) => {
  out.push(...(node.items || []));
  for (const c of node.children || []) deepItems(c, out);
  return out;
};

const countDeep = (node) => new Set(deepItems(node)).size;

const coverOf = (node) => {
  for (const id of deepItems(node)) {
    const it = M.items[id];
    if (it?.thumb) return fileUrl(it.thumb);
  }
  return null;
};

const SORTS = {
  "imported-desc": (a, b) => (b.importedAt || 0) - (a.importedAt || 0),
  "imported-asc": (a, b) => (a.importedAt || 0) - (b.importedAt || 0),
  "name-asc": (a, b) => a.name.localeCompare(b.name, "vi", { numeric: true }),
  "name-desc": (a, b) => b.name.localeCompare(a.name, "vi", { numeric: true }),
  "size-desc": (a, b) => (b.size || 0) - (a.size || 0),
  "star-desc": (a, b) => (b.star || 0) - (a.star || 0) || (b.importedAt || 0) - (a.importedAt || 0),
};

const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase();

const currentItems = (folderId) => {
  const node = folderById.get(folderId)?.node || M.root;
  const ids = [...new Set($("#deep").checked ? deepItems(node) : node.items || [])];
  const q = norm($("#search").value.trim());
  let list = ids.map((id) => ({ id, ...M.items[id] })).filter((it) => it.name != null);
  if (q) list = list.filter((it) => norm([it.name, it.ext, ...(it.tags || []), it.annotation, it.url].join(" ")).includes(q));
  if (activeTags.size) list = list.filter((it) => [...activeTags].every((t) => (it.tags || []).includes(t)));
  // Đếm status trước khi lọc theo status (số hiện trong ô chọn lọc).
  const counts = { todo: 0, done: 0, hold: 0 };
  for (const it of list) counts[stOf(it.id)]++;
  const stf = $("#stf").value;
  // Ảnh đang mở trong lightbox giữ lại dù vừa đổi status ra khỏi bộ lọc → ‹ › vẫn đi tiếp được.
  const keep = readHash().i;
  if (stf) list = list.filter((it) => stOf(it.id) === stf || it.id === keep);
  list.counts = counts;
  list.sort(SORTS[$("#sort").value] || SORTS["imported-desc"]);
  return list;
};

const renderStatusFilter = (counts, total) => {
  for (const o of $("#stf").options) o.textContent = o.value ? `${ST_LABEL[o.value]} (${counts[o.value]})` : `Mọi status (${total})`;
};

// ---------------------------------------------------------------- render

const renderCrumbs = (folderId) => {
  const chain = [];
  for (let id = folderId; id; id = folderById.get(id)?.parent) chain.unshift(folderById.get(id).node);
  $("#crumbs").innerHTML = chain
    .map((n, i) => {
      const href = `#${n.id === M.root.id ? "" : `f=${encodeURIComponent(n.id)}`}`;
      const cls = i === chain.length - 1 ? "cur" : "";
      return `${i ? '<span class="sep">/</span>' : ""}<a class="${cls}" href="${href}">${esc(n.name)}</a>`;
    })
    .join("");
  $("#crumbs").hidden = chain.length < 2; // ở gốc thì breadcrumb trùng tiêu đề
};

const renderFolders = (folderId) => {
  const node = folderById.get(folderId)?.node || M.root;
  const searching = $("#search").value.trim() || activeTags.size;
  $("#folders").innerHTML = searching
    ? ""
    : (node.children || [])
        .map((c) => {
          const cover = coverOf(c);
          return `<a class="folder" href="#f=${encodeURIComponent(c.id)}">
            <div class="cover" style="${cover ? `background-image:url('${cover}')` : ""}">${cover ? "" : "📁"}</div>
            <div class="label"><b>${esc(c.name)}</b><span class="muted">${countDeep(c)}</span></div>
          </a>`;
        })
        .join("");
};

const renderTags = (folderId) => {
  const node = folderById.get(folderId)?.node || M.root;
  const counts = new Map();
  for (const id of new Set(deepItems(node))) for (const t of M.items[id]?.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 40);
  for (const t of [...activeTags]) if (!counts.has(t)) activeTags.delete(t);
  $("#tagbar").innerHTML = top
    .map(([t, n]) => `<button class="tag ${activeTags.has(t) ? "on" : ""}" data-tag="${esc(t)}">${esc(t)} <span>${n}</span></button>`)
    .join("");
};

const renderGrid = (list) => {
  view = list.map((it) => it.id);
  $("#grid").innerHTML = list
    .map((it) => {
      const r = it.w && it.h ? Math.min(Math.max(it.w / it.h, 0.3), 4) : 1;
      const k = kindOf(it);
      const src = it.thumb ? fileUrl(it.thumb) : k === "image" && it.file ? fileUrl(it.file) : null;
      // GIF: hover trên máy tính thì phát file gốc (thumbnail của Eagle là ảnh tĩnh).
      const anim = it.ext === "gif" && it.file && src !== fileUrl(it.file) ? `data-anim="${fileUrl(it.file)}"` : "";
      const badge = k === "video" || it.ext === "gif" ? `<span class="badge">${esc(it.ext)}</span>` : "";
      return `<div class="cell" tabindex="0" data-id="${esc(it.id)}" data-st="${stOf(it.id)}" style="--r:${r.toFixed(4)};--c:${esc(it.color || "#222")}">
        ${src ? `<img loading="lazy" decoding="async" src="${src}" ${anim} alt="${esc(it.name)}">` : `<div class="ph">${esc(it.ext)}</div>`}
        ${k === "video" ? '<span class="play"></span>' : ""}${badge}
        <button class="st" aria-label="Status: ${ST_LABEL[stOf(it.id)]}" title="Đổi status"></button>
        <div class="cap">${esc(it.name)}</div>
      </div>`;
    })
    .join("");
  $("#empty").hidden = list.length > 0 || $("#folders").children.length > 0;
};

const render = () => {
  if (!M) return;
  const { f, i } = readHash();
  const folderId = folderById.has(f) ? f : M.root.id;
  renderCrumbs(folderId);
  renderTags(folderId);
  renderFolders(folderId);
  const list = currentItems(folderId);
  const counts = list.counts;
  renderStatusFilter(counts, counts.todo + counts.done + counts.hold);
  // Key gồm cả thumb/file (có version) để live sync đổi ảnh thì lưới dựng lại.
  const key = `${folderId}|${$("#stf").value}|${list.map((x) => `${x.id}:${x.name}:${x.thumb}:${x.file}`).join(",")}`;
  if (renderGrid.lastKey !== key) {
    renderGrid(list);
    renderGrid.lastKey = key;
  }
  if (i && M.items[i]) openLightbox(i);
  else closeLightbox(false);
};

// ---------------------------------------------------------------- lightbox

const metaHtml = (it) => {
  const rows = [
    ["Tên", esc(`${it.name}.${it.ext}`)],
    it.w && it.h ? ["Kích thước", `${it.w} × ${it.h}`] : null,
    it.size ? ["Dung lượng", fmtSize(it.size)] : null,
    it.star ? ["Đánh giá", "★".repeat(it.star)] : null,
    it.importedAt ? ["Thêm lúc", fmtDate(it.importedAt)] : null,
    it.url ? ["Nguồn", /^https?:\/\//i.test(it.url) ? `<a href="${esc(it.url)}" target="_blank" rel="noopener noreferrer">${esc(it.url)}</a>` : esc(it.url)] : null,
  ].filter(Boolean);
  const tags = (it.tags || []).length
    ? `<dt>Tag</dt><dd><div class="tags">${it.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div></dd>`
    : "";
  return `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}${tags}</dl>${
    it.annotation ? `<div class="note">${esc(it.annotation)}</div>` : ""
  }`;
};

const stageHtml = (it) => {
  const k = kindOf(it);
  const thumb = it.thumb ? fileUrl(it.thumb) : null;
  const dims = it.w && it.h ? `data-w="${it.w}" data-h="${it.h}"` : "";
  if (it.file && k === "image") {
    // Thumbnail hiện ngay ở ĐÚNG kích thước cuối (kéo giãn nên mờ), file gốc tải xong thì
    // thay tại chỗ → chỉ đổi từ mờ sang rõ, khung ảnh không nhảy.
    const low = thumb && thumb !== fileUrl(it.file) ? "lowres" : "";
    return `<img class="zoomable ${low}" ${dims} src="${thumb || fileUrl(it.file)}" data-full="${fileUrl(it.file)}" alt="${esc(it.name)}">`;
  }
  if (k === "video" && (it.preview || it.file)) {
    // preview.mp4 (H.264) ưu tiên; file gốc chỉ dùng khi trình duyệt phát được.
    return `<video controls playsinline autoplay loop preload="metadata" ${dims} ${thumb ? `poster="${thumb}"` : ""} src="${fileUrl(it.preview || it.file)}"></video>`;
  }
  if (it.file && k === "audio") {
    return `<div class="other">${thumb ? `<img src="${thumb}" alt="">` : ""}<audio controls autoplay src="${fileUrl(it.file)}"></audio></div>`;
  }
  const open = it.file
    ? `<a href="${fileUrl(it.file, k !== "pdf")}" ${k === "pdf" ? 'target="_blank" rel="noopener"' : ""}>${k === "pdf" ? "Mở PDF" : `Tải ${esc(it.ext.toUpperCase())} (${fmtSize(it.size)})`}</a>`
    : '<span>Share này chỉ có ảnh xem trước.</span>';
  if (thumb && !it.file && k === "image") return `<img class="zoomable" ${dims} src="${thumb}" alt="${esc(it.name)}">`;
  return `<div class="other">${thumb ? `<img src="${thumb}" alt="">` : `<b>${esc(it.ext.toUpperCase())}</b>`}${open}</div>`;
};

/**
 * Đặt kích thước hiển thị của ảnh/video lightbox theo tỉ lệ GỐC (data-w/h): luôn co hoặc
 * PHÓNG cho vừa khung (giữ tỉ lệ), kể cả file nhỏ hơn màn hình. Thumbnail và file gốc
 * dùng chung khung nên không bị nhảy. Zoom (chỉ ảnh): kích thước gốc, tối thiểu 2× khung
 * vừa màn hình để file nhỏ vẫn phóng to được.
 */
const fitImage = (el) => {
  const stage = $("#lb-stage");
  const w = Number(el.dataset.w) || el.naturalWidth || el.videoWidth;
  const h = Number(el.dataset.h) || el.naturalHeight || el.videoHeight;
  if (!w || !h) return;
  const fit = Math.min(stage.clientWidth / w, stage.clientHeight / h);
  const zoomed = stage.classList.contains("zoomed") && el.tagName === "IMG";
  const scale = zoomed ? Math.max(1, fit * 2) : fit;
  el.style.width = `${Math.round(w * scale)}px`;
  el.style.height = `${Math.round(h * scale)}px`;
};

const refit = () => {
  const el = $("#lb-stage img.zoomable, #lb-stage video");
  if (el && !$("#lb").hidden) fitImage(el);
};
window.addEventListener("resize", refit);

const openLightbox = (id) => {
  const idx = view.indexOf(id);
  lbIndex = idx;
  const it = { id, ...M.items[id] };
  const lb = $("#lb");
  const stage = $("#lb-stage");
  if (lb.hidden) {
    lb.hidden = false;
    document.body.style.overflow = "hidden";
  }
  if (stage.dataset.id !== id) {
    stage.dataset.id = id;
    stage.classList.remove("zoomed");
    stage.innerHTML = stageHtml(it);
    // Codec trình duyệt không hỗ trợ → hiện ảnh + nút tải thay cho khung video đen.
    stage.querySelector("video")?.addEventListener("error", () => {
      if (stage.dataset.id !== id) return;
      stage.innerHTML = `<div class="other">${it.thumb ? `<img src="${fileUrl(it.thumb)}" alt="">` : ""}<span>Trình duyệt không phát được video này.</span>${
        it.file ? `<a href="${fileUrl(it.file, true)}">Tải ${esc(it.ext.toUpperCase())} (${fmtSize(it.size)})</a>` : ""
      }</div>`;
    });
    const zimg = stage.querySelector("img.zoomable, video");
    if (zimg) {
      fitImage(zimg);
      // Chưa biết kích thước gốc (manifest thiếu w/h) → đo khi ảnh/video tải xong.
      zimg.addEventListener(zimg.tagName === "VIDEO" ? "loadedmetadata" : "load", () => fitImage(zimg), { once: true });
    }
    const img = stage.querySelector("img[data-full]");
    if (img && img.dataset.full !== img.getAttribute("src")) {
      const full = new Image();
      full.src = img.dataset.full;
      // decode() trước khi gán src → đổi ảnh không nháy trắng.
      full
        .decode()
        .catch(() => {})
        .then(() => {
          if (stage.dataset.id !== id) return;
          img.src = full.src;
          img.classList.remove("lowres");
        });
    }
  }
  $("#lb-name").textContent = `${it.name}.${it.ext}`;
  $("#lb-pos").textContent = idx >= 0 ? `${idx + 1}/${view.length}` : "";
  const dl = $("#lb-dl");
  dl.hidden = !it.file;
  if (it.file) dl.href = fileUrl(it.file, true);
  $("#lb-meta").innerHTML = metaHtml(it);
  paintLbStatus();
  $("#lb-prev").hidden = idx <= 0;
  $("#lb-next").hidden = idx < 0 || idx >= view.length - 1;
  // Tải trước ảnh kế để lướt nhanh trên mobile.
  for (const n of [view[idx + 1], view[idx - 1]]) {
    const nx = n && M.items[n];
    if (nx?.thumb) new Image().src = fileUrl(nx.thumb);
  }
};

const closeLightbox = (updateHash = true) => {
  const lb = $("#lb");
  if (lb.hidden) return;
  lb.querySelectorAll("video, audio").forEach((m) => m.pause());
  lb.hidden = true;
  $("#lb-stage").innerHTML = "";
  delete $("#lb-stage").dataset.id;
  document.body.style.overflow = "";
  if (updateHash) {
    if (lbPushed) history.back();
    else writeHash({ f: readHash().f }, false);
  }
  lbPushed = false;
};

const step = (d) => {
  const next = view[lbIndex + d];
  if (next) writeHash({ f: readHash().f, i: next }, false);
};

// ---------------------------------------------------------------- status quay/chụp

const paintLbStatus = () => {
  const id = $("#lb-stage").dataset.id;
  if (!id || $("#lb").hidden) return;
  const st = stOf(id);
  for (const b of $("#lb-status").children) b.setAttribute("aria-checked", String(b.dataset.st === st));
  $("#lb-status").dataset.st = st;
  const stamp = $("#lb-stamp");
  stamp.hidden = st === "todo";
  stamp.dataset.st = st;
  stamp.textContent = ST_LABEL[st];
};

/** Áp status vào UI: ô lưới tại chỗ (không dựng lại ảnh); đang lọc theo status thì render lại. */
const paintStatus = (id) => {
  const st = stOf(id);
  const cell = $(`#grid .cell[data-id="${CSS.escape(id)}"]`);
  if (cell) {
    cell.dataset.st = st;
    cell.querySelector(".st")?.setAttribute("aria-label", `Status: ${ST_LABEL[st]}`);
  }
  if ($("#lb-stage").dataset.id === id) paintLbStatus();
};

const applyStatus = (id, st) => {
  if (st === "todo") statuses.delete(id);
  else statuses.set(id, st);
};

let toastTimer;
const toast = (msg) => {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
};

const setStatus = async (id, st) => {
  if (!M?.items[id] || stOf(id) === st) return;
  const prev = stOf(id);
  applyStatus(id, st);
  render(); // đếm + bộ lọc
  paintStatus(id);
  try {
    const res = await fetch(`/api/view/${encodeURIComponent(shareId)}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ item: id, status: st }),
      credentials: "same-origin",
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  } catch (err) {
    if (stOf(id) === st) {
      applyStatus(id, prev);
      render();
      paintStatus(id);
    }
    toast(`Không lưu được status: ${err.message || err}`);
  }
};

// WebSocket realtime: snapshot khi nối (kể cả nối lại) + từng lần đổi từ mọi thiết bị.
let ws = null;
let wsRetry = 0;
let wsTimer;
let pingTimer;
const setLive = (on) => {
  $("#live").dataset.on = on ? "1" : "0";
  $("#live").title = on ? "Status cập nhật realtime" : "Mất kết nối realtime — đang nối lại…";
};
const connectLive = () => {
  clearTimeout(wsTimer);
  if (ws && ws.readyState <= 1) return;
  const sock = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/view/${encodeURIComponent(shareId)}/live`);
  ws = sock;
  sock.onopen = () => {
    wsRetry = 0;
    setLive(true);
    clearInterval(pingTimer);
    pingTimer = setInterval(() => sock.readyState === 1 && sock.send("ping"), 25000);
  };
  sock.onmessage = (e) => {
    if (e.data === "pong") return;
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    if (msg.type === "snapshot") {
      statuses.clear();
      for (const [id, st] of Object.entries(msg.statuses || {})) applyStatus(id, st);
      render();
      for (const cell of $("#grid").children) paintStatus(cell.dataset.id);
      paintLbStatus();
    } else if (msg.type === "set" && stOf(msg.item) !== msg.status) {
      applyStatus(msg.item, msg.status);
      render();
      paintStatus(msg.item);
    }
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    clearInterval(pingTimer);
    setLive(false);
    wsTimer = setTimeout(connectLive, Math.min(30000, 1000 * 2 ** wsRetry++));
  };
};
// Điện thoại tắt màn hình thường cắt socket → mở lại tab là nối ngay, nhận snapshot mới.
document.addEventListener("visibilitychange", () => !document.hidden && connectLive());

const menu = $("#st-menu");
let menuFor = null;
const closeMenu = () => {
  menu.hidden = true;
  menuFor = null;
};
const openMenu = (btn, id) => {
  menuFor = id;
  const st = stOf(id);
  for (const b of menu.children) b.classList.toggle("on", b.dataset.st === st);
  menu.hidden = false;
  const r = btn.getBoundingClientRect();
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - w, innerWidth - w - 8))}px`;
  menu.style.top = `${r.bottom + 4 + h > innerHeight - 8 ? Math.max(8, r.top - h - 4) : r.bottom + 4}px`;
};
menu.addEventListener("click", (e) => {
  const b = e.target.closest("[data-st]");
  if (b && menuFor) setStatus(menuFor, b.dataset.st);
  closeMenu();
});
document.addEventListener("pointerdown", (e) => !menu.hidden && !menu.contains(e.target) && !e.target.closest(".cell .st") && closeMenu());
window.addEventListener("scroll", () => !menu.hidden && closeMenu(), { passive: true });

$("#lb-status").addEventListener("click", (e) => {
  const b = e.target.closest("[data-st]");
  const id = $("#lb-stage").dataset.id;
  if (b && id) setStatus(id, b.dataset.st);
});

// ---------------------------------------------------------------- load

const showError = (msg) => {
  $("#error-msg").textContent = msg;
  $("#error").hidden = false;
  $("#title").textContent = "Lỗi";
};

const load = async () => {
  if (!shareId) return showError("Thiếu mã share trong link.");
  const res = await fetch(`/api/view/${encodeURIComponent(shareId)}`, { credentials: "same-origin" });
  if (res.status === 401) {
    const body = await res.json().catch(() => ({}));
    $("#lock-title").textContent = body.title ? `“${body.title}” cần mật khẩu` : "Share có mật khẩu";
    $("#lock").hidden = false;
    $("#lock-pass").focus();
    return;
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    return showError(body.error || `HTTP ${res.status}`);
  }
  $("#lock").hidden = true;
  applyManifest(await res.json());
  schedulePoll();
  connectLive();
};

const applyManifest = (m) => {
  const prev = M;
  M = m;
  document.title = M.title;
  $("#title").textContent = M.title;
  $("#count").textContent = `${Object.keys(M.items).length} mục${M.updatedAt ? ` · cập nhật ${fmtDate(M.updatedAt)}` : ""}`;
  folderById.clear();
  indexFolders(M.root);
  if (!prev) {
    restoreUi();
    return render();
  }
  const stage = $("#lb-stage");
  const sid = stage.dataset.id;
  const media = (it) => (it ? `${it.thumb}|${it.file}|${it.preview}` : "");
  if (sid && media(prev.items[sid]) !== media(M.items[sid])) delete stage.dataset.id;
  const { f, i } = readHash();
  if (i && !M.items[i]) {
    closeLightbox(false);
    writeHash({ f }, false);
  } else render();
};

// ---------------------------------------------------------------- live sync

// Plugin đồng bộ folder lên kho; trang tự hỏi lại khi tab đang mở (?since → 204 nếu chưa đổi).
const LIVE_MS = 15000;
let pollTimer;
let polling = false;

const schedulePoll = () => {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, LIVE_MS);
};

const poll = async () => {
  if (!M || polling) return;
  if (document.hidden) return schedulePoll();
  polling = true;
  try {
    const res = await fetch(`/api/view/${encodeURIComponent(shareId)}?since=${encodeURIComponent(M.updatedAt ?? "")}`, {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (res.status === 200) applyManifest(await res.json());
    else if (res.status === 404 || res.status === 401) return location.reload(); // ngừng share / vừa đặt mật khẩu
  } catch {
    /* mạng / kho tạm lỗi → thử lại lượt sau */
  } finally {
    polling = false;
  }
  schedulePoll();
};

document.addEventListener("visibilitychange", () => !document.hidden && poll());

// ---------------------------------------------------------------- UI prefs + events

const PREF_KEY = "eagle-view-share.prefs";
const saveUi = () =>
  localStorage.setItem(PREF_KEY, JSON.stringify({ sort: $("#sort").value, deep: $("#deep").checked, zoom: $("#zoom").value, stf: $("#stf").value }));
const restoreUi = () => {
  try {
    const p = JSON.parse(localStorage.getItem(PREF_KEY) || "{}");
    if (p.sort && SORTS[p.sort]) $("#sort").value = p.sort;
    // Folder gốc không có item trực tiếp (chỉ có folder con) thì mặc định gộp folder con.
    $("#deep").checked = p.deep ?? !(M.root.items || []).length;
    if (p.zoom) $("#zoom").value = p.zoom;
    if (p.stf && ST_LABEL[p.stf]) $("#stf").value = p.stf;
  } catch {
    /* prefs hỏng thì bỏ qua */
  }
  applyZoom();
};
const applyZoom = () => {
  const small = matchMedia("(max-width: 600px)").matches;
  document.documentElement.style.setProperty("--row", small ? "96px" : `${$("#zoom").value}px`);
};

let searchTimer;
$("#search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(render, 150);
});
for (const sel of ["#sort", "#deep", "#stf"]) $(sel).addEventListener("change", () => (saveUi(), render()));
$("#zoom").addEventListener("input", () => (applyZoom(), saveUi()));
matchMedia("(max-width: 600px)").addEventListener("change", applyZoom);

$("#tagbar").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tag]");
  if (!b) return;
  const t = b.dataset.tag;
  activeTags.has(t) ? activeTags.delete(t) : activeTags.add(t);
  render();
});

const openFromCell = (cell) => {
  if (!cell) return;
  lbPushed = true;
  writeHash({ f: readHash().f, i: cell.dataset.id });
};
$("#grid").addEventListener("click", (e) => {
  const stBtn = e.target.closest(".st");
  if (stBtn) {
    const id = stBtn.closest(".cell").dataset.id;
    return menuFor === id && !menu.hidden ? closeMenu() : openMenu(stBtn, id);
  }
  openFromCell(e.target.closest(".cell"));
});
// GIF phát khi rê chuột (chỉ thiết bị có chuột; cảm ứng không có hover thật).
// Ảnh tĩnh giữ nguyên tới khi GIF tải xong rồi mới đổi, rời chuột thì về ảnh tĩnh.
const canHover = matchMedia("(hover: hover) and (pointer: fine)");
$("#grid").addEventListener("mouseover", (e) => {
  const cell = e.target.closest(".cell");
  const img = cell?.querySelector("img[data-anim]");
  if (!img || !canHover.matches || cell.contains(e.relatedTarget) || img.dataset.playing) return;
  img.dataset.playing = "1";
  img.dataset.still ||= img.src;
  cell.classList.add("playing");
  const gif = new Image();
  gif.onload = () => img.dataset.playing && (img.src = gif.src);
  gif.src = img.dataset.anim;
});
$("#grid").addEventListener("mouseout", (e) => {
  const cell = e.target.closest(".cell");
  const img = cell?.querySelector("img[data-anim]");
  if (!img || cell.contains(e.relatedTarget) || !img.dataset.playing) return;
  delete img.dataset.playing;
  cell.classList.remove("playing");
  img.src = img.dataset.still;
});
// load không nổi bọt → bắt ở capture phase.
$("#grid").addEventListener("load", (e) => e.target.tagName === "IMG" && e.target.classList.add("ok"), true);
$("#grid").addEventListener("keydown", (e) => e.key === "Enter" && !e.target.closest(".st") && openFromCell(e.target.closest(".cell")));

$("#lb-close").addEventListener("click", () => closeLightbox());
$("#lb-prev").addEventListener("click", () => step(-1));
$("#lb-next").addEventListener("click", () => step(1));
$("#lb-info").addEventListener("click", () => {
  $("#lb-meta").hidden = !$("#lb-meta").hidden;
  refit(); // khung panel thông tin chiếm chỗ → co lại ảnh
});
$("#lb-stage").addEventListener("click", (e) => {
  const img = e.target.closest("img.zoomable");
  if (!img) {
    if (e.target === $("#lb-stage")) closeLightbox();
    return;
  }
  const stage = $("#lb-stage");
  const zoom = !stage.classList.contains("zoomed");
  // Giữ điểm vừa bấm ở giữa màn hình.
  const fx = e.offsetX / img.clientWidth;
  const fy = e.offsetY / img.clientHeight;
  stage.classList.toggle("zoomed", zoom);
  fitImage(img);
  if (zoom) {
    requestAnimationFrame(() => {
      stage.scrollLeft = fx * img.clientWidth - stage.clientWidth / 2;
      stage.scrollTop = fy * img.clientHeight - stage.clientHeight / 2;
    });
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !menu.hidden) return closeMenu();
  if ($("#lb").hidden) {
    if (e.key === "/" && document.activeElement !== $("#search")) (e.preventDefault(), $("#search").focus());
    return;
  }
  if (e.key === "Escape") closeLightbox();
  else if (e.key === "ArrowRight") step(1);
  else if (e.key === "ArrowLeft") step(-1);
  else if (["1", "2", "3"].includes(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const id = $("#lb-stage").dataset.id;
    if (id) setStatus(id, ["todo", "done", "hold"][Number(e.key) - 1]);
  } else if (e.key === "i") {
    $("#lb-meta").hidden = !$("#lb-meta").hidden;
    refit();
  }
});

// Vuốt trái/phải trên mobile (bỏ qua khi đang zoom hoặc chạm nhiều ngón).
let touch = null;
$("#lb-stage").addEventListener("touchstart", (e) => {
  touch = e.touches.length === 1 && !$("#lb-stage").classList.contains("zoomed") ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null;
}, { passive: true });
$("#lb-stage").addEventListener("touchend", (e) => {
  if (!touch || window.visualViewport?.scale > 1.01) return;
  const dx = e.changedTouches[0].clientX - touch.x;
  const dy = e.changedTouches[0].clientY - touch.y;
  if (Date.now() - touch.t < 600 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
  else if (Date.now() - touch.t < 600 && dy > 90 && Math.abs(dy) > Math.abs(dx) * 1.5) closeLightbox();
  touch = null;
});

// touch-action được đọc lúc touchstart: khi trang đang pinch-zoom thì bỏ pan-y để kéo ngang được.
const syncPinch = () => $("#lb-stage").classList.toggle("pinched", (window.visualViewport?.scale ?? 1) > 1.01);
window.visualViewport?.addEventListener("resize", syncPinch);
$("#lb-stage").addEventListener("touchstart", syncPinch, { passive: true, capture: true });

window.addEventListener("popstate", render);
window.addEventListener("hashchange", render);

$("#lock-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#lock-err").textContent = "";
  const res = await fetch(`/api/view/${encodeURIComponent(shareId)}/unlock`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: $("#lock-pass").value }),
    credentials: "same-origin",
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    $("#lock-err").textContent = body.error || `HTTP ${res.status}`;
    return;
  }
  load();
});

load().catch((err) => showError(String(err?.message || err)));
