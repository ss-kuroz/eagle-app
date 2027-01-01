/**
 * eagle-share.js — phần nối Eagle API ↔ publish.js, dùng chung cho hai plugin
 * (bản copy giống hệt; nguồn view-share/js, đồng bộ bằng scripts/sync-shared.mjs).
 *
 * Contract:
 *   libraryInfo(eagle) → { name, path }
 *   snapshotFolder(eagle, folderId, { subfolders, title }) → snapshot cho publish.js
 *   signature(snapshot) → chuỗi băm; đổi khi folder/item/metadata đổi (dùng cho live-sync)
 *   shareFolder({ eagle, pub, api, folderId, share, opts, bins, tmpBase, password, title,
 *                 onProgress, signal }) → kết quả publish (share = share cũ hoặc null)
 *   findShare(shares, eagle, folderId) → share của folder trong library hiện tại
 */
"use strict";

const path = require("node:path");
const crypto = require("node:crypto");
const { createImageEncoder } = require("./image-encode.js");

const VIDEO_EXTS = new Set(["mp4", "mov", "m4v", "webm", "mkv", "avi", "wmv", "flv", "mpg", "mpeg", "ts", "mts", "m2ts", "3gp", "ogv", "mxf"]);

// Nén ảnh WebP để xem trên web (null ngoài Eagle → publish dùng file gốc như trước).
let encoder;
const imageEncoder = () => (encoder === undefined ? (encoder = createImageEncoder()) : encoder);

const libraryInfo = (eagle) => ({ name: eagle.library?.name || null, path: eagle.library?.path || null });

/** So path library không phân biệt "\\" / "/", hoa thường, dấu "/" cuối (Windows). */
const samePath = (a, b) => {
  const n = (p) => String(p || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  return Boolean(a) && n(a) === n(b);
};

/** Share có thuộc library đang mở không (share cũ chưa có libraryPath: so theo tên). */
const sameLibrary = (source, eagle) => {
  const lib = libraryInfo(eagle);
  return source?.libraryPath ? samePath(source.libraryPath, lib.path) : source?.library === lib.name;
};

/** Map id → Folder trên toàn cây (getAll có thể chỉ trả cấp gốc kèm children). */
const allFolders = async (eagle) => {
  const map = new Map();
  const walk = (f) => {
    if (!f || map.has(f.id)) return;
    map.set(f.id, f);
    for (const c of f.children || []) walk(c);
  };
  for (const f of await eagle.folder.getAll()) walk(f);
  return map;
};

/** Item nằm trực tiếp trong folder (eagle.item.get có thể trả cả item folder con). */
const itemsIn = async (eagle, folderId) => {
  const list = await eagle.item.get({ folders: [folderId] });
  return list.filter((it) => !it.isDeleted && (!Array.isArray(it.folders) || it.folders.includes(folderId)));
};

const ITEM_FIELDS = [
  "id", "name", "ext", "width", "height", "size", "tags", "annotation", "star", "url",
  "importedAt", "modifiedAt", "palettes", "filePath", "thumbnailPath",
];

const snapshotFolder = async (eagle, folderId, { subfolders = true, title } = {}) => {
  const map = await allFolders(eagle);
  const top = map.get(folderId);
  if (!top) throw new Error("Không tìm thấy folder trong library hiện tại (đã xoá hoặc đang mở library khác?)");
  const items = new Map();
  const build = async (f) => {
    const own = await itemsIn(eagle, f.id);
    for (const it of own) items.set(it.id, it);
    const kids = subfolders ? (f.children || []).map((c) => map.get(c.id) || c) : [];
    return { id: f.id, name: f.name, items: own.map((it) => it.id), children: await Promise.all(kids.map(build)) };
  };
  const root = await build(top);
  const lib = libraryInfo(eagle);
  return {
    title: title || top.name,
    source: { folderId: top.id, folderName: top.name, library: lib.name, libraryPath: lib.path, subfolders },
    root,
    items: [...items.values()].map((it) => Object.fromEntries(ITEM_FIELDS.map((k) => [k, it[k]]))),
  };
};

/** Băm cây folder + metadata item; không gồm palettes/path (không ảnh hưởng trang xem). */
const signature = (snapshot) => {
  const tree = (n) => [n.id, n.name, n.items, n.children.map(tree)];
  const items = snapshot.items
    .map((it) => [it.id, it.name, it.ext, it.size, it.modifiedAt, it.tags, it.annotation, it.star, it.url, it.width, it.height])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return crypto.createHash("sha1").update(JSON.stringify([snapshot.title, tree(snapshot.root), items])).digest("hex");
};

const findShare = (shares, eagle, folderId) => {
  const lib = libraryInfo(eagle);
  return (
    shares.find(
      (s) =>
        !s.orphan &&
        s.source?.folderId === folderId &&
        sameLibrary(s.source, eagle),
    ) || null
  );
};

/** Tiêu đề theo tên folder trừ khi người dùng đã đặt tiêu đề riêng. */
const titleFor = (share, folderName, explicit) => {
  if (explicit) return explicit;
  if (share && share.title && share.title !== share.source?.folderName) return share.title;
  return folderName;
};

/**
 * Publish (mới hoặc cập nhật) một folder. opts = settings.publishOptions(...).
 * Cập nhật share có sẵn thì giữ tuỳ chọn của share đó trừ khi opts ghi đè rõ ràng.
 */
const shareFolder = async ({ eagle, pub, api, folderId, share, opts, bins, tmpBase, password, title, onProgress, signal }) => {
  const snapshot = await snapshotFolder(eagle, folderId, { subfolders: opts.subfolders });
  snapshot.title = titleFor(share, snapshot.source.folderName, title);
  if (!snapshot.items.length) throw new Error("Folder không có item nào");
  const tmpDir = path.join(tmpBase, String(Date.now()));
  // Bản video cho web luôn được tạo khi có FFmpeg (không phụ thuộc tuỳ chọn "previews" cũ):
  // video trình duyệt không phát được hoặc quá nặng → MP4 H.264 nhẹ.
  const previews = bins ? { ...bins, tmpDir } : null;
  const enc = imageEncoder();
  const images = enc ? { encode: enc, tmpDir } : null;
  const res = await pub.publish({
    api,
    // Share cũ giữ id của nó; share mới dùng id cố định theo folder → share lại ra đúng link cũ.
    shareId: share?.id || api.shareIdFor(folderId),
    snapshot,
    options: {
      originals: opts.originals,
      maxOriginalBytes: opts.maxOriginalBytes,
      liveSync: opts.liveSync,
      production: opts.production,
      previews,
      images,
      password,
    },
    onProgress,
    signal,
  });
  if (!bins) {
    const vids = snapshot.items.filter((it) => VIDEO_EXTS.has(String(it.ext || "").toLowerCase())).length;
    if (vids) {
      res.warnings = [...(res.warnings || []),
        `Không tìm thấy FFmpeg: ${vids} video chưa có bản cho web, có thể không phát được trên iPhone/iPad. Cài FFmpeg Dependency Plugin của Eagle.`];
    }
  }
  return { ...res, signature: signature(snapshot) };
};

/** Tuỳ chọn hiện tại của một share (để live-sync / cập nhật giữ nguyên). */
const optsOfShare = (share, fallback) => ({
  subfolders: share.source?.subfolders ?? fallback.subfolders,
  originals: share.options?.originals ?? fallback.originals,
  maxOriginalBytes: share.options?.maxOriginalBytes ?? fallback.maxOriginalBytes,
  wantPreviews: share.options?.previews ?? fallback.wantPreviews,
  liveSync: share.options?.liveSync ?? false,
});

module.exports = { libraryInfo, samePath, sameLibrary, allFolders, itemsIn, snapshotFolder, signature, findShare, titleFor, shareFolder, optsOfShare };
