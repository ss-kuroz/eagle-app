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
 *   GET  /api/view/:id?since=&want=<updatedAt> — want: manifest cache cũ hơn thì đọc thẳng kho
 *   GET  /api/view/:id/live     — WebSocket realtime (status quay/chụp, Sync view, báo manifest
 *                                 đổi). Worker chỉ kiểm quyền xem rồi chuyển thẳng socket tới hub
 *                                 trên kho (/internal/live/:id qua VPC): 1 request mỗi lần nối,
 *                                 mọi tin nhắn sau đó chạy trên kuro, không qua Worker.
 *
 * Cache: file → Cache API (caches.default), immutable (key có version); share có mật khẩu
 * kiểm cookie trước rồi mới đọc cache (key ở host nội bộ). Mọi request đọc manifest trước
 * và chỉ phục vụ key manifest còn tham chiếu. Manifest: TTL 5 s, làm mới nền trong giây cuối.
 * Chỉ chia sẻ dữ liệu đã đọc xong. Kho không truy cập được → dùng manifest cuối cùng đọc
 * được (≤ 7 ngày) để vẫn xem được ảnh đã có ở edge. Range miss → chuyển thẳng range cho kho
 * + làm ấm cache nền.
 *
 * Secret ADMIN_TOKEN = EAGLE_VIEW_SHARE_TOKEN: bearer gọi kho + khoá HMAC cookie.
 * Mật khẩu: PBKDF2-SHA256 (kho băm, Worker kiểm); cookie = HMAC(ADMIN_TOKEN, id:hash).
 * Dev local: STORE_URL (vd http://127.0.0.1:8791) trong .dev.vars thay cho binding.
 */

const SHARE_ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const FILE_KEY_RE = /^i\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_.-]{1,64}\/(thumb|file|preview|display)(-[a-z0-9]{1,8})?\.[a-z0-9]{1,10}$/;
const STORE_ORIGIN = "http://127.0.0.1:8791";
// Manifest: làm mới nền trong giây cuối của TTL. Hết 5 s thì chờ bản mới. Kho không
// truy cập được → dùng bản cuối cùng đọc được (giữ 7 ngày ở Cache API của colo).
const FRESH_MS = 5000;
const KEEP_S = 7 * 86400;
const DOWN_BACKOFF_MS = 10000; // kho vừa lỗi → khỏi thử lại ngay ở mỗi request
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

// Workers may cancel a request without running finally. Never share its Promise or
// Response with another request. A short-lived marker only hints when to recheck RAM.
const reading = new Map();
const READ_GRACE_MS = 350;
let storeDownAt = 0;

const remember = (id, m, at) => {
  manifestCache.set(id, { m, at });
  if (manifestCache.size > 500) manifestCache.delete(manifestCache.keys().next().value);
};

const fetchManifest = async (env, id, { fresh = false } = {}) => {
  const previous = manifestCache.get(id);
  const other = reading.get(id);
  if (!fresh && other) {
    for (const delay of [15, 30, 50, 65, 90, 100]) {
      const left = other.until - Date.now();
      if (left <= 0 || reading.get(id) !== other) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(delay, left)));
      const ready = manifestCache.get(id);
      if (ready && ready !== previous && Date.now() - ready.at < FRESH_MS) return ready.m;
    }
  }
  const ticket = { until: Date.now() + READ_GRACE_MS };
  if (reading.size >= 500) reading.delete(reading.keys().next().value);
  reading.set(id, ticket);
  try {
    let res;
    try {
      res = await storeFetch(env, `/internal/manifest/${encodeURIComponent(id)}`);
      // 401 (token Worker ≠ token kho) hay 5xx đều là lỗi cấu hình/kho, không phải "share không có".
      if (res.status !== 200 && res.status !== 404) throw new StoreDown(`kho trả HTTP ${res.status}`);
    } catch (err) {
      if (err instanceof StoreDown) storeDownAt = Date.now();
      throw err;
    }
    const text = res.status === 404 ? "null" : await res.text();
    const m = JSON.parse(text);
    // A newer request took over. Don't overwrite its cache with a late response.
    if (reading.get(id) !== ticket) {
      const latest = manifestCache.get(id);
      return latest && latest !== previous ? latest.m : m;
    }
    const at = Date.now();
    remember(id, m, at);
    await caches.default
      .put(manifestKey(id), new Response(text, { headers: { "cache-control": `max-age=${KEEP_S}`, "x-at": String(at) } }))
      .catch(() => {});
    return m;
  } finally {
    if (reading.get(id) === ticket) reading.delete(id);
  }
};

/**
 * fresh: bỏ qua cache (viewer vừa được báo manifest mới qua WebSocket). ctx: để làm mới nền.
 * Sau 5 s phải kiểm tra lại cả quyền xem lẫn danh sách file trước khi trả cache.
 */
const loadManifest = async (env, id, { fresh = false, ctx = null } = {}) => {
  if (fresh) return fetchManifest(env, id, { fresh: true });
  let hit = manifestCache.get(id);
  if (!hit || Date.now() - hit.at >= FRESH_MS) {
    const cached = await caches.default.match(manifestKey(id)).catch(() => null);
    const at = Number(cached?.headers.get("x-at")) || 0;
    if (cached && at > (hit?.at || 0)) {
      hit = { m: await cached.json(), at };
      remember(id, hit.m, at);
    }
  }
  const age = hit ? Date.now() - hit.at : Infinity;
  const downRecently = Date.now() - storeDownAt < DOWN_BACKOFF_MS;
  if (hit && (age < FRESH_MS || downRecently)) {
    if (ctx && age >= FRESH_MS - 1000 && !downRecently && !(reading.get(id)?.until > Date.now())) {
      ctx.waitUntil(fetchManifest(env, id, { fresh: true }).catch(() => {}));
    }
    return hit.m;
  }
  try {
    return await fetchManifest(env, id);
  } catch (err) {
    if (err instanceof StoreDown && hit) return hit.m; // kho sập: vẫn xem được những gì đã cache
    throw err;
  }
};

const manifestFiles = new WeakMap();
const referencedKeys = (m) => {
  if (manifestFiles.has(m)) return manifestFiles.get(m);
  const keys = new Set();
  for (const it of Object.values(m.items || {})) for (const k of [it.thumb, it.file, it.display, it.preview]) if (k) keys.add(k);
  manifestFiles.set(m, keys);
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

/** Bản đưa vào Cache API luôn public/immutable (key có version); header gửi trình duyệt do decorate quyết. */
const forCache = (res) => {
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "public, max-age=31536000, immutable");
  return out;
};

const warming = new Set();
const serveFile = async (req, env, ctx, id, key, url) => {
  if (!SHARE_ID_RE.test(id) || !FILE_KEY_RE.test(key)) return fail(404, "không có file");
  const t0 = Date.now();
  const m = await loadManifest(env, id, { ctx });
  const tManifest = Date.now() - t0;
  if (!m || !referencedKeys(m).has(key)) return fail(404, "không có file");
  if (!(await isUnlocked(req, env, id, m))) return fail(401, "cần mật khẩu");

  const dl = url.searchParams.get("dl") === "1";
  const range = req.headers.get("range");
  const head = req.method === "HEAD";
  // Share có mật khẩu cũng cache ở edge: cookie đã kiểm ở trên, key nằm ở host nội bộ nên
  // không request nào tới thẳng được; trình duyệt vẫn nhận cache-control private.
  const cacheable = !dl;
  const canonical = m.passwordHash ? `https://pw-files.internal/f/${id}/${key}` : `${url.origin}/f/${id}/${key}`;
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
    if ([200, 206].includes(up.status) && size > 0 && size <= CACHE_MAX_BYTES && !warming.has(canonical)) {
      warming.add(canonical);
      const fill = async () => {
        // A browser's bytes=0- already contains the whole video. Cache that stream as
        // a 200 response, leaving the original 206 and Content-Range for the player.
        const complete = up.headers.get("content-range") === 'bytes 0-' + (size - 1) + '/' + size;
        let full;
        if (up.status === 200 || complete) {
          full = new Response(res.clone().body, { headers: res.headers });
          full.headers.delete("content-range");
        } else {
          const file = await storeFetch(env, path);
          if (file.status !== 200) return;
          full = decorate(file, { key, m, dl: false });
        }
        await caches.default.put(keyed(null), forCache(full));
      };
      ctx.waitUntil(fill().catch(() => {}).finally(() => warming.delete(canonical)));
    }
  }
  return res;
};

// ---------------------------------------------------------------- trang xem

const escapeAttr = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const serveViewer = async (req, env, ctx, id, url) => {
  const pageRequest = env.ASSETS.fetch(new Request(new URL("/viewer.html", url)));
  let m = null;
  let down = false;
  try {
    m = SHARE_ID_RE.test(id) ? await loadManifest(env, id, { ctx }) : null;
  } catch (err) {
    if (!(err instanceof StoreDown)) throw err;
    down = true; // trang vẫn mở; viewer.js sẽ hiện lỗi kho
  }
  const title = m ? m.title : down ? "View Share" : "Không tìm thấy share";
  const count = m ? Object.keys(m.items || {}).length : 0;
  const desc = m ? (m.passwordHash ? "Share có mật khẩu" : `${count} mục`) : down ? "" : "Link không còn tồn tại";
  let image = null;
  const preloads = [];
  if (m && !m.passwordHash) {
    const items = Object.values(m.items || {});
    const first = items.find((it) => it.thumb);
    if (first) image = new URL(`/f/${id}/${first.thumb}`, url).href;
    // Start the default grid alongside viewer.js. Never speculate on originals or video.
    if (items.length <= 2000 && req.headers.get("save-data") !== "on") {
      const visible = m.root?.items?.length ? m.root.items.map(key => m.items[key]).filter(Boolean) : items;
      for (const it of visible.sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0)).slice(0, 4)) {
        if (it.thumb && FILE_KEY_RE.test(it.thumb) && it.thumb.split("/")[3].startsWith("thumb")) {
          preloads.push(`<link rel="preload" as="image" href="/f/${id}/${it.thumb}">`);
        }
      }
    }
  }
  const meta = [
    ...new Set(preloads),
    `<meta property="og:title" content="${escapeAttr(title)}">`,
    `<meta property="og:description" content="${escapeAttr(desc)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:url" content="${escapeAttr(url.href)}">`,
    image ? `<meta property="og:image" content="${escapeAttr(image)}">` : "",
    `<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}">`,
  ].join("");
  // Reuse the public manifest we just read. Keep locked shares on the cookie-checked API.
  const initial = m && !m.passwordHash ? JSON.stringify(publicManifest(m)) : "";
  const page = await pageRequest;
  return new HTMLRewriter()
    .on("body", { element(el) {
      if (initial && initial.length <= 512 * 1024) {
        el.append('<script id="initial-manifest" type="application/json">' +
          initial.replace(/</g, "\\u003c") + '</script>', { html: true });
      }
    } })
    .on("title", { element: (el) => el.setInnerContent(title) })
    .on("head", { element: (el) => el.append(meta, { html: true }) })
    .transform(
      new Response(page.body, {
        status: m || down ? 200 : 404,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
      }),
    );
};

const serveCatalog = async (req, env) => {
  const res = await storeFetch(env, "/internal/catalog");
  if (!res.ok) throw new StoreDown(`catalog HTTP ${res.status}`);
  const shares = [];
  for (const row of await res.json()) {
    const { id, title, itemCount, updatedAt } = row;
    if (!SHARE_ID_RE.test(id)) continue;
    if (!(await isUnlocked(req, env, id, row))) {
      shares.push({ id, title, locked: true });
      continue;
    }
    const thumbs = row.thumbs.filter(key => FILE_KEY_RE.test(key) && key.split("/")[3].startsWith("thumb"));
    shares.push({ id, title, itemCount, updatedAt, thumbs });
  }
  return json({ shares }, 200, { "x-robots-tag": "noindex, nofollow" });
};

const handleView = async (req, env, ctx, parts) => {
  const id = parts[0];
  if (!SHARE_ID_RE.test(id || "")) return fail(404, "share không tồn tại");
  let m = await loadManifest(env, id, { ctx });
  const want = Number(new URL(req.url).searchParams.get("want") || 0);
  if (want && m && Number(m.updatedAt) < want) m = await loadManifest(env, id, { fresh: true }).catch((err) => (err instanceof StoreDown ? m : Promise.reject(err)));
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

  if (parts[1] === "live" && req.method === "GET") {
    if (!(await isUnlocked(req, env, id, m))) return fail(401, "cần mật khẩu");
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return fail(426, "cần WebSocket");
    const up = await storeFetch(env, `/internal/live/${encodeURIComponent(id)}`, { headers: { upgrade: "websocket" } });
    if (up.status === 101 && up.webSocket) return up;
    if (up.status === 404) return fail(404, "share không tồn tại");
    throw new StoreDown(`kho không nhận WebSocket (HTTP ${up.status})`);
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

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    try {
      if (url.pathname === "/api/catalog" && req.method === "GET") return await serveCatalog(req, env);
      if (parts[0] === "api" && parts[1] === "view") return await handleView(req, env, ctx, parts.slice(2));
      if (parts[0] === "f" && parts.length >= 3 && (req.method === "GET" || req.method === "HEAD")) {
        return await serveFile(req, env, ctx, parts[1], parts.slice(2).join("/"), url);
      }
      if (parts[0] === "s" && parts.length === 2 && req.method === "GET") return await serveViewer(req, env, ctx, parts[1], url);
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
