#!/usr/bin/env node
/**
 * publish-library.mjs — publish một folder của Eagle library thẳng từ đĩa (không cần
 * mở Eagle), dùng chung js/publish.js với plugin. Hữu ích để test và để chạy từ CLI.
 *
 *   node scripts/publish-library.mjs --library D:\My.library --folder <id|tên>
 *     [--base https://…workers.dev] [--store http://<server>:8791] [--token …] [--share <id>]
 *     [--no-originals] [--no-subfolders] [--no-previews] [--live] [--password …] [--title …] [--list]
 *
 * Mặc định lấy từ biến môi trường hoặc .env ở thư mục cha: --token EAGLE_VIEW_SHARE_TOKEN,
 * --base EAGLE_VIEW_SHARE_URL (Worker công khai), --store EAGLE_VIEW_SHARE_STORE_URL (kho).
 * In JSON kết quả ra stdout; lỗi ra stderr, exit 1.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const pub = require(join(here, "..", "..", "view-share", "js", "publish.js"));
const { locateFfmpeg } = require(join(here, "..", "..", "view-share", "js", "ffmpeg-locate.js"));
const { findEnv } = require(join(here, "..", "..", "view-share", "js", "settings.js"));
const dotenv = findEnv(here) || {};

const { values: a } = parseArgs({
  options: {
    library: { type: "string" },
    folder: { type: "string" },
    base: { type: "string" },
    store: { type: "string" },
    token: { type: "string" },
    share: { type: "string" },
    password: { type: "string" },
    title: { type: "string" },
    "no-originals": { type: "boolean", default: false },
    "no-subfolders": { type: "boolean", default: false },
    "no-previews": { type: "boolean", default: false },
    live: { type: "boolean", default: false }, // bật Live sync (plugin View Share giữ đồng bộ khi Eagle mở library này)
    list: { type: "boolean", default: false },
  },
});

const die = (msg) => {
  console.error(msg);
  process.exit(1);
};

if (!a.library) die("thiếu --library");
const lib = JSON.parse(readFileSync(join(a.library, "metadata.json"), "utf8"));

const folders = new Map();
const walk = (f, depth = 0) => {
  folders.set(f.id, { ...f, depth });
  for (const c of f.children || []) walk(c, depth + 1);
};
for (const f of lib.folders || []) walk(f);

// Đọc metadata mọi item (bỏ item đã xoá).
const byFolder = new Map();
const itemsById = new Map();
const badMeta = []; // item có metadata.json hỏng (bỏ qua)
for (const dir of readdirSync(join(a.library, "images"))) {
  const metaPath = join(a.library, "images", dir, "metadata.json");
  if (!existsSync(metaPath)) continue;
  let m;
  try {
    m = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch {
    // Eagle đôi khi để lại metadata.json rỗng/hỏng; bỏ qua item đó thay vì dừng cả lệnh.
    badMeta.push(dir);
    continue;
  }
  if (m.isDeleted) continue;
  const base = join(a.library, "images", dir);
  itemsById.set(m.id, {
    id: m.id,
    name: m.name,
    ext: m.ext,
    width: m.width,
    height: m.height,
    size: m.size,
    tags: m.tags,
    annotation: m.annotation,
    star: m.star,
    url: m.url,
    importedAt: m.btime,
    modifiedAt: m.modificationTime || m.lastModified,
    palettes: m.palettes,
    filePath: join(base, `${m.name}.${m.ext}`),
    thumbnailPath: join(base, `${m.name}_thumbnail.png`),
  });
  for (const fid of m.folders || []) {
    if (!byFolder.has(fid)) byFolder.set(fid, []);
    byFolder.get(fid).push(m.id);
  }
}

if (badMeta.length) process.stderr.write(`bỏ qua ${badMeta.length} item có metadata.json hỏng (vd ${badMeta[0]})
`);

if (a.list) {
  const rows = [...folders.values()].map((f) => ({ id: f.id, name: "  ".repeat(f.depth) + f.name, items: (byFolder.get(f.id) || []).length }));
  console.log(JSON.stringify(rows, null, 2));
  process.exit(0);
}

if (!a.folder) die("thiếu --folder (dùng --list để xem id)");
const top = folders.get(a.folder) || [...folders.values()].find((f) => f.name === a.folder);
if (!top) die(`không thấy folder ${a.folder}`);
a.token ||= process.env.EAGLE_VIEW_SHARE_TOKEN || dotenv.token;
a.base ||= process.env.EAGLE_VIEW_SHARE_URL || dotenv.baseUrl;
a.store ||= process.env.EAGLE_VIEW_SHARE_STORE_URL || dotenv.storeUrl;
if (!a.token || !a.base || !a.store) die("thiếu --token/--base/--store (hoặc EAGLE_VIEW_SHARE_TOKEN/_URL/_STORE_URL trong .env)");

const used = new Set();
const build = (f) => {
  const ids = byFolder.get(f.id) || [];
  ids.forEach((id) => used.add(id));
  return {
    id: f.id,
    name: f.name,
    items: ids,
    children: a["no-subfolders"] ? [] : (f.children || []).map(build),
  };
};
const root = build(top);
const snapshot = {
  title: a.title || top.name,
  source: { folderId: top.id, folderName: top.name, library: a.library, libraryPath: a.library, subfolders: !a["no-subfolders"] },
  root,
  items: [...used].map((id) => itemsById.get(id)).filter(Boolean),
};

const api = pub.createApi({ baseUrl: a.store, publicUrl: a.base, token: a.token });
let shareId = a.share;
if (!shareId) {
  const existing = (await api.list()).shares.find((s) => s.source?.folderId === top.id && s.source?.library === a.library);
  shareId = existing?.id || pub.newShareId();
}
let previews = null;
if (!a["no-previews"]) {
  const found = await locateFfmpeg(null);
  if (!found.ffmpeg) die(["không tìm thấy ffmpeg (dùng --no-previews để bỏ qua):", ...found.tried].join("\n"));
  previews = { ffmpeg: found.ffmpeg, ffprobe: found.ffprobe, tmpDir: join(here, "..", ".temp", "previews") };
}
let last = 0;
const res = await pub.publish({
  api,
  shareId,
  snapshot,
  options: { originals: !a["no-originals"], password: a.password, previews, liveSync: a.live },
  onProgress: (p) => {
    if (Date.now() - last < 1000 && p.phase === "upload" && p.done !== p.total) return;
    last = Date.now();
    process.stderr.write(`${p.phase} ${p.done ?? 0}/${p.total ?? 0} ${((p.bytesDone || 0) / 1048576).toFixed(1)}/${((p.bytesTotal || 0) / 1048576).toFixed(1)} MB\n`);
  },
});
console.log(JSON.stringify(res, null, 2));
