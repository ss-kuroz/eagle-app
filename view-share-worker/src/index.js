/**
 * eagle-view-share — Worker công khai cho View Share. File + manifest nằm trên server
 * server (view-share-store); Worker đọc qua Workers VPC service binding STORE (tunnel
 * "<tunnel>" → 127.0.0.1:8791). Upload/quản lý KHÔNG đi qua đây: plugin Eagle nói
 * thẳng với kho qua Tailscale.
 *
 * Public:
 *   GET  /s/:id                 — trang xem (public/viewer.html + OG meta)
 *   GET  /api/view/:id[?since=] — manifest đã bỏ trường bí mật (401 nếu cần mật khẩu,
 *                                 204 nếu updatedAt === since)
 *   POST /api/view/:id/unlock   — { password } → cookie vs_<id>
 *   GET  /f/:id/<key>[?dl=1]    — file (Range, ETag; ?dl=1 = tải về với tên gốc)
 *   GET  /api/view/:id/status   — { statuses: { itemId: "done"|"hold" } } (status quay/chụp)
 *   POST /api/view/:id/status   — { item, status: "todo"|"done"|"hold" } → broadcast realtime
 *   GET  /api/view/:id/live     — WebSocket: snapshot + mọi lần đổi status (DO StatusRoom)
 *   Ai xem được share (đã mở khoá nếu có mật khẩu) thì đổi được status.
 *   GET  /api/view/:id?since=&want=<updatedAt> — want: manifest cache cũ hơn thì đọc thẳng kho
 *
 * Kho gọi (Bearer ADMIN_TOKEN):
 *   POST /api/notify/:id        — { updatedAt } | { deleted: true }: manifest vừa đổi → xoá cache
 *                                 manifest + WebSocket { type: "manifest", … } cho viewer đang mở
 *
 * Cache: share không mật khẩu → Cache API (caches.default) theo URL chuẩn, immutable
 * (key có version). Mọi request vẫn đọc manifest trước (cache isolate + colo, ≤ 5 s) và
 * chỉ phục vụ key manifest còn tham chiếu — share đã ngừng / item đã bỏ không bao giờ
 * được trả từ cache. Range miss → chuyển thẳng range cho kho + làm ấm cache nền.
 *
 * Secret ADMIN_TOKEN = EAGLE_VIEW_SHARE_TOKEN: bearer gọi kho + khoá HMAC cookie.
 * Mật khẩu: PBKDF2-SHA256 (kho băm, Worker kiểm); cookie = HMAC(ADMIN_TOKEN, id:hash).
 * Dev local: STORE_URL (vd http://127.0.0.1:8791) trong .dev.vars thay cho binding.
 */

import { StatusRoom, STATUSES } from "./status-room.js";

export { StatusRoom };

const SHARE_ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const FILE_KEY_RE = /^i\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_.-]{1,64}\/(thumb|file|preview)\.[a-z0-9]{1,10}$/;
const STORE_ORIGIN = "http://127.0.0.1:8791";
// Manifest: isolate 2 s + Cache API colo 3 s → đổi/ngừng share có hiệu lực sau ≤ 5 s.
const ISOLATE_TTL_MS = 2000;
const COLO_TTL_S = 3;
const CACHE_MAX_BYTES = 200 * 1024 * 1024; // object lớn hơn không đưa vào edge cache
const NO_SANDBOX = new Set(["pdf"]);

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

const fail = (status, error) => json({ error }, status);

class StoreDown extends Error {}

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));

const safeEqual = (a, b) => {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
};

const verifyPassword = async (password, stored) => {
  const [, iter, salt, hash] = String(stored).split("$");
  if (!salt || !hash) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: fromHex(salt), iterations: Number(iter) }, key, 256);
  return safeEqual(toHex(bits), hash);
};

const hmac = async (secret, data) => {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
};

const cookieName = (id) => `vs_${id.replace(/[^A-Za-z0-9]/g, "")}`;

const readCookie = (req, name) => {
  const raw = req.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
};

// ---------------------------------------------------------------- kho trên server

const storeFetch = async (env, path, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${env.ADMIN_TOKEN}`);
  try {
    if (env.STORE_URL) return await fetch(env.STORE_URL.replace(/\/+$/, "") + path, { ...init, headers });
    return await env.STORE.fetch(STORE_ORIGIN + path, { ...init, headers });
  } catch (err) {
    throw new StoreDown(String(err?.message || err));
  }
};

const manifestCache = new Map(); // id → { m, at }

/**
 * Manifest: cache trong isolate, rồi Cache API của colo (dùng chung giữa các isolate),
 * cộng lại ≤ 5 s; hết hạn mới hỏi kho qua VPC (~120–340 ms). fresh: bỏ qua cả hai cache
 * (viewer vừa được báo manifest mới qua WebSocket, cache colo có thể còn bản cũ).
 */
const manifestKey = (id) => new Request(`https://manifest.internal/${encodeURIComponent(id)}`);

const loadManifest = async (env, id, { fresh = false } = {}) => {
  const hit = manifestCache.get(id);
  if (!fresh && hit && Date.now() - hit.at < ISOLATE_TTL_MS) return hit.m;
  const ckey = manifestKey(id);
  const cached = fresh ? null : await caches.default.match(ckey).catch(() => null);
  let m;
  if (cached) {
    m = cached.status === 404 ? null : await cached.json();
  } else {
    const res = await storeFetch(env, `/internal/manifest/${encodeURIComponent(id)}`);
    // 401 (token Worker ≠ token kho) hay 5xx đều là lỗi cấu hình/kho, không phải "share không có".
    if (res.status !== 200 && res.status !== 404) throw new StoreDown(`kho trả HTTP ${res.status}`);
    const text = res.status === 404 ? "null" : await res.text();
    m = JSON.parse(text);
    await caches.default
      .put(ckey, new Response(text, { status: res.status === 404 ? 404 : 200, headers: { "cache-control": `max-age=${COLO_TTL_S}` } }))
      .catch(() => {});
  }
  manifestCache.set(id, { m, at: Date.now() });
  if (manifestCache.size > 500) manifestCache.delete(manifestCache.keys().next().value);
  return m;
};

const referencedKeys = (m) => {
  const keys = new Set();
  for (const it of Object.values(m.items || {})) for (const k of [it.thumb, it.file, it.preview]) if (k) keys.add(k);
  return keys;
};

const publicManifest = (m) => {
  const { passwordHash, source, ...rest } = m;
  return { ...rest, hasPassword: Boolean(passwordHash) };
};

const isUnlocked = async (req, env, id, m) => {
  if (!m.passwordHash) return true;
  const got = readCookie(req, cookieName(id));
  return Boolean(got) && safeEqual(got, await hmac(env.ADMIN_TOKEN, `${id}:${m.passwordHash}`));
};

// ---------------------------------------------------------------- file

const COPY_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"];

const decorate = (res, { key, m, dl }) => {
  const headers = new Headers();
  for (const h of COPY_HEADERS) if (res.headers.has(h)) headers.set(h, res.headers.get(h));
  headers.set("accept-ranges", "bytes");
  headers.set("x-content-type-options", "nosniff");
  // File người dùng (svg/html…) không được chạy script trên origin này.
  if (!NO_SANDBOX.has(key.split(".").pop())) headers.set("content-security-policy", "sandbox");
  headers.set("cache-control", m.passwordHash ? "private, max-age=86400" : "public, max-age=31536000, immutable");
  if (dl) {
    const it = m.items?.[key.split("/")[1]];
    const ext = key.endsWith("/preview.mp4") ? "mp4" : it?.ext;
    const name = it ? `${it.name}.${ext}` : key.split("/").pop();
    const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    headers.set("content-disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  }
  return new Response(res.body, { status: res.status, headers });
};

const serveFile = async (req, env, ctx, id, key, url) => {
  if (!SHARE_ID_RE.test(id) || !FILE_KEY_RE.test(key)) return fail(404, "không có file");
  const t0 = Date.now();
  const m = await loadManifest(env, id);
  const tManifest = Date.now() - t0;
  if (!m || !referencedKeys(m).has(key)) return fail(404, "không có file");
  if (!(await isUnlocked(req, env, id, m))) return fail(401, "cần mật khẩu");

  const dl = url.searchParams.get("dl") === "1";
  const range = req.headers.get("range");
  const head = req.method === "HEAD";
  const cacheable = !m.passwordHash && !dl;
  const canonical = `${url.origin}/f/${id}/${key}`;
  const keyed = (r) => new Request(canonical, r ? { headers: { range: r } } : {});

  if (cacheable && !head) {
    const tc = Date.now();
    const hit = await caches.default.match(keyed(range));
    if (hit) {
      const res = decorate(hit, { key, m, dl });
      res.headers.set("x-vs-cache", "hit");
      res.headers.set("server-timing", `manifest;dur=${tManifest}, cache;dur=${Date.now() - tc}`);
      return res;
    }
  }

  const fwd = new Headers();
  if (range) fwd.set("range", range);
  const inm = req.headers.get("if-none-match");
  if (inm) fwd.set("if-none-match", inm);
  const path = `/internal/file/${encodeURIComponent(id)}/${key}`;
  const up = await storeFetch(env, path, { method: head ? "HEAD" : "GET", headers: fwd });
  if (up.status === 404) return fail(404, "không có file");
  if (![200, 206, 304, 416].includes(up.status)) throw new StoreDown(`kho trả HTTP ${up.status}`);
  const res = decorate(up, { key, m, dl });
  res.headers.set("x-vs-cache", cacheable ? "miss" : "bypass");
  res.headers.set("server-timing", `manifest;dur=${tManifest}, store;dur=${Date.now() - t0 - tManifest}`);

  if (cacheable && !head) {
    const size = Number((up.headers.get("content-range") || "").split("/")[1] || up.headers.get("content-length") || 0);
    if (up.status === 200 && size <= CACHE_MAX_BYTES) {
      ctx.waitUntil(caches.default.put(keyed(null), res.clone()).catch(() => {}));
    } else if (up.status === 206 && size && size <= CACHE_MAX_BYTES) {
      // Tua video: trả range ngay, kéo bản đầy đủ về cache ở nền cho lần sau.
      ctx.waitUntil(
        storeFetch(env, path)
          .then((full) => (full.status === 200 ? caches.default.put(keyed(null), decorate(full, { key, m, dl: false })) : null))
          .catch(() => {}),
      );
    }
  }
  return res;
};

// ---------------------------------------------------------------- trang xem

const escapeAttr = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const serveViewer = async (req, env, id, url) => {
  const page = await env.ASSETS.fetch(new Request(new URL("/viewer.html", url)));
  let m = null;
  let down = false;
  try {
    m = SHARE_ID_RE.test(id) ? await loadManifest(env, id) : null;
  } catch (err) {
    if (!(err instanceof StoreDown)) throw err;
    down = true; // trang vẫn mở; viewer.js sẽ hiện lỗi kho
  }
  const title = m ? m.title : down ? "View Share" : "Không tìm thấy share";
  const count = m ? Object.keys(m.items || {}).length : 0;
  const desc = m ? (m.passwordHash ? "Share có mật khẩu" : `${count} mục`) : down ? "" : "Link không còn tồn tại";
  let image = null;
  if (m && !m.passwordHash) {
    const first = Object.values(m.items || {}).find((it) => it.thumb);
    if (first) image = new URL(`/f/${id}/${first.thumb}`, url).href;
  }
  const meta = [
    `<meta property="og:title" content="${escapeAttr(title)}">`,
    `<meta property="og:description" content="${escapeAttr(desc)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:url" content="${escapeAttr(url.href)}">`,
    image ? `<meta property="og:image" content="${escapeAttr(image)}">` : "",
    `<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}">`,
  ].join("");
  return new HTMLRewriter()
    .on("title", { element: (el) => el.setInnerContent(title) })
    .on("head", { element: (el) => el.append(meta, { html: true }) })
    .transform(
      new Response(page.body, {
        status: m || down ? 200 : 404,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
      }),
    );
};

const handleView = async (req, env, parts) => {
  const id = parts[0];
  if (!SHARE_ID_RE.test(id || "")) return fail(404, "share không tồn tại");
  let m = await loadManifest(env, id);
  const want = Number(new URL(req.url).searchParams.get("want") || 0);
  if (want && m && Number(m.updatedAt) < want) m = await loadManifest(env, id, { fresh: true });
  if (!m) return fail(404, "share không tồn tại");

  if (parts[1] === "unlock" && req.method === "POST") {
    if (!m.passwordHash) return json({ ok: true });
    let password = "";
    try {
      ({ password } = await req.json());
    } catch {
      return fail(400, "body phải là JSON { password }");
    }
    if (!(await verifyPassword(String(password || ""), m.passwordHash))) return fail(403, "sai mật khẩu");
    const value = await hmac(env.ADMIN_TOKEN, `${id}:${m.passwordHash}`);
    return json({ ok: true }, 200, {
      "set-cookie": `${cookieName(id)}=${value}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`,
    });
  }

  if (parts[1] === "status" || parts[1] === "live") {
    if (!(await isUnlocked(req, env, id, m))) return fail(401, "cần mật khẩu");
    const room = env.STATUS.get(env.STATUS.idFromName(id));
    if (parts[1] === "live") {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return fail(426, "cần WebSocket");
      return room.fetch(req);
    }
    if (req.method === "GET") return json({ statuses: await room.snapshot() });
    if (req.method === "POST") {
      // JSON bắt buộc → trang khác origin không gửi được (preflight CORS bị chặn).
      if (!(req.headers.get("content-type") || "").includes("application/json")) return fail(415, "body phải là JSON");
      let body;
      try {
        body = await req.json();
      } catch {
        return fail(400, "body phải là JSON { item, status }");
      }
      const item = String(body?.item || "");
      if (!STATUSES.includes(body?.status)) return fail(400, `status phải là ${STATUSES.join("/")}`);
      if (!m.items?.[item]) return fail(404, "không có item này trong share");
      return json(await room.set(item, body.status));
    }
    return fail(405, "method không hỗ trợ");
  }

  if (parts.length === 1 && req.method === "GET") {
    if (!(await isUnlocked(req, env, id, m))) return json({ locked: true, title: m.title, hasPassword: true }, 401);
    // Viewer poll live: ?since=<updatedAt> chưa đổi → 204, khỏi gửi lại cả manifest.
    const since = new URL(req.url).searchParams.get("since");
    if (since && since === String(m.updatedAt)) return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    return json(publicManifest(m));
  }
  return fail(404, "không có route này");
};

/** Kho báo manifest đổi (plugin vừa đồng bộ / ngừng share) → đẩy realtime cho viewer. */
const handleNotify = async (req, env, id) => {
  const auth = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
  if (!env.ADMIN_TOKEN || !safeEqual(auth, env.ADMIN_TOKEN)) return fail(401, "sai token");
  if (!SHARE_ID_RE.test(id || "")) return fail(404, "share không tồn tại");
  let body = {};
  try {
    body = await req.json();
  } catch {
    /* body rỗng = chỉ báo "có đổi" */
  }
  manifestCache.delete(id);
  await caches.default.delete(manifestKey(id)).catch(() => {});
  const info = body?.deleted ? { deleted: true } : { updatedAt: Number(body?.updatedAt) || Date.now() };
  await env.STATUS.get(env.STATUS.idFromName(id)).manifestChanged(info);
  return json({ ok: true });
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    try {
      if (parts[0] === "api" && parts[1] === "view") return await handleView(req, env, parts.slice(2));
      if (parts[0] === "api" && parts[1] === "notify" && parts.length === 3 && req.method === "POST") return await handleNotify(req, env, parts[2]);
      if (parts[0] === "f" && parts.length >= 3 && (req.method === "GET" || req.method === "HEAD")) {
        return await serveFile(req, env, ctx, parts[1], parts.slice(2).join("/"), url);
      }
      if (parts[0] === "s" && parts.length === 2 && req.method === "GET") return await serveViewer(req, env, parts[1], url);
      if (url.pathname === "/") return env.ASSETS.fetch(new Request(new URL("/index.html", url), req));
      return env.ASSETS.fetch(req);
    } catch (err) {
      if (err instanceof StoreDown) {
        console.error("store down:", err.message);
        return fail(503, "Kho trên server đang không truy cập được, thử lại sau ít phút.");
      }
      console.error(err);
      return fail(500, String(err?.message || err));
    }
  },
};
