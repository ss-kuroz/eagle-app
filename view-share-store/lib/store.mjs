/**
 * store.mjs — lưu share View Share trên đĩa server (thay R2). Thuần Node, không dependency.
 *
 * Bố cục dưới ROOT:
 *   shares/<id>/manifest.json            manifest đầy đủ (passwordHash chỉ admin/Worker thấy)
 *   shares/<id>/i/<itemId>/<ver>/{thumb,file,preview,display}[-<ver>].<ext>
 *   tmp/                                 file đang upload (rename nguyên tử khi xong)
 *
 * Contract (mọi hàm async, ném HttpError(status, message)):
 *   createStore(root) → { listShares, getManifest, putFile(id,key,stream,len), putManifest(id,body),
 *                         prune(id), remove(id), stat(id,key), filePath(id,key), freeBytes() }
 * Key version theo dữ liệu nguồn nên nội dung một key không bao giờ đổi.
 */
import { createWriteStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pbkdf2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

export const SHARE_ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
export const FILE_KEY_RE = /^i\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_.-]{1,64}\/(thumb|file|preview|display)(-[a-z0-9]{1,8})?\.[a-z0-9]{1,10}$/;
const PBKDF2_ITER = 100000;
export const MANIFEST_VERSION = 1;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const pbkdf2Async = promisify(pbkdf2);

/** Cùng định dạng với Worker (WebCrypto PBKDF2-SHA256, 256 bit): pbkdf2$iter$salt$hash. */
export const hashPassword = async (password, saltHex) => {
  const salt = saltHex ? Buffer.from(saltHex, "hex") : randomBytes(16);
  const bits = await pbkdf2Async(Buffer.from(password, "utf8"), salt, PBKDF2_ITER, 32, "sha256");
  return `pbkdf2$${PBKDF2_ITER}$${salt.toString("hex")}$${bits.toString("hex")}`;
};

export const verifyPassword = async (password, stored) => {
  const [, , salt, hash] = String(stored).split("$");
  if (!salt || !hash) return false;
  const again = Buffer.from((await hashPassword(password, salt)).split("$")[3], "hex");
  const want = Buffer.from(hash, "hex");
  return again.length === want.length && timingSafeEqual(again, want);
};

const referencedKeys = (m) => {
  const keys = new Set();
  for (const it of Object.values(m.items || {})) for (const k of [it.thumb, it.file, it.display, it.preview]) if (k) keys.add(k);
  return keys;
};

export const validateManifest = (m) => {
  if (!m || typeof m !== "object") return "manifest phải là object";
  if (typeof m.title !== "string") return "thiếu title";
  if (!m.root || typeof m.root !== "object") return "thiếu root folder";
  if (!m.items || typeof m.items !== "object") return "thiếu items";
  for (const [itemId, it] of Object.entries(m.items)) {
    for (const k of [it.thumb, it.file, it.display, it.preview]) {
      if (k != null && !FILE_KEY_RE.test(k)) return `key không hợp lệ ở item ${itemId}: ${k}`;
    }
  }
  return null;
};

const exists = async (p) => {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
};

/** Mọi file dưới dir (đường dẫn tương đối, dấu "/"), kèm size/mtime. */
const walk = async (dir) => {
  let entries = [];
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const out = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const full = join(e.parentPath ?? e.path, e.name);
    const st = await stat(full);
    out.push({ rel: full.slice(dir.length + 1).replaceAll("\\", "/"), size: st.size, mtime: st.mtimeMs });
  }
  return out;
};

/** Xoá thư mục rỗng còn lại sau khi xoá file (bottom-up). */
const removeEmptyDirs = async (dir) => {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) if (e.isDirectory()) await removeEmptyDirs(join(dir, e.name));
  try {
    if (!(await readdir(dir)).length) await rmdir(dir);
  } catch {
    /* còn file / đang dùng */
  }
};

export const createStore = (root, { minFreeBytes = 5 * 1024 ** 3 } = {}) => {
  const sharesDir = join(root, "shares");
  const tmpDir = join(root, "tmp");
  const shareDir = (id) => {
    if (!SHARE_ID_RE.test(id || "")) throw new HttpError(400, "share id không hợp lệ");
    return join(sharesDir, id);
  };
  const manifestPath = (id) => join(shareDir(id), "manifest.json");
  const filePath = (id, key) => {
    if (!FILE_KEY_RE.test(key)) throw new HttpError(400, `key không hợp lệ: ${key}`);
    return join(shareDir(id), ...key.split("/"));
  };

  const getManifest = async (id) => {
    try {
      return JSON.parse(await readFile(manifestPath(id), "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  };

  const freeBytes = async () => {
    await mkdir(root, { recursive: true });
    const s = await statfs(root);
    return s.bavail * s.bsize;
  };

  let tmpSeq = 0;
  /** Ghi file từ stream: tmp → rename, kiểm content-length nếu có. */
  const putFile = async (id, key, stream, expectedLength) => {
    const dest = filePath(id, key);
    if ((await freeBytes()) < minFreeBytes) throw new HttpError(507, "đĩa server sắp đầy (< 5 GiB trống)");
    await mkdir(tmpDir, { recursive: true });
    const tmp = join(tmpDir, `${process.pid}-${Date.now()}-${tmpSeq++}.part`);
    try {
      await pipeline(stream, createWriteStream(tmp));
      const size = (await stat(tmp)).size;
      if (expectedLength != null && size !== expectedLength) throw new HttpError(400, `nhận ${size} byte, cần ${expectedLength}`);
      await mkdir(join(dest, ".."), { recursive: true });
      await rename(tmp, dest);
      return { key, size };
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  };

  const shareIds = async () => {
    let ids = [];
    try {
      ids = (await readdir(sharesDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    return ids.filter((id) => SHARE_ID_RE.test(id));
  };

  // Read only published manifests. The admin list also walks every media file for disk usage.
  const catalog = async () => {
    const shares = [];
    for (const id of await shareIds()) {
      const m = await getManifest(id);
      if (!m) continue;
      const items = Object.values(m.items || {});
      const thumbs = [];
      for (const item of items) {
        if (item.thumb) thumbs.push(item.thumb);
        if (thumbs.length === 4) break;
      }
      shares.push({ id, title: m.title, updatedAt: m.updatedAt, itemCount: items.length, passwordHash: m.passwordHash, thumbs });
    }
    return shares.sort((a, b) => b.updatedAt - a.updatedAt);
  };

  const listShares = async () => {
    const shares = [];
    for (const id of await shareIds()) {
      const files = await walk(join(sharesDir, id));
      const bytes = files.reduce((n, f) => n + f.size, 0);
      const m = await getManifest(id);
      if (!files.length) continue;
      shares.push(
        m
          ? {
              id,
              title: m.title,
              itemCount: Object.keys(m.items || {}).length,
              createdAt: m.createdAt,
              updatedAt: m.updatedAt,
              hasPassword: Boolean(m.passwordHash),
              source: m.source || null,
              options: m.options || null,
              bytes,
              objects: files.length,
              orphan: false,
            }
          : {
              id, title: null, itemCount: 0, updatedAt: Math.max(...files.map((f) => f.mtime)),
              bytes, objects: files.length, orphan: true,
            },
      );
    }
    shares.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return { shares, totalBytes: shares.reduce((n, s) => n + s.bytes, 0), freeBytes: await freeBytes() };
  };

  /** Xoá file không được manifest tham chiếu; không có manifest = xoá cả share. */
  const prune = async (id) => {
    const dir = shareDir(id);
    const m = await getManifest(id);
    if (!m) {
      const n = (await walk(dir)).length;
      await rm(dir, { recursive: true, force: true });
      return n;
    }
    const keep = referencedKeys(m);
    const stale = (await walk(join(dir, "i"))).map((f) => `i/${f.rel}`).filter((k) => !keep.has(k));
    for (const k of stale) await rm(join(dir, ...k.split("/")), { force: true });
    if (stale.length) await removeEmptyDirs(join(dir, "i"));
    return stale.length;
  };

  // A production toggle must not race with publishing or removing the same share.
  const writes = new Map();
  const serialize = fn => (id, ...args) => {
    const task = (writes.get(id) || Promise.resolve()).catch(() => {}).then(() => fn(id, ...args));
    writes.set(id, task);
    return task.finally(() => { if (writes.get(id) === task) writes.delete(id); });
  };
  const writeManifest = async (id, m) => {
    const tmp = `${manifestPath(id)}.tmp`;
    await writeFile(tmp, JSON.stringify(m), "utf8");
    await rename(tmp, manifestPath(id));
  };
  const setProduction = async (id, production) => {
    if (typeof production !== "boolean") throw new HttpError(400, "production phải là boolean");
    const m = await getManifest(id);
    if (!m) throw new HttpError(404, "chưa có share này");
    m.options = { ...m.options, production };
    m.updatedAt = Math.max(Date.now(), m.updatedAt + 1);
    await writeManifest(id, m);
    return { id, production, updatedAt: m.updatedAt };
  };

  const putManifest = async (id, body) => {
    const err = validateManifest(body);
    if (err) throw new HttpError(400, err);
    const prev = await getManifest(id);
    const now = Math.max(Date.now(), (prev?.updatedAt || 0) + 1);
    const { password, ...rest } = body;
    let passwordHash = prev?.passwordHash || null;
    if (password === null || password === "") passwordHash = null;
    else if (typeof password === "string") passwordHash = await hashPassword(password);
    const m = { ...rest, v: MANIFEST_VERSION, id, passwordHash, createdAt: prev?.createdAt || now, updatedAt: now };
    if (m.options?.production === undefined && prev?.options?.production === true) {
      m.options = { ...m.options, production: true };
    }
    const missing = [];
    for (const k of referencedKeys(m)) if (!(await exists(filePath(id, k)))) missing.push(k);
    if (missing.length) throw new HttpError(409, `còn ${missing.length} file chưa upload, vd ${missing[0]}`);
    await mkdir(shareDir(id), { recursive: true });
    await writeManifest(id, m);
    const pruned = await prune(id);
    return { ok: true, id, itemCount: Object.keys(m.items).length, pruned, updatedAt: now };
  };

  const remove = async (id) => {
    const dir = shareDir(id);
    const n = (await walk(dir)).length;
    await rm(dir, { recursive: true, force: true });
    return n;
  };

  const statFile = async (id, key) => {
    try {
      const st = await stat(filePath(id, key));
      return st.isFile() ? st : null;
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  };

  /** Dọn file tmp bỏ dở (upload bị ngắt) cũ hơn maxAgeMs. */
  const cleanTmp = async (maxAgeMs = 24 * 3600 * 1000) => {
    for (const f of await walk(tmpDir)) if (Date.now() - f.mtime > maxAgeMs) await rm(join(tmpDir, f.rel), { force: true });
  };

  return { catalog, listShares, getManifest, putFile, putManifest: serialize(putManifest),
    setProduction: serialize(setProduction), prune, remove: serialize(remove), stat: statFile, filePath, freeBytes, cleanTmp };
};
