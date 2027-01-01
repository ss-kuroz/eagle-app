/**
 * viewer.js — trang xem share Eagle (/s/<id>).
 *
 * Đọc /api/view/<id> (401 → form mật khẩu → POST /api/view/<id>/unlock), dựng cây
 * folder, lưới ảnh justified và lightbox. Trạng thái nằm trên hash
 * (#f=<folderId>&i=<itemId>) để nút Back của điện thoại đóng lightbox / lên folder.
 *
 * Realtime: WebSocket /api/view/<id>/live (Worker chuyển thẳng tới hub trên kho kuro):
 * status quay/chụp (Chưa làm / Đã làm / Tạm hoãn — snapshot + mọi lần đổi, đổi bằng
 * { type: "setStatus" }), Sync view và tin báo manifest đổi.
 *
 * Sync view (cùng WebSocket): người bấm "Sync view" đầu tiên làm chủ, gửi view của mình
 * (folder, ảnh đang mở, bộ lọc, vị trí cuộn); người bấm sau theo view đó. Người theo xin
 * làm chủ → chủ hiện tại đồng ý/từ chối realtime. Video/audio đang mở cũng sync (play/pause,
 * tua, tốc độ, vị trí). Giao thức: view-share-store/lib/live.mjs.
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
const production = () => M?.options?.production === true;
const stOf = (id) => production() ? statuses.get(id) || "todo" : "todo";
// Ghi chú: annotation của item trong Eagle (manifest), bị phủ bởi bản sửa trên web cho tới
// khi plugin ghi vào Eagle và manifest mới khớp. itemId -> { text, by, at, applied }
const notes = new Map();
const noteOf = (id) => (notes.has(id) ? notes.get(id).text : M?.items[id]?.annotation || "");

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
  if (q) list = list.filter((it) => norm([it.name, it.ext, ...(it.tags || []), noteOf(it.id), it.url].join(" ")).includes(q));
  if (activeTags.size) list = list.filter((it) => [...activeTags].every((t) => (it.tags || []).includes(t)));
  // Đếm status trước khi lọc theo status (số hiện trong ô chọn lọc).
  const counts = { todo: 0, done: 0, hold: 0 };
  for (const it of list) counts[stOf(it.id)]++;
  const stf = production() && $("#stf").value;
  // Ảnh đang mở trong lightbox giữ lại dù vừa đổi status ra khỏi bộ lọc → ‹ › vẫn đi tiếp được.
  const keep = readHash().i;
  if (stf) list = list.filter((it) => stOf(it.id) === stf || it.id === keep);
  list.counts = counts;
  list.sort(SORTS[$("#sort").value] || SORTS["imported-desc"]);
  return list;
};

const renderStatusFilter = (counts, total) => {
  // Hàng nút lọc (ô chọn #stf ẩn đi, vẫn giữ giá trị lọc cho prefs + Sync view).
  for (const btn of $("#stbar").children) {
    const v = btn.dataset.v;
    btn.querySelector("span").textContent = v ? counts[v] : total;
    btn.setAttribute("aria-checked", String(v === $("#stf").value));
  }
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

// ---- lọc tag kiểu đi sâu dần: bấm một tag thì chỉ còn hiện các tag mà những ảnh còn lại
// có (kèm số ảnh nếu chọn thêm), bấm tiếp để thu hẹp tiếp tới tầng sâu nhất. Các tag đã
// chọn đứng đầu hàng theo thứ tự chọn, bấm để bỏ (bỏ một tầng thì các tầng sau vẫn giữ).
const TAGS_COLLAPSED_ROWS = 2;
let tagsExpanded = false;

/** list = các ảnh đang hiện trên lưới (đã lọc theo tag, tìm kiếm, status). */
const renderTags = (folderId, list) => {
  const node = folderById.get(folderId)?.node || M.root;
  // Tag đã chọn không còn ảnh nào trong folder này (vừa đổi folder) → bỏ.
  const inScope = new Set();
  for (const id of new Set(deepItems(node))) for (const t of M.items[id]?.tags || []) inScope.add(t);
  let pruned = false;
  for (const t of [...activeTags]) if (!inScope.has(t)) (activeTags.delete(t), (pruned = true));
  if (pruned) return render();

  const counts = new Map();
  for (const it of list) for (const t of it.tags || []) if (!activeTags.has(t)) counts.set(t, (counts.get(t) || 0) + 1);
  const total = list.length;
  // Tag mà mọi ảnh còn lại đều có thì chọn thêm cũng không thu hẹp được → đẩy xuống cuối, mờ đi.
  const next = [...counts].sort((a, b) => (a[1] === total) - (b[1] === total) || b[1] - a[1] || a[0].localeCompare(b[0], "vi"));
  const chosen = [...activeTags]
    .map((t, i) => `${i ? '<span class="tag-sep">›</span>' : ""}<button class="tag on" data-tag="${esc(t)}" title="Bỏ tag này">${esc(t)} ✕</button>`)
    .join("");
  const bar = $("#tagbar");
  bar.classList.toggle("expanded", tagsExpanded);
  bar.innerHTML =
    (chosen ? `<div class="tag-path">${chosen}${activeTags.size > 1 ? '<button class="tag clear" data-clear>Bỏ hết</button>' : ""}</div>` : "") +
    (next.length
      ? `<div class="tag-next">${next
          .map(([t, n]) => `<button class="tag ${n === total ? "all" : ""}" data-tag="${esc(t)}">${esc(t)} <span>${n}</span></button>`)
          .join("")}</div>`
      : "");
  // Nhiều tag: thu gọn còn vài hàng, có nút xem hết.
  const box = bar.querySelector(".tag-next");
  if (box) {
    const row = box.firstElementChild?.offsetHeight || 28;
    const over = box.scrollHeight > row * TAGS_COLLAPSED_ROWS + 6 * TAGS_COLLAPSED_ROWS + 2;
    if (over || tagsExpanded) {
      box.insertAdjacentHTML("afterend", `<button class="tag more" data-more>${tagsExpanded ? "Thu gọn ▴" : `Xem hết ${next.length} tag ▾`}</button>`);
    }
  }
};

const renderGrid = (list) => {
  view = list.map((it) => it.id);
  const directItem = readHash().i;
  $("#grid").innerHTML = list
    .map((it, index) => {
      const r = it.w && it.h ? Math.min(Math.max(it.w / it.h, 0.3), 4) : 1;
      const k = kindOf(it);
      const src = it.thumb ? fileUrl(it.thumb) : k === "image" && it.file ? fileUrl(it.file) : null;
      // GIF: hover trên máy tính thì phát file gốc (thumbnail của Eagle là ảnh tĩnh).
      const anim = it.ext === "gif" && it.file && src !== fileUrl(it.file) ? `data-anim="${fileUrl(it.file)}"` : "";
      const badge = k === "video" || it.ext === "gif" ? `<span class="badge">${esc(it.ext)}</span>` : "";
      const state = production() ? stOf(it.id) : null;
      return `<div class="cell" tabindex="0" data-id="${esc(it.id)}" ${state ? `data-st="${state}"` : ""} style="--r:${r.toFixed(4)};--c:${esc(it.color || "#222")}">
        ${src ? `<img loading="${!directItem && index < 4 ? "eager" : "lazy"}" decoding="async" src="${src}" ${anim} alt="${esc(it.name)}">` : `<div class="ph">${esc(it.ext)}</div>`}
        ${k === "video" ? '<span class="play"></span>' : ""}${badge}
        ${noteTag(it.id)}
        ${state ? `<button class="st" aria-label="Status: ${ST_LABEL[state]}" title="Đổi status"></button>` : ""}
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
  renderFolders(folderId);
  const list = currentItems(folderId);
  renderTags(folderId, list);
  const counts = list.counts;
  if (production()) renderStatusFilter(counts, counts.todo + counts.done + counts.hold);
  // Key gồm cả thumb/file (có version) để live sync đổi ảnh thì lưới dựng lại.
  const key = `${production()}|${folderId}|${$("#stf").value}|${list.map((x) => `${x.id}:${x.name}:${x.thumb}:${x.file}`).join(",")}`;
  if (renderGrid.lastKey !== key) {
    renderGrid(list);
    renderGrid.lastKey = key;
  }
  if (i && M.items[i]) openLightbox(i);
  else closeLightbox(false);
  sendView(true);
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
  return `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}${tags}</dl>`;
};

// Xem bản nhẹ (WebP / preview.mp4 do plugin nén) hay chất lượng gốc — nhớ theo trình duyệt.
// Tải về (nút ⤓) luôn là file gốc.
const ORIG_KEY = "eagle-view-share.original";
const wantOriginal = () => localStorage.getItem(ORIG_KEY) === "1";
/** Item có cả bản nhẹ lẫn file gốc → cho chọn. */
const hasLight = (it) => Boolean(it.file && (kindOf(it) === "video" ? it.preview : it.display));
const viewKey = (it) => {
  if (kindOf(it) === "video") return wantOriginal() && it.file ? it.file : it.preview || it.file;
  return wantOriginal() && it.file ? it.file : it.display || it.file;
};

const stageHtml = (it) => {
  const k = kindOf(it);
  const thumb = it.thumb ? fileUrl(it.thumb) : null;
  const dims = it.w && it.h ? `data-w="${it.w}" data-h="${it.h}"` : "";
  if ((it.file || it.display) && k === "image") {
    // Thumbnail hiện ngay ở ĐÚNG kích thước cuối (kéo giãn nên mờ), bản xem tải xong thì
    // thay tại chỗ → chỉ đổi từ mờ sang rõ, khung ảnh không nhảy.
    const full = fileUrl(viewKey(it));
    const low = thumb && thumb !== full ? "lowres" : "";
    return `<div class="media"><img class="zoomable ${low}" fetchpriority="high" ${dims} src="${thumb || full}" data-full="${full}" alt="${esc(it.name)}" draggable="false"></div>`;
  }
  if (k === "video" && (it.preview || it.file)) {
    // preview.mp4 (H.264, nhẹ) mặc định; file gốc khi chọn "Gốc" (nếu trình duyệt phát được).
    return `<div class="media"><video controls playsinline ${isFollowing() ? "" : "autoplay"} loop preload="auto" ${dims} ${thumb ? `poster="${thumb}"` : ""} src="${fileUrl(viewKey(it))}"></video></div>`;
  }
  if (it.file && k === "audio") {
    return `<div class="other">${thumb ? `<img src="${thumb}" alt="">` : ""}<audio controls ${isFollowing() ? "" : "autoplay"} src="${fileUrl(it.file)}"></audio></div>`;
  }
  const open = it.file
    ? `<a href="${fileUrl(it.file, k !== "pdf")}" ${k === "pdf" ? 'target="_blank" rel="noopener"' : ""}>${k === "pdf" ? "Mở PDF" : `Tải ${esc(it.ext.toUpperCase())} (${fmtSize(it.size)})`}</a>`
    : '<span>Share này chỉ có ảnh xem trước.</span>';
  if (thumb && !it.file && k === "image") return `<div class="media"><img class="zoomable" ${dims} src="${thumb}" alt="${esc(it.name)}" draggable="false"></div>`;
  return `<div class="other">${thumb ? `<img src="${thumb}" alt="">` : `<b>${esc(it.ext.toUpperCase())}</b>`}${open}</div>`;
};

/**
 * Đặt kích thước hiển thị của ảnh/video lightbox theo tỉ lệ GỐC (data-w/h): luôn co hoặc
 * PHÓNG cho vừa khung (giữ tỉ lệ), kể cả file nhỏ hơn màn hình. Thumbnail và file gốc
 * dùng chung khung nên không bị nhảy. Zoom/pan (chỉ ảnh) là transform trên khung .media
 * (xem "hand tool" bên dưới), không đổi kích thước layout.
 */
const fitImage = (el) => {
  const stage = $("#lb-stage");
  const w = Number(el.dataset.w) || el.naturalWidth || el.videoWidth;
  const h = Number(el.dataset.h) || el.naturalHeight || el.videoHeight;
  if (!w || !h) return;
  const fit = Math.min(stage.clientWidth / w, stage.clientHeight / h);
  el.style.width = `${Math.round(w * fit)}px`;
  el.style.height = `${Math.round(h * fit)}px`;
};

const refit = () => {
  const el = $("#lb-stage img.zoomable, #lb-stage video");
  if (el && !$("#lb").hidden) {
    pzReset();
    fitImage(el);
  }
};

// ---------------------------------------------------------------- hand tool (zoom/pan ảnh)
// Ảnh vừa khung là k = 1. Bấm/chạm: phóng tới kích thước gốc (≥ 2×) quanh điểm bấm, bấm lần
// nữa về vừa khung. Kéo (chuột hoặc một ngón khi đang phóng) di chuyển tự do; lăn chuột,
// chụm hai ngón để zoom. Tâm ảnh luôn nằm trong khung để không kéo mất ảnh.
const pz = { k: 1, x: 0, y: 0 };
const pzEl = () => $("#lb-stage img.zoomable")?.parentElement;
const pzApply = () => {
  const el = pzEl();
  const stage = $("#lb-stage");
  stage.classList.toggle("zoomed", pz.k > 1.001);
  if (el) el.style.transform = pz.k > 1.001 || pz.x || pz.y ? `translate(${pz.x}px, ${pz.y}px) scale(${pz.k})` : "";
  sendView(); // chủ Sync view: người theo zoom/pan theo
};
/** Zoom hiện tại dạng không phụ thuộc màn hình: k + điểm ảnh (tỉ lệ 0..1) đang ở giữa khung. */
const zoomState = () => {
  const el = pzEl();
  if (!el || pz.k <= 1.001) return null;
  const S = $("#lb-stage").getBoundingClientRect();
  const r = el.getBoundingClientRect();
  const round = (n) => Math.round(n * 100000) / 100000;
  return { k: round(pz.k), u: round((S.left + S.width / 2 - r.left) / r.width), v: round((S.top + S.height / 2 - r.top) / r.height) };
};
const applyLbZoom = (z) => {
  const el = pzEl();
  if (!el) return;
  if (!z) return pz.k > 1.001 || pz.x || pz.y ? pzReset() : undefined;
  const img = el.firstElementChild;
  const S = $("#lb-stage").getBoundingClientRect();
  const r = el.getBoundingClientRect();
  const cx = S.left + S.width / 2;
  const cy = S.top + S.height / 2;
  // pzZoomAt reads the current transform. Pass the delta instead of mutating pz first.
  if (![z.k, z.u, z.v].every(Number.isFinite) || !img.clientWidth) return;
  const k = Math.max(1, Math.min(z.k, pzMax(img)));
  const dx = k * ((cx - r.left) / pz.k - z.u * img.clientWidth);
  const dy = k * ((cy - r.top) / pz.k - z.v * img.clientHeight);
  pzZoomAt(k, cx, cy, dx, dy);
};
const pzReset = () => {
  pz.k = 1;
  pz.x = 0;
  pz.y = 0;
  pzApply();
};
const pzMax = (img) => Math.max(4, ((Number(img.dataset.w) || img.naturalWidth) / img.clientWidth) * 2);
/** Zoom tới k, giữ nguyên điểm màn hình (cx, cy); dx/dy = kéo thêm. */
const pzZoomAt = (k, cx, cy, dx = 0, dy = 0) => {
  const el = pzEl();
  if (!el) return;
  const img = el.firstElementChild;
  k = Math.min(Math.max(k, 1), pzMax(img));
  const r = el.getBoundingClientRect();
  const L = r.left - pz.x; // vị trí layout (transform-origin 0 0)
  const T = r.top - pz.y;
  const u = (cx - L - pz.x) / pz.k;
  const v = (cy - T - pz.y) / pz.k;
  pz.x = cx - L - k * u + dx;
  pz.y = cy - T - k * v + dy;
  pz.k = k;
  if (k <= 1.001) {
    pz.k = 1;
    pz.x = 0;
    pz.y = 0;
  } else {
    const S = $("#lb-stage").getBoundingClientRect();
    const W = img.clientWidth * k;
    const H = img.clientHeight * k;
    pz.x = Math.min(Math.max(pz.x, S.left - L - W / 2), S.right - L - W / 2);
    pz.y = Math.min(Math.max(pz.y, S.top - T - H / 2), S.bottom - T - H / 2);
  }
  pzApply();
};

const ptrs = new Map();
let gesture = null; // { k, x, y, d, mx, my } lúc bắt đầu
let dragged = false;
const gStart = () => {
  const ps = [...ptrs.values()];
  const mx = ps.reduce((a, p) => a + p.x, 0) / ps.length;
  const my = ps.reduce((a, p) => a + p.y, 0) / ps.length;
  const d = ps.length > 1 ? Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y) : 0;
  gesture = { k: pz.k, mx, my, d, lx: mx, ly: my };
};
$("#lb-stage").addEventListener("pointerdown", (e) => {
  if (!e.target.closest("img.zoomable") || (e.pointerType === "mouse" && e.button !== 0)) return;
  e.preventDefault();
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  e.target.setPointerCapture?.(e.pointerId);
  if (ptrs.size === 1) dragged = false;
  gStart();
});
$("#lb-stage").addEventListener("pointermove", (e) => {
  if (!ptrs.has(e.pointerId) || !gesture) return;
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const ps = [...ptrs.values()];
  const mx = ps.reduce((a, p) => a + p.x, 0) / ps.length;
  const my = ps.reduce((a, p) => a + p.y, 0) / ps.length;
  if (Math.hypot(mx - gesture.mx, my - gesture.my) > 5) dragged = true;
  if (ps.length > 1) {
    dragged = true;
    const d = Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y);
    pzZoomAt(gesture.k * (d / (gesture.d || d)), mx, my, mx - gesture.lx, my - gesture.ly);
  } else if (pz.k > 1.001) {
    $("#lb-stage").classList.add("panning");
    pzZoomAt(pz.k, mx, my, mx - gesture.lx, my - gesture.ly);
  }
  gesture.lx = mx;
  gesture.ly = my;
});
const pEnd = (e) => {
  if (!ptrs.delete(e.pointerId)) return;
  $("#lb-stage").classList.remove("panning");
  if (ptrs.size) gStart();
  else gesture = null;
};
$("#lb-stage").addEventListener("pointerup", pEnd);
$("#lb-stage").addEventListener("pointercancel", pEnd);
$("#lb-stage").addEventListener(
  "wheel",
  (e) => {
    if (!pzEl()) return;
    e.preventDefault();
    pzZoomAt(pz.k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX, e.clientY);
  },
  { passive: false },
);
window.addEventListener("resize", refit);

let pendingImage, preloadTimer, nextImage;
const releaseStage = (stage) => {
  clearTimeout(preloadTimer);
  if (pendingImage) pendingImage.removeAttribute("src");
  pendingImage = null;
  const media = stage.querySelector("video, audio");
  if (media) {
    media.remove();
    media.pause();
    media.removeAttribute("src");
    media.load();
  }
};

// Warm only the next web-sized image after the user settles on this item.
const warmNext = () => {
  if (document.hidden || navigator.connection?.saveData || /2g/.test(navigator.connection?.effectiveType)) return;
  const next = M.items[view[lbIndex + 1]];
  if (!next || kindOf(next) !== "image") return;
  const key = viewKey(next);
  if (!key || (key !== next.display && !(next.size > 0 && next.size <= 1024 * 1024))) return;
  nextImage = new Image();
  nextImage.fetchPriority = "low";
  nextImage.src = fileUrl(key);
};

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
    if (noteEditing && noteEditing !== id) commitNote(); // chuyển ảnh khi đang sửa → lưu nháp
    releaseStage(stage);
    stage.dataset.id = id;
    stage.innerHTML = stageHtml(it);
    pzReset();
    const media = stage.querySelector("video, audio");
    if (media) bindMedia(media);
    // Codec trình duyệt không hỗ trợ → hiện ảnh + nút tải thay cho khung video đen.
    stage.querySelector("video")?.addEventListener("error", (e) => {
      if (!stage.contains(e.target)) return;
      // Đang xem file gốc mà trình duyệt không phát được → tự chuyển sang bản cho web.
      const v = e.target;
      if (it.preview && !v.src.endsWith(fileUrl(it.preview))) {
        v.src = fileUrl(it.preview);
        toast("Trình duyệt không phát được file gốc — đang phát bản cho web.", "info");
        return;
      }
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
      const full = pendingImage = new Image();
      full.fetchPriority = "high";
      full.src = img.dataset.full;
      // decode() trước khi gán src → đổi ảnh không nháy trắng.
      full
        .decode()
        .then(() => {
          if (pendingImage !== full) return;
          img.src = full.src;
          pendingImage = null;
          img.classList.remove("lowres");
        }).catch(() => {
          if (pendingImage !== full) return;
          pendingImage = null;
          img.classList.remove("lowres");
          toast("Chưa tải được ảnh lớn. Đang hiển thị ảnh xem trước.", "info");
        });
    }
    if (img) preloadTimer = setTimeout(warmNext, 450);
  }
  $("#lb-name").textContent = `${it.name}.${it.ext}`;
  $("#lb-pos").textContent = idx >= 0 ? `${idx + 1}/${view.length}` : "";
  const dl = $("#lb-dl");
  dl.hidden = !it.file;
  if (it.file) dl.href = fileUrl(it.file, true); // luôn là file gốc
  paintOrigBtn(it);
  $("#lb-meta-fields").innerHTML = metaHtml(it);
  paintLbStatus();
  paintLbNote();
  $("#lb-prev").hidden = idx <= 0;
  $("#lb-next").hidden = idx < 0 || idx >= view.length - 1;
};

const paintOrigBtn = (it) => {
  const b = $("#lb-orig");
  // Luôn giữ nút cho ảnh/video để thanh trên không "nhảy"; item chỉ có bản gốc thì nút mờ.
  const k = kindOf(it);
  b.hidden = !it.file || (k !== "image" && k !== "video");
  if (b.hidden) return;
  b.dataset.only = hasLight(it) ? "0" : "1";
  if (!hasLight(it)) {
    b.textContent = "Gốc";
    b.dataset.on = "0";
    b.title = `Item này chỉ có bản gốc${it.size ? ` (${fmtSize(it.size)})` : ""} — đã đủ nhẹ để xem trên web`;
    return;
  }
  const orig = wantOriginal();
  b.textContent = orig ? "Gốc" : "Nhẹ";
  b.dataset.on = orig ? "1" : "0";
  b.title = orig
    ? "Đang xem chất lượng gốc — bấm để xem bản nhẹ (O)"
    : `Đang xem bản nhẹ — bấm để xem chất lượng gốc${it.size ? ` (${fmtSize(it.size)})` : ""} (O)`;
};

const toggleOriginal = () => {
  const id = $("#lb-stage").dataset.id;
  if (!id) return;
  if (!hasLight({ id, ...M.items[id] })) return toast("Item này chỉ có bản gốc — đã đủ nhẹ để xem trên web.", "info");
  localStorage.setItem(ORIG_KEY, wantOriginal() ? "0" : "1");
  delete $("#lb-stage").dataset.id; // dựng lại khung xem với nguồn mới
  openLightbox(id);
};

const closeLightbox = (updateHash = true) => {
  const lb = $("#lb");
  if (lb.hidden) return;
  if (noteEditing) commitNote();
  releaseStage($("#lb-stage"));
  nextImage = null;
  lb.hidden = true;
  $("#lb-meta").hidden = true;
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
  if (!production()) return;
  const id = $("#lb-stage").dataset.id;
  if (!id || $("#lb").hidden) return;
  const st = stOf(id);
  for (const b of $("#lb-status").children) b.setAttribute("aria-checked", String(b.dataset.st === st));
  $("#lb-status").dataset.st = st;
  const stamp = $("#lb-stamp");
  stamp.hidden = st === "todo";
  stamp.dataset.st = st;
  $("#lb-stage").dataset.st = st; // lớp phủ màu trên ảnh
  stamp.textContent = ST_LABEL[st];
};

/** Áp status vào UI: ô lưới tại chỗ (không dựng lại ảnh); đang lọc theo status thì render lại. */
const paintStatus = (id, cell = $(`#grid .cell[data-id="${CSS.escape(id)}"]`)) => {
  if (!production()) return;
  const st = stOf(id);
  if (cell && cell.dataset.st !== st) {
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
const toast = (msg, kind = "err") => {
  const t = $("#toast");
  t.textContent = msg;
  t.dataset.kind = kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
};

// Đổi status qua WebSocket (hub trên kuro) — không tốn request Worker. Server xác nhận bằng
// chính tin "set" broadcast; lỗi hoặc 8 s không phản hồi thì trả lại status cũ.
const pendingSet = new Map(); // item → { prev, timer }

const setStatus = (id, st) => {
  if (!production() || !M?.items[id] || stOf(id) === st) return;
  if (ws?.readyState !== 1) {
    connectLive();
    return toast("Đang mất kết nối realtime — thử lại sau giây lát.");
  }
  const prev = pendingSet.get(id)?.prev ?? stOf(id);
  clearTimeout(pendingSet.get(id)?.timer);
  pendingSet.set(id, { prev, timer: setTimeout(() => revertStatus(id, st, "không có phản hồi từ server"), 8000) });
  applyStatus(id, st);
  render(); // đếm + bộ lọc
  paintStatus(id);
  wsSend({ type: "setStatus", item: id, status: st });
};

const revertStatus = (id, st, why) => {
  const p = pendingSet.get(id);
  pendingSet.delete(id);
  if (p) clearTimeout(p.timer);
  if (p && stOf(id) === st) {
    applyStatus(id, p.prev);
    render();
    paintStatus(id);
  }
  toast(`Không lưu được status: ${why}`);
};

// ---------------------------------------------------------------- ghi chú

const noteTag = (id) => {
  if (!production()) return "";
  const t = noteOf(id);
  const n = notes.get(id);
  if (!t && !n?.conflict) return "";
  const flag = n?.conflict ? "data-conflict" : n && !n.applied ? "data-pending" : "";
  return `<span class="nt" ${flag} title="Xem mô tả trong Chi tiết (ⓘ)">✎</span>`;
};

let noteEditing = null; // item đang mở ô sửa
let noteBase = ""; // bản ghi chú lúc bắt đầu sửa (server so với bản hiện tại để phát hiện conflict)
let noteSaving = null; // { item, text, prev, timer } — chờ server xác nhận
const editors = new Map(); // item → [{ id, name }] đang mở ô sửa (gồm cả mình)
const myConflicts = new Map(); // item → { mine, theirs } lần lưu của mình bị chặn vì có người lưu trước

const othersEditing = (id) => (editors.get(id) || []).filter((e) => e.id !== clientId).map((e) => e.name || "Ai đó");

const noteInfo = (id) => {
  const n = notes.get(id);
  if (!n) return noteOf(id) ? "từ Eagle" : "";
  const who = n.by ? `${n.by} sửa` : "đã sửa";
  return `${who} · ${fmtDate(n.at)} · ${n.conflict ? "xung đột với Eagle" : n.applied ? "đã vào Eagle" : "chờ ghi vào Eagle"}`;
};

/** Dòng cảnh báo trên ô ghi chú: người khác đang sửa + xung đột với Eagle. */
const paintNoteAlert = (id) => {
  const box = $("#lb-note-alert");
  if (!production()) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const n = notes.get(id);
  const who = othersEditing(id);
  let html = who.length ? `<p class="editing">✎ ${esc(who.join(", "))} đang sửa ghi chú này…</p>` : "";
  if (n?.conflict) {
    html += `<div class="conflict">
      <p><b>Xung đột với Eagle:</b> trong Eagle vừa có người sửa ghi chú này khác với bản trên web. Chọn bản giữ lại:</p>
      <div class="versions">
        <div><span>Trong Eagle</span><pre>${esc(n.conflict.eagle) || "<i>(trống)</i>"}</pre></div>
        <div><span>Trên web · ${esc(n.by || "")}</span><pre>${esc(n.text) || "<i>(trống)</i>"}</pre></div>
      </div>
      <div class="acts"><button type="button" data-act="eagle">Lấy bản Eagle</button><button type="button" data-act="web" class="primary">Giữ bản web</button></div>
    </div>`;
  }
  box.innerHTML = html;
  box.hidden = !html;
};

/** Ô ghi chú trong lightbox (chế độ xem). Đang sửa thì không đụng vào bản nháp. */
const paintLbNote = () => {
  const id = $("#lb-stage").dataset.id;
  if (!id || $("#lb").hidden) return;
  const t = noteOf(id);
  const editing = production() && noteEditing === id;
  $("#lb-description").hidden = !t || editing;
  $("#lb-note-read").textContent = t;
  $("#lb-note-by").textContent = production() ? noteInfo(id) : "";
  $("#lb-note-view").hidden = !production() || editing;
  $("#lb-note").hidden = $("#lb-note-form").hidden = !editing;
  paintNoteAlert(id);
  if (editing) paintMyConflict(id);
};

/** Biểu tượng ghi chú trên ô lưới, sửa tại chỗ (không dựng lại ảnh). */
const paintNote = (id, cell = $(`#grid .cell[data-id="${CSS.escape(id)}"]`)) => {
  if (cell) {
    cell.querySelector(".nt")?.remove();
    const tag = noteTag(id);
    if (tag) cell.querySelector(".cap").insertAdjacentHTML("beforebegin", tag);
  }
  if ($("#lb-stage").dataset.id === id) paintLbNote();
};
const paintAllNotes = () => {
  for (const cell of $("#grid").children) paintNote(cell.dataset.id, cell);
  paintLbNote();
};

/** Khung chọn khi lần lưu của mình bị chặn (có người lưu bản khác trong lúc mình sửa). */
const paintMyConflict = (id) => {
  const box = $("#lb-note-conflict");
  const c = myConflicts.get(id);
  if (!c) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  const who = c.theirs.fromEagle ? "Eagle" : c.theirs.by || "Người khác";
  box.innerHTML = `<p><b>${esc(who)}</b> đã lưu bản khác trong lúc bạn sửa — chưa lưu bản của bạn:</p>
    <div class="versions">
      <div><span>Bản của ${esc(who)}</span><pre>${esc(c.theirs.text) || "<i>(trống)</i>"}</pre></div>
      <div><span>Bản của bạn</span><pre>${esc(c.mine) || "<i>(trống)</i>"}</pre></div>
    </div>
    <div class="acts">
      <button type="button" data-act="theirs">Dùng bản của ${esc(who)}</button>
      <button type="button" data-act="merge">Gộp hai bản</button>
      <button type="button" data-act="mine" class="primary">Ghi đè bằng bản của tôi</button>
    </div>`;
  box.hidden = false;
};

const setEditing = (id) => wsSend({ type: "editing", item: id || null });

const openNoteEditor = () => {
  if (!production()) return;
  const id = $("#lb-stage").dataset.id;
  if (!id) return;
  if (!$("#lb-meta").hidden) {
    $("#lb-meta").hidden = true;
    sendView(true);
  }
  noteEditing = id;
  const c = myConflicts.get(id);
  const ta = $("#lb-note-text");
  // Mở lại sau conflict: giữ bản nháp của mình; base = bản người kia vừa lưu.
  ta.value = c ? c.mine : noteOf(id);
  noteBase = c ? c.theirs.text : cleanNote(noteOf(id));
  $("#lb-note-info").textContent = noteInfo(id);
  setEditing(id);
  paintLbNote();
  refit();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
};

const closeNoteEditor = () => {
  if (noteEditing) myConflicts.delete(noteEditing);
  noteEditing = null;
  setEditing(null);
  paintLbNote();
  refit();
};

const cleanNote = (s) => String(s ?? "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/\s+$/, "");

/** Gửi một bản ghi chú. force = người dùng đã chọn ghi đè bản của người khác. */
const sendNote = (id, text, { base, force = false } = {}) => {
  if (!production()) return false;
  if (ws?.readyState !== 1) {
    connectLive();
    toast("Đang mất kết nối realtime — ghi chú chưa được lưu.");
    return false;
  }
  clearTimeout(noteSaving?.timer);
  noteSaving = {
    item: id,
    text,
    prev: notes.get(id) || null,
    timer: setTimeout(() => {
      noteSaving = null;
      toast("Không lưu được ghi chú: không có phản hồi từ server");
    }, 8000),
  };
  // Hiện ngay như đã lưu; server xác nhận bằng tin "note" (conflict/lỗi thì trả lại bản cũ).
  notes.set(id, { text, by: shownName || myName, at: Date.now(), applied: false });
  wsSend({ type: "setNote", item: id, text, ...(base !== undefined ? { base } : {}), ...(force ? { force: true } : {}) });
  paintNote(id);
  return true;
};

/** Gửi bản nháp đang sửa (nếu khác bản hiện có) rồi đóng ô sửa. */
const commitNote = ({ force = false } = {}) => {
  const id = noteEditing;
  if (!id) return;
  const text = cleanNote($("#lb-note-text").value);
  if (text === cleanNote(noteOf(id)) && !notes.get(id)?.conflict) return closeNoteEditor();
  if (!sendNote(id, text, { base: noteBase, force })) {
    $("#lb-note-info").textContent = "Mất kết nối realtime — chưa lưu, thử lại sau giây lát.";
    return;
  }
  myConflicts.delete(id);
  noteEditing = null;
  setEditing(null);
  paintLbNote();
  refit();
};

const undoOptimistic = (item) => {
  if (noteSaving?.item !== item) return;
  clearTimeout(noteSaving.timer);
  if (noteSaving.prev) notes.set(item, noteSaving.prev);
  else notes.delete(item);
  noteSaving = null;
};

const onNote = (item, note) => {
  if (noteSaving?.item === item) {
    clearTimeout(noteSaving.timer);
    noteSaving = null;
  }
  if (note) notes.set(item, note);
  else notes.delete(item);
  if (noteEditing === item && cleanNote($("#lb-note-text").value) !== cleanNote(noteOf(item))) {
    $("#lb-note-info").textContent = `${note?.by || "Eagle"} vừa lưu bản khác — bấm Lưu sẽ hỏi bạn chọn bản nào.`;
  }
  paintNote(item);
  if ($("#search").value.trim()) render();
};

const onNoteConflict = (msg) => {
  undoOptimistic(msg.item);
  myConflicts.set(msg.item, { mine: msg.mine, theirs: msg.theirs });
  paintNote(msg.item);
  if ($("#lb-stage").dataset.id === msg.item && !$("#lb").hidden) {
    openNoteEditor();
  } else {
    const name = M?.items[msg.item]?.name || "";
    toast(`Ghi chú “${name}” chưa lưu: có người lưu bản khác trước. Mở lại ảnh đó để chọn bản giữ lại.`, "info");
  }
};

const onNoteError = (item, message) => {
  undoOptimistic(item);
  paintNote(item);
  toast(`Không lưu được ghi chú: ${message}`);
};

const onEditors = (item, list) => {
  if (list?.length) editors.set(item, list);
  else editors.delete(item);
  if ($("#lb-stage").dataset.id === item) paintNoteAlert(item);
};

$("#lb-note-view").addEventListener("click", openNoteEditor);
$("#lb-orig").addEventListener("click", toggleOriginal);
$("#lb-note-cancel").addEventListener("click", closeNoteEditor);
$("#lb-note-form").addEventListener("submit", (e) => {
  e.preventDefault();
  // Đang hiện khung chọn conflict thì nút Lưu = ghi đè (người dùng đã thấy cả hai bản).
  commitNote({ force: myConflicts.has(noteEditing) });
});
$("#lb-note-conflict").addEventListener("click", (e) => {
  const act = e.target.closest("button")?.dataset.act;
  const id = noteEditing;
  const c = id && myConflicts.get(id);
  if (!act || !c) return;
  const ta = $("#lb-note-text");
  if (act === "mine") return commitNote({ force: true });
  if (act === "theirs") return closeNoteEditor();
  // Gộp: ghép bản của mình dưới bản người kia, sửa tiếp rồi Lưu như bình thường.
  ta.value = `${c.theirs.text}\n\n${c.mine}`.trim();
  noteBase = c.theirs.text;
  myConflicts.delete(id);
  paintMyConflict(id);
  ta.focus();
});
$("#lb-note-alert").addEventListener("click", (e) => {
  if (!production()) return;
  const act = e.target.closest("button")?.dataset.act;
  const id = $("#lb-stage").dataset.id;
  const n = id && notes.get(id);
  if (!act || !n?.conflict) return;
  if (act === "eagle") wsSend({ type: "resolveNote", item: id });
  else sendNote(id, n.text, { force: true });
});

// WebSocket realtime: snapshot khi nối (kể cả nối lại) + từng lần đổi từ mọi thiết bị.
let ws = null;
let wsRetry = 0;
let wsTimer;
let pingTimer;
let wsEverOpen = false;
let lastRx = 0;
let pingAt = 0, oneWayMs = 0;
const ping = sock => {
  pingAt = performance.now();
  sock.send("ping");
};
const WS_PING_MS = 15000;
const WS_DEAD_MS = 40000; // không nhận được gì (kể cả pong) quá lâu → socket chết ngầm
/** Bỏ socket chết ngầm (đổi mạng, máy ngủ…) và nối lại ngay, không chờ onclose. */
const killLive = (sock) => {
  if (ws !== sock) return;
  ws = null;
  clearInterval(pingTimer);
  try {
    sock.close();
  } catch {
    /* đã đóng */
  }
  setLive(false);
  connectLive();
};
/** Mở lại tab: socket trông vẫn mở nhưng có thể đã chết → ping, 4 s không trả lời thì nối lại. */
const probeLive = () => {
  if (!ws || ws.readyState !== 1) return connectLive();
  const sock = ws;
  const at = Date.now();
  ping(sock);
  setTimeout(() => lastRx < at && killLive(sock), 4000);
};
const setLive = (on) => {
  $("#live").dataset.on = on ? "1" : "0";
  $("#live").title = on ? "Cập nhật realtime" : "Mất kết nối realtime — đang nối lại…";
};
const connectLive = () => {
  clearTimeout(wsTimer);
  if (ws && ws.readyState <= 1) return;
  const sock = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/view/${encodeURIComponent(shareId)}/live`);
  ws = sock;
  sock.onopen = () => {
    if (ws !== sock) return;
    wsRetry = 0;
    oneWayMs = 0;
    ping(sock);
    setLive(true);
    lastRx = Date.now();
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (ws !== sock || document.hidden) return; // tab ẩn: timer bị bóp, kiểm khi mở lại
      if (Date.now() - lastRx > WS_DEAD_MS) return killLive(sock);
      if (sock.readyState === 1) ping(sock);
    }, WS_PING_MS);
    sayHello();
    if (following) wsSend({ type: "follow", on: true });
    lastSent = "";
    // Nối lại sau khi mất kết nối: có thể đã lỡ tin báo manifest → hỏi một lần.
    if (wsEverOpen) poll();
    else schedulePoll();
    wsEverOpen = true;
  };
  sock.onmessage = (e) => {
    if (ws !== sock) return;
    lastRx = Date.now();
    if (e.data === "pong") {
      const sample = (performance.now() - pingAt) / 2;
      if (sample > 0 && sample < 600) oneWayMs = oneWayMs ? 0.75 * oneWayMs + 0.25 * sample : sample;
      return;
    }
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    if (msg.type === "snapshot") {
      for (const p of pendingSet.values()) clearTimeout(p.timer);
      pendingSet.clear();
      statuses.clear();
      for (const [id, st] of Object.entries(msg.statuses || {})) applyStatus(id, st);
      notes.clear();
      for (const [id, n] of Object.entries(msg.notes || {})) notes.set(id, n);
      editors.clear();
      for (const [id, list] of Object.entries(msg.editing || {})) editors.set(id, list);
      // Nối lại khi đang sửa: báo lại cho server (kết nối mới chưa biết).
      if (noteEditing) setEditing(noteEditing);
      render();
      paintAllNotes();
      for (const cell of $("#grid").children) paintStatus(cell.dataset.id, cell);
      paintLbStatus();
      onSync(msg.sync || {}, {});
      if (amLeader()) {
        // Đổi view lúc mất mạng không tới được server → gửi lại trạng thái hiện tại.
        lastSent = "";
        sendView(true);
        sendMedia();
      } else if (following && sync.view) {
        applyView(sync.view);
        applyMedia(lastMedia);
      }
    } else if (msg.type === "statuses") {
      statuses.clear();
      for (const [id, st] of Object.entries(msg.statuses || {})) applyStatus(id, st);
      if (production()) {
        render();
        for (const cell of $("#grid").children) paintStatus(cell.dataset.id, cell);
        paintLbStatus();
      }
    } else if (msg.type === "note") {
      onNote(msg.item, msg.note);
    } else if (msg.type === "noteConflict") {
      onNoteConflict(msg);
    } else if (msg.type === "editing") {
      onEditors(msg.item, msg.editors);
    } else if (msg.type === "notes") {
      notes.clear();
      for (const [id, n] of Object.entries(msg.notes || {})) notes.set(id, n);
      paintAllNotes();
    } else if (msg.type === "helloOk") {
      onHelloOk(msg.name);
    } else if (msg.type === "nameTaken") {
      onNameTaken(msg.name);
    } else if (msg.type === "manifest") {
      onManifestNotice(msg);
    } else if (msg.type === "sync") {
      onSync(msg.sync || {}, msg);
    } else if (msg.type === "view") {
      sync.view = msg.view || null;
      if (following && !amLeader()) applyView(msg.view);
    } else if (msg.type === "media") {
      onMedia(msg.media);
    } else if (msg.type === "request") {
      if (amLeader()) showRequest(msg.reqId, msg.from, msg.ttl);
    } else if (msg.type === "requestClosed") {
      $(`#sync-reqs [data-req="${CSS.escape(String(msg.reqId))}"]`)?.remove();
    } else if (msg.type === "requestSent") {
      clearTimeout(pendingReq?.timer);
      pendingReq = {
        reqId: msg.reqId,
        timer: setTimeout(() => {
          pendingReq = null;
          paintSync();
          toast(`${msg.to} chưa phản hồi lời xin làm chủ.`, "info");
        }, msg.ttl || 60000),
      };
      toast(`Đã gửi lời xin làm chủ tới ${msg.to}, chờ duyệt…`, "info");
      paintSync();
    } else if (msg.type === "answer") {
      if (pendingReq?.reqId === msg.reqId) {
        clearTimeout(pendingReq.timer);
        pendingReq = null;
      }
      toast(msg.ok ? `${msg.by} đã đồng ý — bạn đang làm chủ sync view.` : msg.reason || `${msg.by} đã từ chối lời xin làm chủ.`, msg.ok ? "ok" : "info");
      paintSync();
    } else if (msg.type === "error" && msg.note) {
      onNoteError(msg.item, msg.message);
    } else if (msg.type === "error") {
      if (msg.item && pendingSet.has(msg.item)) revertStatus(msg.item, stOf(msg.item), msg.message);
      else toast(msg.message);
    } else if (msg.type === "set" && pendingSet.has(msg.item) && stOf(msg.item) === msg.status) {
      clearTimeout(pendingSet.get(msg.item).timer); // xác nhận lần đổi của chính mình
      pendingSet.delete(msg.item);
    } else if (msg.type === "set" && stOf(msg.item) !== msg.status) {
      clearTimeout(pendingSet.get(msg.item)?.timer); // người khác đổi sau mình → theo server
      pendingSet.delete(msg.item);
      applyStatus(msg.item, msg.status);
      render();
      paintStatus(msg.item);
    }
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    clearInterval(pingTimer);
    setLive(false);
    schedulePoll(); // mất realtime → quay về hỏi 15 s
    wsTimer = setTimeout(connectLive, Math.min(30000, 1000 * 2 ** wsRetry++));
  };
};
// Điện thoại tắt màn hình thường cắt socket → mở lại tab là nối ngay, nhận snapshot mới.
document.addEventListener("visibilitychange", () => !document.hidden && probeLive());
window.addEventListener("online", probeLive);

// ---------------------------------------------------------------- sync view

const CID_KEY = "eagle-view-share.cid";
const NAME_KEY = "eagle-view-share.name";
const FOLLOW_KEY = `eagle-view-share.follow.${shareId}`;
// Mỗi tab một id (giữ qua reload để chủ reload không mất quyền).
const clientId =
  sessionStorage.getItem(CID_KEY) ||
  (() => {
    // getRandomValues thay cho randomUUID (Safari < 15.4 không có).
    const v = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
    sessionStorage.setItem(CID_KEY, v);
    return v;
  })();
let myName = localStorage.getItem(NAME_KEY) || "";
let sync = { leader: null, online: false, followers: 0, view: null };
let following = sessionStorage.getItem(FOLLOW_KEY) === "1";
let pendingReq = null;
let lastSent = "";
let sendTimer;

const amLeader = () => sync.leader?.id === clientId;
const wsSend = (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o));
// Tên không được trùng trong share: server trả helloOk (tên được nhận) hoặc nameTaken.
let shownName = ""; // tên server đang dùng cho mình (có thể là "Khách …")
let nameOk = false; // myName đã được server nhận
let helloWait = null; // resolve(true|false) khi đang chờ server xét tên vừa nhập
const sayHello = () => {
  nameOk = false;
  wsSend({ type: "hello", id: clientId, name: myName });
};
const onHelloOk = (name) => {
  shownName = name;
  nameOk = Boolean(myName) && name === myName.normalize("NFC");
  helloWait?.(nameOk);
  helloWait = null;
  // Chưa có tên (lần đầu vào share) → bắt nhập tên trước khi xem.
  if (!myName) openNameGate();
  if (!$("#sync-panel").hidden) renderPanel();
};
const onNameTaken = (name) => {
  if (helloWait) {
    helloWait(false);
    helloWait = null;
  } else {
    // Nối lại bằng tên đã lưu nhưng có người khác đang dùng → chọn tên khác.
    openNameGate({ error: `Tên “${name}” đang có người khác dùng trong share này. Chọn tên khác:` });
  }
  nameOk = false;
};
const setFollowing = (on) => {
  following = on;
  sessionStorage.setItem(FOLLOW_KEY, on ? "1" : "0");
};
// ---- bắt nhập tên: lần đầu vào share (chưa có tên lưu) phải nhập tên mới xem được.
let gateDone = null; // resolve(true|false) khi cổng nhập tên đóng

/** Mở cổng nhập tên. cancellable = cho phép Huỷ (đổi tên từ menu Sync view). → Promise<bool> */
const openNameGate = ({ cancellable = false, error = "" } = {}) => {
  const gate = $("#name-gate");
  if (!gate.hidden) {
    if (error) $("#name-err").textContent = error;
    return new Promise((r) => {
      const prev = gateDone;
      gateDone = (v) => (prev?.(v), r(v));
    });
  }
  gate.hidden = false;
  $("#name-cancel").hidden = !cancellable;
  $("#name-err").textContent = error;
  const input = $("#name-input");
  input.value = myName || "";
  setTimeout(() => input.focus(), 0);
  return new Promise((r) => (gateDone = r));
};
const closeNameGate = (ok) => {
  $("#name-gate").hidden = true;
  const done = gateDone;
  gateDone = null;
  done?.(ok);
};

$("#name-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("#name-input").value.normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!name) return;
  const btn = $("#name-form button[type=submit]");
  myName = name;
  localStorage.setItem(NAME_KEY, myName);
  // Mất kết nối realtime: nhận tạm, server xét trùng tên khi nối lại.
  if (ws?.readyState !== 1) return closeNameGate(true);
  btn.disabled = true;
  $("#name-err").textContent = "";
  const ok = await new Promise((resolve) => {
    helloWait = resolve;
    sayHello();
    setTimeout(() => helloWait === resolve && ((helloWait = null), resolve(true)), 8000);
  });
  btn.disabled = false;
  if (ok) return closeNameGate(true);
  $("#name-err").textContent = `Tên “${name}” đã có người dùng trong share này. Chọn tên khác.`;
  $("#name-input").select();
});
$("#name-cancel").addEventListener("click", () => closeNameGate(false));

const askName = () => openNameGate({ cancellable: true });
const ensureName = async () => nameOk || askName();

/** Ảnh đầu tiên còn thấy dưới header — người theo cuộn tới đúng ảnh đó. */
const topCell = () => {
  if (scrollY < 8) return { top: null };
  const hh = $("#top").getBoundingClientRect().bottom;
  const cells = $("#grid").children;
  let lo = 0, hi = cells.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cells[mid].getBoundingClientRect().bottom > hh + 4) hi = mid;
    else lo = mid + 1;
  }
  if (!cells[lo]) return { top: null };
  const rect = cells[lo].getBoundingClientRect();
  return { top: cells[lo].dataset.id, offset: Math.round((hh - rect.top) / rect.height * 1000) / 1000 };
};
const currentView = () => {
  const { f, i } = readHash();
  return {
    f,
    i: i || null,
    sort: $("#sort").value,
    deep: $("#deep").checked,
    stf: $("#stf").value,
    q: $("#search").value,
    tags: [...activeTags],
    ...(i ? { top: null } : topCell()),
    info: i ? !$("#lb-meta").hidden : false,
    z: i ? zoomState() : null,
  };
};
const sendView = (now = false) => {
  if (!M || !amLeader()) return;
  if (sendTimer && !now) return;
  clearTimeout(sendTimer);
  sendTimer = setTimeout(() => {
    sendTimer = null;
    if (!amLeader() || ws?.readyState !== 1) return;
    const view = currentView();
    const key = JSON.stringify(view);
    if (key === lastSent) return;
    lastSent = key;
    wsSend({ type: "view", view });
  }, now ? 0 : 50);
};
window.addEventListener("scroll", () => sendView(), { passive: true });

let viewFrame;
const applyView = (v) => {
  if (!M || !v) return;
  const stf = production() && ST_LABEL[v.stf] ? v.stf : "";
  const filtersChanged = $("#sort").value !== v.sort || $("#deep").checked !== Boolean(v.deep) ||
    $("#stf").value !== stf || $("#search").value !== (v.q || "") ||
    JSON.stringify([...activeTags]) !== JSON.stringify(v.tags || []);
  if (filtersChanged) {
    if (SORTS[v.sort]) $("#sort").value = v.sort;
    $("#deep").checked = Boolean(v.deep);
    $("#stf").value = stf;
    $("#search").value = v.q || "";
    activeTags.clear();
    for (const t of v.tags || []) activeTags.add(t);
  }
  const f = v.f && folderById.has(v.f) ? v.f : M.root.id;
  const i = v.i && M.items[v.i] ? v.i : null;
  // Chủ đang xem item/folder mà manifest của mình chưa có → tải manifest mới rồi áp lại.
  if ((v.i && !i) || (v.f && !folderById.has(v.f))) refetchForView();
  const cur = readHash();
  if (cur.f !== f || (cur.i || null) !== i) {
    lbPushed = false;
    writeHash({ f, i }, false);
  } else if (filtersChanged) render();
  cancelAnimationFrame(viewFrame);
  viewFrame = requestAnimationFrame(() => {
    if (!isFollowing()) return;
    if (!i) return anchorTop(v);
    if ($("#lb-stage").dataset.id !== i) return;
    if ($("#lb-meta").hidden === Boolean(v.info)) {
      $("#lb-meta").hidden = !v.info;
      refit();
    }
    applyLbZoom(v.z);
  });
};
const anchorTop = (v) => {
  const c = v.top && $(`#grid .cell[data-id="${CSS.escape(v.top)}"]`);
  const rect = c?.getBoundingClientRect();
  const offset = rect && Number.isFinite(v.offset) ? v.offset * rect.height : -6;
  const y = rect ? rect.top + scrollY - $("#top").offsetHeight + offset : 0;
  if (Math.abs(y - scrollY) > 2) scrollTo({ top: y });
};
let refetching = false;
const refetchForView = async () => {
  if (refetching) return;
  refetching = true;
  try {
    await poll();
  } finally {
    refetching = false;
  }
  const v = sync.view;
  if (following && !amLeader() && v && (!v.i || M.items[v.i]) && (!v.f || folderById.has(v.f))) applyView(v);
};
const isFollowing = () => following && !amLeader() && sync.leader;
// Ảnh trong lưới tải dần làm layout xê dịch / xoay màn hình → neo lại đúng ô chủ đang xem.
let anchorRaf = 0;
new ResizeObserver(() => {
  if (!isFollowing() || !sync.view || sync.view.i || !$("#lb").hidden) return;
  cancelAnimationFrame(anchorRaf);
  anchorRaf = requestAnimationFrame(() => {
    if (isFollowing() && sync.view && !sync.view.i) anchorTop(sync.view);
  });
}).observe($("#grid"));
window.addEventListener("resize", () => isFollowing() && sync.view?.i && requestAnimationFrame(() => applyLbZoom(sync.view.z)));

// ---- sync video: chủ gửi play/pause/tua/tốc độ (+ vị trí mỗi 2 s khi đang phát), người theo tự khớp.
const MEDIA_BEAT_MS = 2000;
let lastMedia = null; // { i, t, paused, rate, age, recv } — trạng thái mới nhất của chủ
const lbMedia = () => ($("#lb").hidden ? null : $("#lb-stage video, #lb-stage audio"));
const sendMedia = () => {
  const el = lbMedia();
  if (!el || !amLeader() || el.readyState < 1) return;
  const paused = el.paused || el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
  const t = el.currentTime + (paused ? 0 : oneWayMs * el.playbackRate / 1000);
  wsSend({ type: "media", media: { i: $("#lb-stage").dataset.id, t, paused, rate: el.playbackRate } });
};
setInterval(() => {
  const el = lbMedia();
  if (el && !el.paused) sendMedia();
}, MEDIA_BEAT_MS);
const bindMedia = (el) => {
  for (const ev of ["playing", "waiting", "pause", "seeked", "ratechange", "loadedmetadata"]) {
    el.addEventListener(ev, () => {
      if (el !== lbMedia()) return;
      sendMedia();
    });
  }
  // Người theo: video vừa tải (mở mới, đổi Nhẹ/Gốc, chuyển sang bản web) → khớp lại theo chủ.
  el.addEventListener("loadedmetadata", () => applyMedia(lastMedia));
  el.addEventListener("volumechange", paintFollowMedia);
  paintFollowMedia();
};
const onMedia = (m) => {
  if (!m) return;
  lastMedia = { ...m, recv: performance.now() };
  applyMedia(lastMedia);
};
const applyMedia = (m) => {
  const el = lbMedia();
  if (!m || !following || amLeader() || !el || $("#lb-stage").dataset.id !== m.i || el.readyState < 1) return;
  const rate = m.rate || 1;
  let t = m.t + (m.paused ? 0 : (((m.age || 0) + oneWayMs + performance.now() - m.recv) / 1000) * rate);
  const dur = el.duration;
  if (Number.isFinite(dur) && dur > 0) t = el.loop ? t % dur : Math.min(t, dur);
  if (Math.abs(el.currentTime - t) > (m.paused ? 0.04 : 0.32)) el.currentTime = t;
  if (el.playbackRate !== rate) el.playbackRate = rate;
  if (m.paused) {
    if (!el.paused) el.pause();
  } else if (el.paused) {
    el.play().catch(() => {
      if (el !== lbMedia() || !isFollowing() || lastMedia?.paused) return;
      // Trình duyệt chặn tự phát có tiếng → phát không tiếng, người xem bật tiếng sau.
      el.muted = true;
      el.play().then(
        () => toast("Đang phát theo chủ (tắt tiếng) — bấm 🔊 Bật tiếng.", "info"),
        () => toast("Bấm ▶ trên video để phát theo chủ.", "info"),
      );
    });
  }
};

const onSync = (s, extra) => {
  const was = sync;
  sync = { leader: s.leader || null, online: Boolean(s.online), followers: s.followers || 0, view: s.view || null, media: s.media || null };
  // Bản chụp trong sync (kèm age) luôn mới ít nhất bằng tin media trước nó.
  lastMedia = sync.leader && s.media ? { ...s.media, recv: performance.now() } : sync.leader?.id === was.leader?.id ? lastMedia : null;
  // Chủ cũ vừa chuyển quyền → tự theo chủ mới (server cũng đã đặt follow).
  if (extra.handover && was.leader?.id === clientId) setFollowing(true);
  if (!sync.leader || amLeader()) setFollowing(false);
  if (amLeader() && was.leader?.id !== clientId) {
    lastSent = "";
    sendView(true);
    sendMedia();
  }
  if (!amLeader()) for (const el of [...$("#sync-reqs").children]) el.remove();
  if (extra.ended && was.leader) toast(extra.ended, "info");
  else if (extra.handover && !amLeader() && was.leader?.id !== clientId) toast(`${extra.handover.from} đã chuyển quyền chủ cho ${extra.handover.to}.`, "info");
  if (following && sync.view && was.leader?.id !== sync.leader?.id) {
    applyView(sync.view);
    applyMedia(lastMedia);
  }
  paintSync();
};

const startFollow = () => {
  setFollowing(true);
  wsSend({ type: "follow", on: true });
  if (sync.view) applyView(sync.view);
  applyMedia(lastMedia);
  paintSync();
};
const stopFollow = () => {
  setFollowing(false);
  wsSend({ type: "follow", on: false });
  paintSync();
};

const paintSync = () => {
  const btn = $("#sync-btn");
  const L = sync.leader;
  let mode = "";
  let label = "Sync view";
  let short = "";
  if (L && amLeader()) {
    mode = "lead";
    label = `Đang dẫn view · ${sync.followers} người theo`;
    short = `Dẫn · ${sync.followers}`;
  } else if (L && following) {
    mode = "follow";
    label = `Đang theo ${L.name}${sync.online ? "" : " (mất kết nối)"}`;
    short = `Theo ${L.name}`;
  } else if (L) {
    mode = "avail";
    label = `Sync view · ${L.name} đang dẫn`;
  }
  btn.textContent = label;
  btn.dataset.mode = mode;
  $("#lb-sync").hidden = !short;
  $("#lb-sync").textContent = short;
  $("#lb-sync").dataset.mode = mode;
  const lock = mode === "follow";
  if (lock && !document.body.classList.contains("following")) {
    toast(`Đang theo view của ${L.name} — màn hình khoá theo chủ. Bấm nút "${short}" để thôi theo.`, "info");
  }
  document.body.classList.toggle("following", lock);
  paintFollowMedia();
  if (!$("#sync-panel").hidden) renderPanel();
};

// ---- khoá người theo: chỉ còn nút sync (thôi theo / xin làm chủ), ô nhập tên và nút bật tiếng.
// Chuột/chạm chặn bằng CSS (body.following); ở đây chặn phím, cuộn tay và nút điều khiển video.
const FOLLOW_FREE = "#sync-panel, #sync-btn, #lb-sync, #name-gate, #lb-unmute";
const isLocked = (e) => document.body.classList.contains("following") && !e.target?.closest?.(FOLLOW_FREE);
window.addEventListener(
  "keydown",
  (e) => {
    if (!isLocked(e) || e.key === "Tab") return;
    e.preventDefault();
    e.stopImmediatePropagation();
  },
  true,
);
for (const ev of ["wheel", "touchmove"]) {
  window.addEventListener(ev, (e) => isLocked(e) && e.cancelable && e.preventDefault(), { passive: false, capture: true });
}
// Nút Back/Forward của trình duyệt đổi hash → kéo lại về view của chủ.
window.addEventListener("hashchange", () => {
  if (document.body.classList.contains("following") && sync.view) {
    const { f, i } = readHash();
    if ((sync.view.i || null) !== (i || null) || (!sync.view.i && sync.view.f !== f)) setTimeout(() => applyView(sync.view), 0);
  }
});
const paintFollowMedia = () => {
  const lock = document.body.classList.contains("following");
  const el = $("#lb-stage video, #lb-stage audio");
  if (el) el.controls = !lock;
  $("#lb-unmute").hidden = !(lock && el && el.muted);
};
$("#lb-unmute").addEventListener("click", () => {
  const el = $("#lb-stage video, #lb-stage audio");
  if (el) el.muted = false;
  paintFollowMedia();
});

const renderPanel = () => {
  const L = sync.leader;
  const panel = $("#sync-panel");
  let html;
  if (L && amLeader()) {
    html = `<p>Bạn đang dẫn view. <b>${sync.followers}</b> người đang theo.</p>
      <button data-act="release" class="danger">Dừng sync</button>`;
  } else if (L && following) {
    html = `<p>Đang theo view của <b>${esc(L.name)}</b>${sync.online ? "" : " — đang mất kết nối"}.</p>
      ${pendingReq ? `<p class="muted">Đang chờ ${esc(L.name)} duyệt lời xin làm chủ…</p>` : '<button data-act="request">Xin làm chủ</button>'}
      <button data-act="unfollow">Thôi theo</button>`;
  } else if (L) {
    html = `<p><b>${esc(L.name)}</b> đang dẫn view.</p><button data-act="follow">Theo view</button>
      ${pendingReq ? "" : '<button data-act="request">Xin làm chủ</button>'}`;
  } else {
    html = `<p>Chưa ai dẫn view.</p><button data-act="lead">Làm chủ sync view</button>`;
  }
  const nm = nameOk ? myName : shownName ? `${shownName} (chưa đặt tên riêng)` : "chưa đặt";
  panel.innerHTML = `${html}<button data-act="name" class="link">Tên: ${esc(nm)} — đổi</button>`;
};

const openPanel = (anchor) => {
  const panel = $("#sync-panel");
  renderPanel();
  panel.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = panel.offsetWidth;
  panel.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  panel.style.top = `${r.bottom + 6}px`;
};
const closePanel = () => ($("#sync-panel").hidden = true);

const onSyncButton = async (e) => {
  const btn = e.currentTarget;
  if (!$("#sync-panel").hidden) return closePanel();
  if (!sync.leader) {
    // Người bấm đầu tiên làm chủ.
    if (await ensureName()) wsSend({ type: "lead" });
    return;
  }
  if (!amLeader() && !following) return startFollow(); // có chủ rồi → bấm là theo
  openPanel(btn);
};
$("#sync-btn").addEventListener("click", onSyncButton);
$("#lb-sync").addEventListener("click", onSyncButton);
$("#sync-panel").addEventListener("click", async (e) => {
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!act) return;
  if (act === "name") return (await askName()) && renderPanel();
  closePanel();
  if (act === "release") wsSend({ type: "release" });
  else if (act === "unfollow") stopFollow();
  else if (act === "follow") startFollow();
  else if (act === "lead") (await ensureName()) && wsSend({ type: "lead" });
  else if (act === "request" && (await ensureName())) wsSend({ type: "request" });
});
document.addEventListener("pointerdown", (e) => {
  const panel = $("#sync-panel");
  if (!panel.hidden && !panel.contains(e.target) && !e.target.closest("#sync-btn, #lb-sync")) closePanel();
});

/** Thẻ xin làm chủ trên máy chủ (nổi trên cả lightbox), tự gỡ khi hết hạn. */
const showRequest = (reqId, from, ttl = 60000) => {
  if ($(`#sync-reqs [data-req="${CSS.escape(reqId)}"]`)) return;
  const el = document.createElement("div");
  el.className = "sync-req";
  el.dataset.req = reqId;
  el.innerHTML = `<div><b>${esc(from.name)}</b> xin làm chủ sync view</div>
    <div class="row"><button data-ok="1">Đồng ý</button><button data-ok="0">Từ chối</button></div>`;
  $("#sync-reqs").append(el);
  navigator.vibrate?.(120);
  setTimeout(() => el.remove(), ttl);
};
$("#sync-reqs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-ok]");
  if (!b) return;
  const el = b.closest(".sync-req");
  wsSend({ type: "answer", reqId: el.dataset.req, ok: b.dataset.ok === "1" });
  el.remove();
});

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
  const initial = $("#initial-manifest");
  if (initial) {
    const m = JSON.parse(initial.textContent);
    initial.remove();
    return startViewer(m);
  }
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
  startViewer(await res.json());
};

const startViewer = (manifest) => {
  $("#lock").hidden = true;
  applyManifest(manifest);
  if (!myName) openNameGate();
  schedulePoll();
  connectLive();
};

// Tag status trong Eagle (plugin đồng bộ với status) — đã có hàng nút status riêng nên ẩn
// khỏi thanh tag / thông tin; status hiển thị lấy từ hub realtime.
const STATUS_TAGS = new Set(["Đã làm", "Tạm hoãn"]);

const applyManifest = (m) => {
  for (const it of Object.values(m.items || {})) if (Array.isArray(it.tags)) it.tags = it.tags.filter((t) => !STATUS_TAGS.has(t));
  const prev = M;
  M = m;
  $("#stbar").hidden = $("#lb-status").hidden = !production();
  if (!production()) {
    if (noteEditing) {
      if (cleanNote($("#lb-note-text").value) !== cleanNote(noteOf(noteEditing))) {
        toast("Đã tắt chế độ sản xuất. Bản nháp chưa được lưu.", "info");
      }
      closeNoteEditor();
    }
    editors.clear();
    myConflicts.clear();
    closeMenu();
    $("#stf").value = "";
    $("#lb-stamp").hidden = true;
    delete $("#lb-stage").dataset.st;
    for (const p of pendingSet.values()) clearTimeout(p.timer);
    pendingSet.clear();
  }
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
  const media = (it) => (it ? `${it.thumb}|${it.file}|${it.display}|${it.preview}` : "");
  if (sid && media(prev.items[sid]) !== media(M.items[sid])) delete stage.dataset.id;
  const { f, i } = readHash();
  if (i && !M.items[i]) {
    closeLightbox(false);
    writeHash({ f }, false);
  } else render();
  paintAllNotes();
};

// ---------------------------------------------------------------- live sync

// Plugin đồng bộ folder lên kho → kho báo Worker → WebSocket { type: "manifest" } → tải lại
// manifest (?want=<updatedAt> để Worker bỏ qua cache cũ). Vòng hỏi ?since (204 nếu chưa đổi)
// chỉ còn là dự phòng: 15 s khi mất realtime, 5 phút khi đang nối.
const POLL_OFFLINE_MS = 15000;
const POLL_ONLINE_MS = 300000;
let pollTimer;
let polling = false;
let wantAt = 0; // updatedAt mới nhất được báo qua WebSocket mà chưa tải

const schedulePoll = () => {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, ws?.readyState === 1 ? POLL_ONLINE_MS : POLL_OFFLINE_MS);
};

const poll = async () => {
  if (!M || polling) return;
  if (document.hidden) return schedulePoll();
  polling = true;
  const want = wantAt > Number(M.updatedAt || 0) ? wantAt : 0;
  try {
    const res = await fetch(`/api/view/${encodeURIComponent(shareId)}?since=${encodeURIComponent(M.updatedAt ?? "")}${want ? `&want=${want}` : ""}`, {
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
  // Có báo mới trong lúc đang tải → tải tiếp ngay.
  if (wantAt > Number(M.updatedAt || 0) && wantAt !== want) return poll();
  schedulePoll();
};

/** WebSocket báo manifest đổi. */
const onManifestNotice = (msg) => {
  if (msg.deleted) return location.reload(); // ngừng share → trang báo "không tồn tại"
  const at = Number(msg.updatedAt) || 0;
  if (!M || at <= Number(M.updatedAt || 0)) return;
  wantAt = Math.max(wantAt, at);
  poll();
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
    if (production() && p.stf && ST_LABEL[p.stf]) $("#stf").value = p.stf;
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

$("#stbar").addEventListener("click", (e) => {
  const b = e.target.closest("[data-v]");
  if (!b) return;
  // Bấm lại nút đang chọn → về "Tất cả".
  $("#stf").value = $("#stf").value === b.dataset.v ? "" : b.dataset.v;
  $("#stf").dispatchEvent(new Event("change"));
});
$("#tagbar").addEventListener("click", (e) => {
  if (e.target.closest("[data-more]")) {
    tagsExpanded = !tagsExpanded;
    return render();
  }
  if (e.target.closest("[data-clear]")) {
    activeTags.clear();
    return render();
  }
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
  sendView(true);
});
$("#lb-stage").addEventListener("click", (e) => {
  const img = e.target.closest("img.zoomable");
  if (!img) {
    if (e.target === $("#lb-stage")) closeLightbox();
    return;
  }
  if (dragged) return (dragged = false); // vừa kéo/chụm, không phải bấm
  if (pz.k > 1.001) return pzReset();
  // Phóng tới kích thước gốc (tối thiểu 2×) quanh điểm bấm.
  const natural = (Number(img.dataset.w) || img.naturalWidth) / img.clientWidth;
  pzZoomAt(Math.max(2, natural), e.clientX, e.clientY);
});

document.addEventListener("keydown", (e) => {
  if (e.target.closest?.("#lb-note-form")) {
    // Đang gõ ghi chú: phím tắt lightbox tắt; Esc huỷ, Ctrl/⌘+Enter lưu.
    if (e.key === "Escape") (e.preventDefault(), closeNoteEditor());
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) (e.preventDefault(), commitNote());
    return;
  }
  if (e.key === "Escape" && !menu.hidden) return closeMenu();
  if ($("#lb").hidden) {
    if (e.key === "/" && !e.target.closest?.("input, textarea")) (e.preventDefault(), $("#search").focus());
    return;
  }
  if (e.key === "Escape") closeLightbox();
  else if (e.key === "ArrowRight") step(1);
  else if (e.key === "ArrowLeft") step(-1);
  else if (production() && ["1", "2", "3"].includes(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const id = $("#lb-stage").dataset.id;
    if (id) setStatus(id, ["todo", "done", "hold"][Number(e.key) - 1]);
  } else if (e.key === "o" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    toggleOriginal();
  } else if (e.key === "n" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    openNoteEditor();
  } else if (e.key === "i") {
    $("#lb-meta").hidden = !$("#lb-meta").hidden;
    refit();
    sendView(true);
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
