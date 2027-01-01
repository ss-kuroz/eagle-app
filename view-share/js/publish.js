/**
 * publish.js — phần thuần Node của View Share: dựng manifest từ snapshot folder Eagle,
 * upload phần chênh lệch lên kho trên server (view-share-store, qua Tailscale),
 * rồi ghi manifest. Worker eagle-view-share đọc kho đó để phục vụ người xem.
 *
 * Contract:
 *   createApi({ baseUrl, publicUrl, token }) → client /api/admin/* của kho (node:http)
 *   newShareId() → id ngẫu nhiên 12 ký tự base64url (link khó đoán)
 *   folderShareId(token, folderId) → id cố định theo id folder Eagle (HMAC bằng token):
 *     ngừng share rồi share lại vẫn ra đúng link cũ; không phụ thuộc tên/đường dẫn.
 *     api.shareIdFor(folderId) là bản đã gắn token.
 *   buildManifest(snapshot, { originals }) → { manifest, uploads[] }
 *   publish({ api, shareId, snapshot, options, onProgress, signal }) → kết quả PUT manifest
 *
 * snapshot = {
 *   title, source: { folderId, folderName, library },
 *   root: { id, name, children: [...], items: [itemId] },
 *   items: [{ id, name, ext, width, height, size, tags, annotation, star, url,
 *             importedAt, modifiedAt, palettes, filePath, thumbnailPath }]
 * }
 *
 * Key version theo dữ liệu nguồn (file: modifiedAt+size, thumb: mtime+size của file
 * thumbnail) nên lần publish sau chỉ upload item đổi; kho tự xoá key không còn dùng.
 *
 * Video preview (options.previews = { ffmpeg, ffprobe, tmpDir }): video mà trình duyệt
 * không phát được (MJPEG/PNG/ProRes .mov…, hoặc khi không upload file gốc) được
 * transcode thành preview.mp4 H.264 ≤1280×720, faststart; kênh alpha được nhân sẵn
 * lên nền đen. Quyết định được nhớ theo version (`pvv`) nên lần sau không probe lại.
 * Không dùng dependency ngoài; CommonJS để chạy được cả trong Eagle lẫn `node`.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const CONCURRENCY = 4;
const RETRIES = 3;

const MIME = {
  jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg", png: "image/png", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml", ico: "image/x-icon",
  apng: "image/apng", tif: "image/tiff", tiff: "image/tiff", heic: "image/heic",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg",
  mkv: "video/x-matroska", avi: "video/x-msvideo",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac",
  flac: "audio/flac", opus: "audio/opus",
  pdf: "application/pdf", txt: "text/plain; charset=utf-8", json: "application/json",
  zip: "application/zip",
};
const IMAGE_EXTS = new Set(["jpg", "jpeg", "jfif", "png", "gif", "webp", "avif", "bmp", "svg", "ico", "apng"]);
const VIDEO_EXTS = new Set([
  "mp4", "mov", "m4v", "webm", "mkv", "avi", "wmv", "flv", "mpg", "mpeg", "ts", "mts", "m2ts", "3gp", "ogv", "mxf",
]);
// Chỉ coi là "phát được trên mọi trình duyệt" (Chrome, Firefox, Safari iPhone/iPad cũ):
// H.264 8-bit 4:2:0 + AAC/MP3 trong MP4. VP9/AV1/HEVC/ProRes, WebM, MOV… → tạo bản web.
const WEB_VIDEO_CONTAINERS = new Set(["mp4", "m4v"]);
const WEB_VIDEO_CODECS = new Set(["h264"]);
const WEB_AUDIO_CODECS = new Set(["aac", "mp3"]);
// Ảnh Chromium giải mã được để nén WebP (gif/svg/ico giữ nguyên: động / vector / quá nhỏ).
const ENCODABLE_EXTS = new Set(["jpg", "jpeg", "jfif", "png", "webp", "avif", "bmp"]);
// Video phát được trên web nhưng nặng hơn mức này thì vẫn tạo preview nhẹ để xem.
const HEAVY_VIDEO_EDGE = 1920;
const HEAVY_VIDEO_BPS = 8e6;
const PREVIEW_VERSION = "p3";

const mimeOf = (ext) => MIME[ext] || "application/octet-stream";

const safeExt = (ext) => String(ext || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10) || "bin";

const safeSeg = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);

const newShareId = () => crypto.randomBytes(9).toString("base64url");

/**
 * Id share cố định cho một folder Eagle. Chỉ dựa vào id folder (Eagle giữ nguyên khi
 * đổi tên/di chuyển folder hay library), HMAC bằng admin token nên người ngoài không
 * đoán được link từ id folder. 12 ký tự base64url như newShareId.
 */
const folderShareId = (token, folderId) => {
  if (!token) throw new Error("Thiếu admin token");
  if (!folderId) throw new Error("Thiếu id folder");
  return crypto.createHmac("sha256", String(token)).update(`eagle-folder:${folderId}`).digest("base64url").slice(0, 12);
};

const statOrNull = (p) => {
  try {
    const st = p ? fs.statSync(p) : null;
    return st && st.isFile() ? st : null;
  } catch {
    return null;
  }
};

const rgbHex = (rgb) =>
  Array.isArray(rgb) && rgb.length >= 3
    ? `#${rgb.slice(0, 3).map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`
    : null;

/** Dựng manifest + danh sách file cần có trên R2 (chưa so với bản cũ). */
/**
 * originals: upload file gốc; maxOriginalBytes > 0: file lớn hơn thì không upload gốc
 * (video vẫn có preview.mp4, ảnh vẫn có thumbnail).
 */
const buildManifest = (snapshot, { originals = true, maxOriginalBytes = 0 } = {}) => {
  const items = {};
  const uploads = [];
  const skipped = [];
  const videos = []; // ứng viên preview: { id, path, ext, ver }
  const images = []; // ứng viên nén WebP: { id, filePath, fileSize, fileVer, thumbPath, thumbSize, thumbVer }
  for (const it of snapshot.items) {
    const id = safeSeg(it.id);
    const ext = safeExt(it.ext);
    const fileSt = statOrNull(it.filePath);
    const thumbSt = statOrNull(it.thumbnailPath);
    const isImage = IMAGE_EXTS.has(ext);
    const wantFile = Boolean(originals && fileSt && (!maxOriginalBytes || fileSt.size <= maxOriginalBytes));

    let thumb = null;
    if (thumbSt) {
      const tExt = safeExt(path.extname(it.thumbnailPath).slice(1));
      thumb = `i/${id}/t${Math.round(thumbSt.mtimeMs)}-${thumbSt.size}/thumb.${tExt}`;
      uploads.push({ key: thumb, path: it.thumbnailPath, size: thumbSt.size, type: mimeOf(tExt) });
    } else if (isImage && fileSt && !wantFile) {
      // Ảnh nhỏ Eagle không tạo thumbnail: dùng chính file làm thumb.
      thumb = `i/${id}/v${it.modifiedAt || 0}-${fileSt.size}/thumb.${ext}`;
      uploads.push({ key: thumb, path: it.filePath, size: fileSt.size, type: mimeOf(ext) });
    }

    let file = null;
    if (wantFile) {
      file = `i/${id}/v${it.modifiedAt || 0}-${fileSt.size}/file.${ext}`;
      uploads.push({ key: file, path: it.filePath, size: fileSt.size, type: mimeOf(ext) });
    }
    const isVideo = VIDEO_EXTS.has(ext) && fileSt;
    if (!thumb && !file && !isVideo) {
      skipped.push(it.name);
      continue;
    }
    if (isVideo) videos.push({ id, path: it.filePath, ext, ver: `v${it.modifiedAt || 0}-${fileSt.size}` });
    const encodable = ENCODABLE_EXTS.has(ext) && fileSt;
    if (thumbSt || encodable) {
      images.push({
        id,
        filePath: encodable ? it.filePath : null,
        fileSize: encodable ? fileSt.size : 0,
        fileVer: encodable ? `v${it.modifiedAt || 0}-${fileSt.size}` : null,
        thumbPath: thumbSt ? it.thumbnailPath : null,
        thumbSize: thumbSt ? thumbSt.size : 0,
        thumbVer: thumbSt ? `t${Math.round(thumbSt.mtimeMs)}-${thumbSt.size}` : null,
      });
    }

    items[id] = {
      name: it.name,
      ext,
      w: it.width || 0,
      h: it.height || 0,
      size: fileSt ? fileSt.size : it.size || 0,
      tags: it.tags || [],
      annotation: it.annotation || "",
      star: it.star || 0,
      url: it.url || "",
      color: rgbHex(it.palettes?.[0]?.color),
      importedAt: it.importedAt || 0,
      modifiedAt: it.modifiedAt || 0,
      thumb,
      file,
      display: null,
      preview: null,
    };
  }

  const prune = (node) => ({
    id: safeSeg(node.id),
    name: node.name,
    items: (node.items || []).map(safeSeg).filter((x) => items[x]),
    children: (node.children || []).map(prune),
  });

  const manifest = {
    title: snapshot.title,
    source: snapshot.source || null,
    options: { originals, maxOriginalBytes },
    root: prune(snapshot.root),
    items,
  };
  // Trùng key (cùng file dùng cho cả thumb + file) chỉ upload một lần.
  const seen = new Set();
  const unique = uploads.filter((u) => !seen.has(u.key) && seen.add(u.key));
  return { manifest, uploads: unique, skipped, videos, images };
};

// ---------------------------------------------------------------- nén ảnh để xem trên web

/**
 * Ảnh: thumbnail lưới WebP (cạnh dài ≤ THUMB_EDGE) và bản xem lightbox WebP (cạnh dài ≤
 * DISPLAY_EDGE). Chỉ dùng bản nén khi nhẹ hơn nguồn ít nhất 20 %; file gốc giữ nguyên để
 * tải về / xem chất lượng gốc. Quyết định nhớ theo version nguồn (`ev`) nên lần publish
 * sau không nén lại.
 */
const THUMB_EDGE = 800;
const DISPLAY_EDGE = 2560;
const ENCODE_VERSION = "e2"; // e2: nén lại ảnh mà e1 lặng lẽ bỏ qua trên Eagle 4.0 (Chrome 108)
const makeImageVariants = async ({ images, manifest, uploads, prev, encode, tmpDir, signal, onProgress }) => {
  const warnings = [];
  const failed = [];
  const todo = [];
  for (const im of images) {
    const item = manifest.items[im.id];
    if (!item) continue;
    im.ev = `${ENCODE_VERSION}|${im.fileVer || ""}|${im.thumbVer || ""}|${item.file ? 1 : 0}`;
    const p = prev?.items?.[im.id];
    if (p && p.ev === im.ev) {
      item.thumb = p.thumb;
      item.display = p.display || null;
      item.ev = p.ev;
    } else todo.push(im);
  }
  if (!todo.length) return warnings;
  fs.mkdirSync(tmpDir, { recursive: true });
  const put = (key, buf) => {
    const out = path.join(tmpDir, key.replace(/[\/]/g, "_"));
    fs.writeFileSync(out, buf);
    uploads.push({ key, path: out, size: buf.length, type: "image/webp", temp: true });
  };
  let done = 0;
  for (const im of todo) {
    if (signal?.aborted) throw new Error("Đã huỷ");
    onProgress({ phase: "optimize", done, total: todo.length, current: im.id });
    const item = manifest.items[im.id];
    try {
      // Thumbnail lưới: từ thumbnail của Eagle (hoặc từ file khi Eagle không tạo thumbnail).
      const tSrc = im.thumbPath || im.filePath;
      const tSize = im.thumbPath ? im.thumbSize : im.fileSize;
      if (tSrc && tSize > 40 * 1024) {
        const r = await encode(tSrc, { maxEdge: THUMB_EDGE, quality: 0.8 });
        if (r && r.buf.length < tSize * 0.8) {
          const key = `i/${im.id}/${im.thumbVer || im.fileVer}/thumb-${ENCODE_VERSION}.webp`;
          put(key, r.buf);
          item.thumb = key;
        }
      }
      // Bản xem lightbox: ảnh to/nặng mới cần (ảnh nhỏ thì xem thẳng file gốc).
      const big = Math.max(item.w || 0, item.h || 0) > DISPLAY_EDGE;
      if (im.filePath && (big || im.fileSize > 350 * 1024 || !item.file)) {
        const r = await encode(im.filePath, { maxEdge: DISPLAY_EDGE, quality: 0.85 });
        if (r && (r.buf.length < im.fileSize * 0.8 || !item.file)) {
          const key = `i/${im.id}/${im.fileVer}/display-${ENCODE_VERSION}.webp`;
          put(key, r.buf);
          item.display = key;
        }
      }
      item.ev = im.ev; // chỉ ghi khi thành công → lỗi thì lần sync sau thử lại
    } catch (err) {
      if (signal?.aborted) throw err;
      failed.push(`${item.name}: ${err.message}`);
    }
    done++;
  }
  onProgress({ phase: "optimize", done, total: todo.length });
  if (failed.length) {
    warnings.push(`Không nén được ${failed.length} ảnh (web dùng file gốc, lần sync sau thử lại): ${failed.slice(0, 3).join("; ")}${failed.length > 3 ? "; …" : ""}`);
  }
  return warnings;
};

// ---------------------------------------------------------------- video preview

const run = (bin, args, signal) =>
  new Promise((resolve, reject) => {
    const { spawn } = require("node:child_process");
    const child = spawn(bin, args, { windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    const onAbort = () => child.kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", reject);
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) reject(new Error("Đã huỷ"));
      else if (code === 0) resolve(out);
      else reject(new Error(`${path.basename(bin)} exit ${code}: ${err.trim().split("\n").pop()}`));
    });
  });

const probeVideo = async (ffprobe, file, signal) => {
  const out = await run(ffprobe, [
    "-v", "error", "-show_entries", "stream=codec_type,codec_name,pix_fmt,width,height,bit_rate:format=bit_rate", "-of", "json", file,
  ], signal);
  const j = JSON.parse(out);
  // Bỏ qua ảnh bìa nhúng (mjpeg) nếu có luồng video thật.
  const v = (j.streams || []).find((s) => s.codec_type === "video" && s.codec_name !== "mjpeg") ||
    (j.streams || []).find((s) => s.codec_type === "video") || {};
  const a = (j.streams || []).find((s) => s.codec_type === "audio");
  return {
    codec: v.codec_name || "",
    audio: a ? a.codec_name || "?" : "",
    pixFmt: v.pix_fmt || "",
    hasVideo: Boolean(v.codec_name),
    edge: Math.max(Number(v.width) || 0, Number(v.height) || 0),
    bps: Number(v.bit_rate) || Number(j.format?.bit_rate) || 0,
  };
};

const hasAlpha = (pixFmt) => /^(yuva|rgba|bgra|argb|abgr|ya|gbrap|pal8)/.test(pixFmt);

const isWebPlayable = (ext, probe) =>
  WEB_VIDEO_CONTAINERS.has(ext) &&
  WEB_VIDEO_CODECS.has(probe.codec) &&
  /^yuvj?420p$/.test(probe.pixFmt) &&
  (!probe.audio || WEB_AUDIO_CODECS.has(probe.audio));

const transcodePreview = async (ffmpeg, input, output, alpha, signal) => {
  const vf = [
    alpha ? "format=rgba,premultiply=inplace=1" : null,
    // Cạnh dài ≤ 1920, cạnh ngắn ≤ 1080 (cả video dọc), không phóng to.
    "scale=w='if(gte(iw,ih),min(1920,iw),min(1080,iw))':h='if(gte(iw,ih),min(1080,ih),min(1920,ih))':force_original_aspect_ratio=decrease:force_divisible_by=2",
    "format=yuv420p",
  ].filter(Boolean).join(",");
  await run(ffmpeg, [
    "-hide_banner", "-v", "error", "-y", "-i", input,
    "-map", "0:v:0", "-map", "0:a:0?", "-vf", vf,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-profile:v", "high",
    "-c:a", "aac", "-b:a", "128k", "-ac", "2",
    "-map_metadata", "-1", "-write_tmcd", "0", "-movflags", "+faststart", output,
  ], signal);
};

/**
 * Gắn preview cho video trong manifest; thêm file preview mới vào uploads.
 * Trả về danh sách cảnh báo (video lỗi transcode — vẫn publish, không có preview).
 */
const makePreviews = async ({ videos, manifest, uploads, prev, bins, tmpDir, signal, onProgress }) => {
  const warnings = [];
  const todo = [];
  for (const v of videos) {
    const p = prev?.items?.[v.id];
    const item = manifest.items[v.id];
    if (!item) continue;
    const pvv = `${v.ver}|${item.file ? 1 : 0}|${PREVIEW_VERSION}`;
    // Đã quyết định cho đúng version này (và cùng việc có/không file gốc) → dùng lại. Đã có
    // preview (H.264, làm ở bất kỳ phiên bản quy tắc nào) cho đúng file này thì giữ.
    const base = `${v.ver}|${item.file ? 1 : 0}`;
    const same = (x) => x === base || String(x).startsWith(`${base}|`);
    if (p && (p.pvv === pvv || (p.preview && same(p.pvv)))) {
      item.preview = p.preview;
      item.pvv = pvv;
    } else todo.push(v);
  }
  fs.mkdirSync(tmpDir, { recursive: true });
  let done = 0;
  for (const v of todo) {
    if (signal?.aborted) throw new Error("Đã huỷ");
    onProgress({ phase: "preview", done, total: todo.length, current: v.id });
    const item = manifest.items[v.id];
    try {
      const probe = await probeVideo(bins.ffprobe, v.path, signal);
      const heavy = probe.edge > HEAVY_VIDEO_EDGE || probe.bps > HEAVY_VIDEO_BPS;
      if (probe.hasVideo && (heavy || !(item.file && isWebPlayable(v.ext, probe)))) {
        const out = path.join(tmpDir, `${v.id}-${v.ver}.mp4`);
        await transcodePreview(bins.ffmpeg, v.path, out, hasAlpha(probe.pixFmt), signal);
        const key = `i/${v.id}/${v.ver}/preview.mp4`;
        uploads.push({ key, path: out, size: fs.statSync(out).size, type: "video/mp4", temp: true });
        item.preview = key;
      }
      item.pvv = `${v.ver}|${item.file ? 1 : 0}|${PREVIEW_VERSION}`;
    } catch (err) {
      if (signal?.aborted) throw err;
      warnings.push(`${item.name}: ${err.message}`);
    }
    done++;
  }
  onProgress({ phase: "preview", done, total: todo.length });
  // Video không có thumb, không file gốc, không preview → bỏ khỏi manifest.
  for (const v of videos) {
    const it = manifest.items[v.id];
    if (it && !it.thumb && !it.file && !it.preview) delete manifest.items[v.id];
  }
  return warnings;
};

// ---------------------------------------------------------------- HTTP

/**
 * Gọi HTTP bằng node:http(s) (không dùng fetch): chạy giống nhau trong Eagle và Node,
 * không dính CORS, và upload được file nhiều GB bằng stream (fetch của Electron
 * renderer không nhận stream Node). body: Buffer | string | { path, size } | undefined.
 */
const httpCall = (method, url, { headers = {}, body, signal, onBytes } = {}) =>
  new Promise((resolve, reject) => {
    // Truyền options thuần (không truyền đối tượng URL): trong Eagle/Electron, URL toàn cục
    // là của Chromium, Node cũ của Electron không nhận ra nên lệch tham số →
    // ERR_INVALID_ARG_TYPE. Tự tách host/port/path bằng regex cho chắc.
    const m = /^(https?):\/\/([^/:?#[\]]+|\[[^\]]+\])(?::(\d+))?([^#]*)$/.exec(String(url));
    if (!m) return reject(new Error(`URL không hợp lệ: ${url}`));
    const [, scheme, host, port, path] = m;
    const lib = scheme === "https" ? require("node:https") : require("node:http");
    const h = { ...headers };
    if (Buffer.isBuffer(body) || typeof body === "string") h["content-length"] = Buffer.byteLength(body);
    else if (body?.path) h["content-length"] = body.size;
    else h["content-length"] = 0;
    const opts = { protocol: `${scheme}:`, hostname: host.replace(/^\[|\]$/g, ""), port: port ? Number(port) : undefined, path: path || "/", method, headers: h };
    const req = lib.request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    const onAbort = () => req.destroy(new Error("Đã huỷ"));
    req.on("error", reject);
    if (signal?.aborted) return onAbort();
    const connectTimer = setTimeout(() => {
      req.destroy(Object.assign(new Error("Quá thời gian kết nối kho"), { code: "ETIMEDOUT" }));
    }, 5000);
    req.once("socket", (socket) => {
      if (socket.connecting) socket.once("connect", () => clearTimeout(connectTimer));
      else clearTimeout(connectTimer);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => {
      clearTimeout(connectTimer);
      signal?.removeEventListener("abort", onAbort);
    });
    req.setTimeout(120000, () => req.destroy(new Error(`${method} ${path || "/"}: hết thời gian chờ (120 s không có dữ liệu)`)));
    if (body?.path) {
      const rs = fs.createReadStream(body.path);
      req.once("close", () => rs.destroy());
      if (onBytes) rs.on("data", (c) => onBytes(c.length));
      rs.on("error", (err) => req.destroy(err));
      rs.pipe(req);
    } else {
      req.end(body);
      if (onBytes && body) onBytes(Buffer.byteLength(body));
    }
  });

/**
 * Client admin. baseUrl = kho trên server qua Tailscale (vd http://<server-tailscale-ip>:8791);
 * publicUrl = Worker phục vụ người xem (link /s/<id>).
 */
const createApi = ({ baseUrl, publicUrl, token }) => {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const pub = String(publicUrl || "").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) throw new Error("Thiếu/sai địa chỉ kho (EAGLE_VIEW_SHARE_STORE_URL, dạng http://<server>:8791)");
  if (!/^https?:\/\//.test(pub)) throw new Error("Thiếu/sai địa chỉ Worker công khai (EAGLE_VIEW_SHARE_URL)");
  if (!token) throw new Error("Thiếu admin token");

  const call = async (method, p, { body, type, signal, okStatuses = [], onBytes } = {}) => {
    const headers = { authorization: `Bearer ${token}` };
    if (type) headers["content-type"] = type;
    const request = async () => {
      try {
        return await httpCall(method, base + p, { headers, body, signal, onBytes });
      } catch (err) {
        if (signal?.aborted) throw new Error("Đã huỷ");
        const networkError = /^(ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE)$/.test(err.code || "");
        const failure = new Error(networkError
          ? `Không kết nối được kho ${base} (${err.code}). Kiểm tra Tailscale và cổng kho, rồi thử kết nối lại.`
          : `Lỗi khi gọi kho ${base}: ${err.code ? `${err.code} ` : ""}${err.message}`);
        failure.retryable = networkError;
        throw failure;
      }
    };
    const res = method === "GET" ? await withRetry(request, signal, (err) => err.retryable) : await request();
    if (okStatuses.includes(res.status)) return { status: res.status, data: null };
    let data = null;
    try {
      data = res.text ? JSON.parse(res.text) : null;
    } catch {
      /* không phải JSON */
    }
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(`${method} ${p} → HTTP ${res.status}: ${data?.error || res.text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return { status: res.status, data };
  };

  const sp = (id) => `/api/admin/shares/${encodeURIComponent(id)}`;
  return {
    baseUrl: base,
    publicUrl: pub,
    shareIdFor: (folderId) => folderShareId(token, folderId),
    shareUrl: (id) => `${pub}/s/${encodeURIComponent(id)}`,
    ping: async (signal) => (await call("GET", "/api/admin/ping", { signal })).data,
    /** → { shares: [{ id, title, bytes, objects, orphan, … }], totalBytes, freeBytes } */
    list: async (signal) => (await call("GET", "/api/admin/shares", { signal })).data,
    get: async (id, signal) => (await call("GET", sp(id), { signal, okStatuses: [404] })).data,
    setProduction: async (id, production) =>
      (await call("PUT", `${sp(id)}/production`, { body: JSON.stringify({ production }), type: "application/json" })).data,
    remove: async (id, signal) => (await call("DELETE", sp(id), { signal })).data,
    /** Ghi chú sửa trên web chưa vào Eagle → [{ item, text, at }] (share không còn → []). */
    notes: async (id, signal) => (await call("GET", `${sp(id)}/notes`, { signal, okStatuses: [404] })).data?.notes || [],
    /** Ghi chú + status sửa trên web chưa vào Eagle → { notes: [...], statuses: [{ item, status, at }] }. */
    eagleSync: async (id, signal) =>
      (await call("GET", `${sp(id)}/eagle-sync`, { signal, okStatuses: [404] })).data || { notes: [], statuses: [] },
    /** body: { notes: [acks], statuses: [{ item, at, ok }] }. */
    ackEagleSync: async (id, body, signal) =>
      (await call("POST", `${sp(id)}/eagle-sync/ack`, { body: JSON.stringify(body), type: "application/json", signal })).data,
    /** acks: [{ item, at, ok }] — ok=false khi item không còn trong Eagle. */
    ackNotes: async (id, acks, signal) =>
      (await call("POST", `${sp(id)}/notes/ack`, { body: JSON.stringify({ acks }), type: "application/json", signal })).data,
    prune: async (id, signal) => (await call("POST", `${sp(id)}/prune`, { signal })).data,
    /** body: Buffer hoặc { path, size } (stream từ đĩa). */
    putFile: async (id, key, body, type, signal, onBytes) =>
      (await call("PUT", `${sp(id)}/files/${key}`, { body, type, signal, onBytes })).data,
    putManifest: async (id, manifest, signal) =>
      (await call("PUT", `${sp(id)}/manifest`, { body: JSON.stringify(manifest), type: "application/json", signal })).data,
  };
};

const withRetry = async (fn, signal, shouldRetry = (err) =>
  !err.status || err.status >= 500 || err.status === 408 || err.status === 429) => {
  let last;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    if (signal?.aborted) throw new Error("Đã huỷ");
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (signal?.aborted || !shouldRetry(err) || attempt === RETRIES - 1) throw err;
      await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
    }
  }
  throw last;
};

/** Upload một file bằng stream; thử lại thì trừ phần byte đã báo để progress không vượt 100 %. */
const uploadOne = async (api, shareId, u, signal, onBytes) => {
  let sent = 0;
  await withRetry(async () => {
    onBytes(-sent);
    sent = 0;
    await api.putFile(shareId, u.key, { path: u.path, size: u.size }, u.type, signal, (n) => {
      sent += n;
      onBytes(n);
    });
  }, signal);
};

/** Bỏ item không còn gì để xem và tham chiếu tới nó trong cây folder. */
const dropEmpty = (manifest) => {
  for (const [id, it] of Object.entries(manifest.items)) if (!it.thumb && !it.file && !it.preview) delete manifest.items[id];
  const walk = (n) => {
    n.items = n.items.filter((x) => manifest.items[x]);
    n.children.forEach(walk);
  };
  walk(manifest.root);
};

/**
 * Publish (tạo mới hoặc cập nhật) một share.
 * options: { originals, maxOriginalBytes, liveSync, password, previews } — password: chuỗi = đặt, "" = gỡ,
 *   undefined = giữ; previews: { ffmpeg, ffprobe, tmpDir } hoặc null = không tạo preview.
 * onProgress({ phase: scan|preview|upload|manifest, done, total, bytesDone, bytesTotal, current })
 *
 * Lỗi hoặc huỷ giữa chừng: dừng mọi upload song song rồi gọi /prune để R2 không giữ
 * file mồ côi — share mới thì xoá sạch, share cũ thì chỉ xoá file vừa upload thêm.
 * err.cleanedUp = số object đã dọn (hoặc null nếu dọn cũng lỗi).
 */
const publish = async ({ api, shareId, snapshot, options = {}, onProgress = () => {}, signal }) => {
  onProgress({ phase: "scan", done: 0, total: 0, bytesDone: 0, bytesTotal: 0 });
  const originals = options.originals !== false;
  const prev = await api.get(shareId, signal);
  const { manifest, uploads, skipped, videos, images } = buildManifest(snapshot, {
    originals,
    maxOriginalBytes: options.maxOriginalBytes || 0,
  });
  manifest.options.previews = Boolean(options.previews);
  manifest.options.liveSync = Boolean(options.liveSync);
  // Let the store preserve the latest toggle during background uploads.
  if (!prev || options.production !== undefined) manifest.options.production = options.production === true;

  // Một upload lỗi thì dừng các upload còn lại trước khi dọn R2.
  const inner = new AbortController();
  const stop = () => inner.abort();
  signal?.addEventListener("abort", stop, { once: true });
  let touched = false; // đã ghi gì lên R2 chưa

  try {
    let warnings = [];
    if (options.images?.encode && images.length) {
      warnings = await makeImageVariants({
        images, manifest, uploads, prev, encode: options.images.encode,
        tmpDir: options.images.tmpDir, signal: inner.signal, onProgress,
      });
    }
    if (options.previews && videos.length) {
      warnings = warnings.concat(await makePreviews({
        videos, manifest, uploads, prev, bins: options.previews,
        tmpDir: options.previews.tmpDir, signal: inner.signal, onProgress,
      }));
    }
    dropEmpty(manifest);

    const have = new Set();
    for (const it of Object.values(prev?.items || {})) for (const k of [it.thumb, it.file, it.display, it.preview]) if (k) have.add(k);
    const needed = new Set();
    for (const it of Object.values(manifest.items)) for (const k of [it.thumb, it.file, it.display, it.preview]) if (k) needed.add(k);
    const todo = uploads.filter((u) => needed.has(u.key) && !have.has(u.key));
    const bytesTotal = todo.reduce((s, u) => s + u.size, 0);
    let done = 0;
    let bytesDone = 0;
    const report = (current) =>
      onProgress({ phase: "upload", done, total: todo.length, bytesDone, bytesTotal, current });
    report(null);

    const queue = [...todo];
    let firstErr = null; // lỗi gốc; các upload song song sau đó chỉ là "aborted"
    const worker = async () => {
      while (queue.length) {
        if (inner.signal.aborted) throw new Error("Đã huỷ");
        const u = queue.shift();
        report(u.key);
        touched = true;
        try {
          await uploadOne(api, shareId, u, inner.signal, (n) => {
            bytesDone += n;
            report(u.key);
          });
        } catch (err) {
          firstErr ??= err;
          inner.abort();
          throw err;
        }
        done++;
        report(null);
      }
    };
    const results = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker));
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw signal?.aborted ? new Error("Đã huỷ") : firstErr || failed.reason;

    onProgress({ phase: "manifest", done, total: todo.length, bytesDone, bytesTotal });
    const body = { ...manifest };
    if (options.password !== undefined) body.password = options.password;
    touched = true;
    const res = await withRetry(() => api.putManifest(shareId, body, inner.signal), inner.signal);
    return {
      ...res,
      uploaded: todo.length,
      reused: needed.size - todo.length,
      bytes: bytesDone,
      skipped,
      warnings,
      url: api.shareUrl(shareId),
    };
  } catch (err) {
    if (touched) {
      try {
        err.cleanedUp = (await api.prune(shareId)).deleted;
      } catch {
        err.cleanedUp = null;
      }
    }
    throw err;
  } finally {
    signal?.removeEventListener("abort", stop);
    for (const u of uploads) if (u.temp) fs.rmSync(u.path, { force: true });
  }
};

module.exports = { buildManifest, createApi, newShareId, folderShareId, publish, mimeOf };
