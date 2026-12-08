#!/usr/bin/env node
/**
 * sync-shared.mjs — mỗi plugin Eagle phải tự chứa, nên các module dùng chung của
 * View Share được COPY từ view-share/js (nguồn) sang view-share-folder/js.
 *
 *   node scripts/sync-shared.mjs          # copy
 *   node scripts/sync-shared.mjs --check  # exit 1 nếu bản copy lệch nguồn
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(root, "view-share", "js");
const DEST = join(root, "view-share-folder", "js");
const FILES = ["publish.js", "eagle-share.js", "settings.js", "ffmpeg-locate.js", "image-encode.js"];
const check = process.argv.includes("--check");

const drift = [];
for (const f of FILES) {
  const src = readFileSync(join(SRC, f));
  let dest = null;
  try {
    dest = readFileSync(join(DEST, f));
  } catch {
    /* chưa có */
  }
  if (dest && src.equals(dest)) continue;
  drift.push(f);
  if (!check) writeFileSync(join(DEST, f), src);
}
if (check && drift.length) {
  console.error(`Lệch so với view-share/js: ${drift.join(", ")} — chạy node scripts/sync-shared.mjs`);
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, [check ? "checked" : "copied"]: check ? FILES : drift }));
