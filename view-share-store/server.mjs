#!/usr/bin/env node
/**
 * server.mjs — eagle-view-share-store: kho file cho View Share trên server.
 *
 * Hai lớp truy cập, cùng một token (`Authorization: Bearer <TOKEN>` = EAGLE_VIEW_SHARE_TOKEN):
 *   - Plugin Eagle / CLI upload thẳng qua Tailscale (LAN ~300 Mbit/s, không qua Cloudflare):
 *       GET    /api/admin/ping                    → { ok, store: "server", maxPut: null, freeBytes }
 *       GET    /api/admin/shares                  → { shares (bytes, objects, orphan), totalBytes, freeBytes }
 *       GET    /api/admin/shares/:id              → manifest đầy đủ (404 nếu chưa có)
 *       PUT    /api/admin/shares/:id/files/<key>  → stream vào đĩa (không giới hạn kích thước)
 *       PUT    /api/admin/shares/:id/manifest     → ghi manifest (409 nếu thiếu file) + dọn file thừa
 *       POST   /api/admin/shares/:id/prune        → xoá file không được tham chiếu (không manifest = xoá hết)
 *       DELETE /api/admin/shares/:id              → ngừng share: xoá toàn bộ
 *   - Worker eagle-view-share đọc qua Workers VPC service (Cloudflare Tunnel → 127.0.0.1):
 *       GET      /internal/manifest/:id
 *       GET|HEAD /internal/file/:id/<key>         → Range/206/416, ETag/304, content-type theo đuôi
 *   - Realtime (status quay/chụp, Sync view, báo manifest đổi — lib/live.mjs), Worker chuyển
 *     thẳng WebSocket của viewer vào đây qua VPC (Upgrade: websocket):
 *       GET      /internal/live/:id                → WebSocket (share phải tồn tại)
 *       POST     /api/admin/shares/:id/live/import → { statuses } nhập status cũ (không ghi đè)
 *   - GET /health
 *
 * Ghi manifest / ngừng share xong thì hub realtime báo ngay { type: "manifest" } cho viewer
 * đang mở share đó (trong process, không qua Worker).
 *
 * Env: TOKEN (bắt buộc, ≥ 24 ký tự), STORE_ROOT (/var/lib/eagle-view-share), PORT (8791),
 *      HOSTS (danh sách bind, mặc định "127.0.0.1"; trên server thêm IP Tailscale),
 *      MIN_FREE_BYTES (5 GiB). Bind lỗi (vd. tailscale0 chưa lên) thì thử lại mỗi 10 s.
 */
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { createStore, HttpError, MANIFEST_VERSION, SHARE_ID_RE } from "./lib/store.mjs";
import { acceptWebSocket } from "./lib/ws.mjs";
import { createLive } from "./lib/live.mjs";

const MIME = {
  jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg", png: "image/png", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml", ico: "image/x-icon",
  apng: "image/apng", tif: "image/tiff", tiff: "image/tiff", heic: "image/heic",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg",
  mkv: "video/x-matroska", avi: "video/x-msvideo",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac",
  flac: "audio/flac", opus: "audio/opus", pdf: "application/pdf", txt: "text/plain; charset=utf-8",
};
const MAX_JSON = 64 * 1024 * 1024;

const json = (res, status, data) => {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
  res.end(body);
};

const readJson = async (req) => {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > MAX_JSON) throw new HttpError(413, "body quá lớn");
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body phải là JSON");
  }
};

const bearerOk = (req, token) => {
  const got = Buffer.from(String(req.headers.authorization || "").replace(/^Bearer /, ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
};

/** "bytes=a-b" | "bytes=a-" | "bytes=-n" → { start, end } hoặc null (multi-range: trả full). */
export const parseRange = (header, size) => {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const n = Math.min(Number(m[2]), size);
    return { start: size - n, end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size) return { unsatisfiable: true };
  return end >= start ? { start, end } : null;
};

const serveFile = async (store, req, res, id, key) => {
  const st = await store.stat(id, key);
  if (!st) throw new HttpError(404, "không có file");
  const etag = `"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
  const ext = key.split(".").pop();
  const headers = {
    "content-type": MIME[ext] || "application/octet-stream",
    "accept-ranges": "bytes",
    etag,
    "last-modified": st.mtime.toUTCString(),
  };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const range = parseRange(req.headers.range, st.size);
  if (range?.unsatisfiable) {
    res.writeHead(416, { "content-range": `bytes */${st.size}` });
    return res.end();
  }
  const { start, end } = range || { start: 0, end: st.size - 1 };
  const status = range ? 206 : 200;
  if (range) headers["content-range"] = `bytes ${start}-${end}/${st.size}`;
  headers["content-length"] = String(st.size ? end - start + 1 : 0);
  res.writeHead(status, headers);
  if (req.method === "HEAD" || st.size === 0) return res.end();
  const stream = createReadStream(store.filePath(id, key), { start, end });
  stream.on("error", () => res.destroy());
  req.on("close", () => stream.destroy());
  stream.pipe(res);
};

/** Upgrade → WebSocket realtime của một share (chỉ Worker gọi, cùng bearer token). */
export const createUpgradeHandler = ({ store, token, live }) => async (req, socket, head) => {
  const reject = (status, text) => socket.end(`HTTP/1.1 ${status} ${text}
Connection: close
Content-Length: 0

`);
  try {
    const parts = new URL(req.url, "http://store").pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "internal" || parts[1] !== "live" || parts.length !== 3) return reject(404, "Not Found");
    if (!bearerOk(req, token)) return reject(401, "Unauthorized");
    const id = parts[2];
    const manifest = SHARE_ID_RE.test(id) && await store.getManifest(id);
    if (!manifest) return reject(404, "Not Found");
    const conn = acceptWebSocket(req, socket, head);
    if (conn) await live.join(id, conn, manifest.options?.production === true);
  } catch (err) {
    console.error("upgrade:", err);
    socket.destroy();
  }
};

export const createHandler = ({ store, token, log = false, notify = () => {}, live = null }) => async (req, res) => {
  const url = new URL(req.url, "http://store");
  if (log && !url.pathname.startsWith("/internal/")) {
    // Log gọn các lệnh admin (không log /internal: Worker đọc rất nhiều; không bao giờ log token).
    const t0 = Date.now();
    // Bỏ các lần hỏi định kỳ của plugin thành công (danh sách share mỗi 15 s, ghi chú mỗi vài giây).
    const poll = req.method === "GET" && /^\/api\/admin\/(ping|shares|shares\/[^/]+\/(notes|eagle-sync))$/.test(url.pathname);
    res.on("finish", () => {
      if (poll && res.statusCode === 200) return;
      console.log(`${req.socket.remoteAddress} ${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - t0}ms`);
    });
  }
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  try {
    if (url.pathname === "/health" && req.method === "GET") {
      if (!bearerOk(req, token)) throw new HttpError(401, "unauthorized");
      return json(res, 200, { ok: true, freeBytes: await store.freeBytes() });
    }
    if (!bearerOk(req, token)) throw new HttpError(401, "sai hoặc thiếu token");

    if (parts[0] === "internal") {
      if (url.pathname === "/internal/catalog" && req.method === "GET") return json(res, 200, await store.catalog());
      if (parts[1] === "manifest" && parts.length === 3 && req.method === "GET") {
        const m = await store.getManifest(parts[2]);
        return m ? json(res, 200, m) : json(res, 404, { error: "share không tồn tại" });
      }
      if (parts[1] === "file" && parts.length >= 4 && (req.method === "GET" || req.method === "HEAD")) {
        return await serveFile(store, req, res, parts[2], parts.slice(3).join("/"));
      }
      throw new HttpError(404, "không có route này");
    }

    if (parts[0] !== "api" || parts[1] !== "admin") throw new HttpError(404, "không có route này");
    const p = parts.slice(2);
    if (p[0] === "ping" && req.method === "GET") {
      return json(res, 200, { ok: true, version: MANIFEST_VERSION, store: "server", maxPut: null, freeBytes: await store.freeBytes() });
    }
    if (p[0] !== "shares") throw new HttpError(404, "không có route này");
    if (p.length === 1 && req.method === "GET") return json(res, 200, await store.listShares());
    const id = p[1];
    if (p.length === 2 && req.method === "GET") {
      const m = await store.getManifest(id);
      return m ? json(res, 200, m) : json(res, 404, { error: "chưa có share này" });
    }
    if (p.length === 2 && req.method === "DELETE") {
      const deleted = await store.remove(id);
      notify(id, { deleted: true });
      return json(res, 200, { ok: true, deleted });
    }
    if (p[2] === "files" && req.method === "PUT") {
      const len = req.headers["content-length"] != null ? Number(req.headers["content-length"]) : null;
      const r = await store.putFile(id, p.slice(3).join("/"), req, len);
      return json(res, 200, { ok: true, ...r });
    }
    if (p[2] === "production" && p.length === 3 && req.method === "PUT") {
      const result = await store.setProduction(id, (await readJson(req))?.production);
      notify(id, { updatedAt: result.updatedAt, productionOnly: true });
      return json(res, 200, result);
    }
    if (p[2] === "manifest" && p.length === 3 && req.method === "PUT") {
      const r = await store.putManifest(id, await readJson(req));
      notify(id, { updatedAt: r.updatedAt });
      return json(res, 200, r);
    }
    if (p[2] === "live" && p[3] === "import" && p.length === 4 && req.method === "POST") {
      if (!live) throw new HttpError(404, "realtime chưa bật");
      const manifest = await store.getManifest(id);
      if (!manifest) throw new HttpError(404, "chưa có share này");
      if (manifest.options?.production !== true) throw new HttpError(403, "Folder chưa bật dùng cho sản xuất");
      return json(res, 200, { ok: true, imported: await live.importStatuses(id, (await readJson(req)).statuses) });
    }
    if (p[2] === "eagle-sync" && (p.length === 3 || p[3] === "ack")) {
      // Plugin Eagle hỏi một lần mỗi lượt: ghi chú + status sửa trên web chưa vào Eagle.
      if (!live) throw new HttpError(404, "realtime chưa bật");
      const manifest = await store.getManifest(id);
      if (!manifest) throw new HttpError(404, "chưa có share này");
      const production = manifest.options?.production === true;
      if (p.length === 3 && req.method === "GET") {
        return json(res, 200, { notes: await live.pendingNotes(id), statuses: production ? await live.pendingStatuses(id) : [] });
      }
      if (p.length === 4 && req.method === "POST") {
        const body = await readJson(req);
        return json(res, 200, { ok: true, notes: await live.ackNotes(id, body.notes), statuses: production ? await live.ackStatuses(id, body.statuses) : 0 });
      }
    }
    if (p[2] === "notes" && (p.length === 3 || p[3] === "ack")) {
      // Ghi chú sửa trên web → plugin Eagle lấy về ghi vào annotation rồi xác nhận.
      if (!live) throw new HttpError(404, "realtime chưa bật");
      if (!(await store.getManifest(id))) throw new HttpError(404, "chưa có share này");
      if (p.length === 3 && req.method === "GET") return json(res, 200, { notes: await live.pendingNotes(id) });
      if (p.length === 4 && req.method === "POST") return json(res, 200, { ok: true, acked: await live.ackNotes(id, (await readJson(req)).acks) });
    }
    if (p[2] === "prune" && p.length === 3 && req.method === "POST") return json(res, 200, { ok: true, deleted: await store.prune(id) });
    throw new HttpError(404, "không có route admin này");
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    if (res.headersSent) return res.destroy();
    // Body upload chưa đọc hết: bỏ phần còn lại rồi đóng kết nối, tránh client treo.
    if (!req.complete) res.setHeader("connection", "close");
    json(res, status, { error: err.message || String(err) });
  }
};

const listenWithRetry = (handler, host, port, onUpgrade) => {
  const server = createServer(handler);
  if (onUpgrade) server.on("upgrade", onUpgrade);
  server.requestTimeout = 0; // upload file lớn qua LAN có thể lâu
  server.headersTimeout = 60000;
  server.on("error", (err) => {
    console.error(`bind ${host}:${port} lỗi (${err.code}), thử lại sau 10 s`);
    setTimeout(() => server.listen(port, host), 10000);
  });
  server.listen(port, host, () => console.log(`eagle-view-share-store nghe ${host}:${port}`));
  return server;
};

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("server.mjs")) {
  const token = process.env.TOKEN || "";
  if (token.length < 24) {
    console.error("TOKEN (EAGLE_VIEW_SHARE_TOKEN) thiếu hoặc ngắn hơn 24 ký tự");
    process.exit(1);
  }
  const store = createStore(process.env.STORE_ROOT || "/var/lib/eagle-view-share", {
    minFreeBytes: Number(process.env.MIN_FREE_BYTES || 5 * 1024 ** 3),
  });
  const storeRoot = process.env.STORE_ROOT || "/var/lib/eagle-view-share";
  const live = createLive({ root: storeRoot, getManifest: (id) => store.getManifest(id) });
  const notify = (id, info) => live.manifestChanged(id, info);
  const handler = createHandler({ store, token, log: process.env.ACCESS_LOG !== "0", notify, live });
  const onUpgrade = createUpgradeHandler({ store, token, live });
  const port = Number(process.env.PORT || 8791);
  const servers = (process.env.HOSTS || "127.0.0.1").split(",").map((h) => h.trim()).filter(Boolean).map((h) => listenWithRetry(handler, h, port, onUpgrade));
  setInterval(() => store.cleanTmp().catch((e) => console.error(e)), 3600 * 1000).unref();
  const stop = () => {
    for (const s of servers) s.close();
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
