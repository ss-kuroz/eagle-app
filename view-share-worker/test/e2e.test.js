/**
 * E2E: publish.js (plugin) ↔ Worker đang chạy (wrangler dev, R2 local).
 *   VS_BASE=http://127.0.0.1:8797 VS_TOKEN=<ADMIN_TOKEN trong .dev.vars> npm test
 * Bỏ qua nếu chưa đặt VS_BASE.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, copyFileSync, rmSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const require = createRequire(import.meta.url);
const pub = require("../../view-share/js/publish.js");

const BASE = process.env.VS_BASE;
const TOKEN = process.env.VS_TOKEN;
// Kho trên server (view-share-store); mặc định giả định chạy local cạnh wrangler dev.
const STORE = process.env.VS_STORE || "http://127.0.0.1:8791";
const here = dirname(fileURLToPath(import.meta.url));
const fx = join(here, "..", ".temp", "fixture");
// File "lớn": mặc định 95 MB để đi nhánh multipart; mạng upload chậm thì đặt VS_BIG_MB nhỏ hơn.
const settle = () => new Promise((r) => setTimeout(r, 5500));
const BIG = Number(process.env.VS_BIG_MB || 95) * 1024 * 1024;

const makeFixture = () => {
  rmSync(fx, { recursive: true, force: true });
  mkdirSync(fx, { recursive: true });
  const logo = join(here, "..", "..", "view-share", "logo.png");
  const items = [];
  const add = (id, name, ext, file, thumb, extra = {}) => {
    items.push({ id, name, ext, width: 640, height: 400, size: 0, tags: ["demo"], annotation: "", star: 0, url: "",
      importedAt: Date.now() - items.length * 1000, modifiedAt: 1000, palettes: [{ color: [30, 60, 90] }],
      filePath: file, thumbnailPath: thumb, ...extra });
  };
  copyFileSync(logo, join(fx, "a.png"));
  copyFileSync(logo, join(fx, "a_thumbnail.png"));
  add("ITEMA", "Ảnh đầu tiên", "png", join(fx, "a.png"), join(fx, "a_thumbnail.png"), { tags: ["demo", "logo"] });
  // ảnh nhỏ không có thumbnail
  copyFileSync(logo, join(fx, "b.png"));
  add("ITEMB", "no thumb", "png", join(fx, "b.png"), join(fx, "missing_thumbnail.png"));
  // svg có script — phải được phục vụ kèm CSP sandbox
  writeFileSync(join(fx, "c.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  add("ITEMC", "evil", "svg", join(fx, "c.svg"), join(fx, "a_thumbnail.png"));
  // file lớn > 90 MB → multipart
  const big = join(fx, "big.mp4");
  writeFileSync(big, randomBytes(BIG));
  add("ITEMD", "video lớn", "mp4", big, join(fx, "a_thumbnail.png"));
  return {
    title: "Test share",
    source: { folderId: "FOLDER1", folderName: "Folder 1", library: "test", subfolders: true },
    root: { id: "FOLDER1", name: "Folder 1", items: ["ITEMA", "ITEMB"], children: [{ id: "SUB", name: "Sub", items: ["ITEMC", "ITEMD"], children: [] }] },
    items,
  };
};

test("publish → view → update → password → delete", { skip: !BASE && "đặt VS_BASE để chạy", timeout: 300000 }, async () => {
  const api = pub.createApi({ baseUrl: STORE, publicUrl: BASE, token: TOKEN });
  await assert.rejects(pub.createApi({ baseUrl: STORE, publicUrl: BASE, token: "wrong" }).ping(), /401/);
  assert.equal((await api.ping()).ok, true);

  const snapshot = makeFixture();
  const id = pub.newShareId();
  const phases = new Set();
  const r1 = await pub.publish({ api, shareId: id, snapshot, options: { originals: true }, onProgress: (p) => phases.add(p.phase) });
  assert.equal(r1.itemCount, 4);
  assert.ok(r1.uploaded >= 5, `uploaded ${r1.uploaded}`);
  assert.deepEqual([...phases], ["scan", "upload", "manifest"]);

  // viewer page + OG meta
  const page = await fetch(`${BASE}/s/${id}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<title>Test share<\/title>/);
  assert.match(html, /og:image/);
  assert.match(html, /rel="preload" as="image"/);
  const initial = html.match(/<script id="initial-manifest" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(initial);
  assert.equal(JSON.parse(initial[1]).passwordHash, undefined);
  assert.equal(JSON.parse(initial[1]).source, undefined);

  // public manifest không lộ source/passwordHash
  const m = await (await fetch(`${BASE}/api/view/${id}`)).json();
  assert.equal(m.title, "Test share");
  assert.equal(m.source, undefined);
  assert.equal(m.passwordHash, undefined);
  assert.equal(m.root.children[0].name, "Sub");
  assert.equal(m.items.ITEMB.thumb, null); // không có thumbnail → viewer dùng file
  assert.equal(m.items.ITEMA.color, "#1e3c5a");
  // live poll: chưa đổi → 204
  assert.equal((await fetch(`${BASE}/api/view/${id}?since=${m.updatedAt}`)).status, 204);
  assert.equal((await fetch(`${BASE}/api/view/${id}?since=1`)).status, 200);

  // file + Range + download name + sandbox
  const big = m.items.ITEMD.file;
  const ranged = await fetch(`${BASE}/f/${id}/${big}`, { headers: { range: "bytes=100-199" } });
  assert.equal(ranged.status, 206);
  assert.equal((await ranged.arrayBuffer()).byteLength, 100);
  assert.equal(ranged.headers.get("content-range"), `bytes 100-199/${BIG}`);
  const tail = await fetch(`${BASE}/f/${id}/${big}`, { headers: { range: "bytes=-10" } });
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get("content-range"), `bytes ${BIG - 10}-${BIG - 1}/${BIG}`);
  assert.equal((await tail.arrayBuffer()).byteLength, 10);
  const open = await fetch(`${BASE}/f/${id}/${big}`, { headers: { range: "bytes=0-" } });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get("content-length"), String(BIG));
  await open.body.cancel();
  const past = await fetch(`${BASE}/f/${id}/${big}`, { headers: { range: `bytes=${BIG}-` } });
  assert.equal(past.status, 416);
  const full = await fetch(`${BASE}/f/${id}/${big}`, { method: "HEAD" });
  assert.equal(full.headers.get("content-length"), String(BIG));
  assert.equal(full.headers.get("content-type"), "video/mp4");
  const svg = await fetch(`${BASE}/f/${id}/${m.items.ITEMC.file}?dl=1`);
  assert.equal(svg.headers.get("content-security-policy"), "sandbox");
  assert.match(svg.headers.get("content-disposition"), /filename\*=UTF-8''evil\.svg/);
  const a = await fetch(`${BASE}/f/${id}/${m.items.ITEMA.file}?dl=1`);
  assert.match(a.headers.get("content-disposition"), /filename\*=UTF-8''%E1%BA%A2nh/);
  assert.deepEqual(Buffer.from(await a.arrayBuffer()), readFileSync(join(fx, "a.png")));

  // publish lại không đổi gì → không upload
  const r2 = await pub.publish({ api, shareId: id, snapshot, options: { originals: true } });
  assert.equal(r2.uploaded, 0);
  assert.equal(r2.pruned, 0);

  // bỏ một item + chỉ preview → file gốc bị dọn
  snapshot.items = snapshot.items.filter((it) => it.id !== "ITEMD");
  snapshot.root.children[0].items = ["ITEMC"];
  const r3 = await pub.publish({ api, shareId: id, snapshot, options: { originals: false, password: "bí mật" } });
  await settle(); // Worker cache manifest ≤ 5 s
  assert.equal(r3.itemCount, 3);
  assert.ok(r3.pruned >= 3, `pruned ${r3.pruned}`);
  // item đã bỏ khỏi manifest → 404 ngay cả khi file còn trong edge cache
  assert.equal((await fetch(`${BASE}/f/${id}/${big}`)).status, 404);

  // mật khẩu
  const locked = await fetch(`${BASE}/api/view/${id}`);
  assert.equal(locked.status, 401);
  assert.equal((await locked.json()).locked, true);
  const page2 = await (await fetch(`${BASE}/s/${id}`)).text();
  assert.doesNotMatch(page2, /og:image/);
  assert.doesNotMatch(page2, /initial-manifest/);
  assert.doesNotMatch(page2, /rel="preload" as="image"/);
  const bad = await fetch(`${BASE}/api/view/${id}/unlock`, { method: "POST", body: JSON.stringify({ password: "x" }) });
  assert.equal(bad.status, 403);
  const ok = await fetch(`${BASE}/api/view/${id}/unlock`, { method: "POST", body: JSON.stringify({ password: "bí mật" }) });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get("set-cookie").split(";")[0];
  const m2 = await (await fetch(`${BASE}/api/view/${id}`, { headers: { cookie } })).json();
  assert.equal(m2.hasPassword, true);
  assert.equal(m2.items.ITEMA.file, null);
  assert.equal((await fetch(`${BASE}/f/${id}/${m2.items.ITEMA.thumb}`, { headers: { cookie } })).status, 200);

  // đổi mật khẩu → cookie cũ hết hiệu lực
  await pub.publish({ api, shareId: id, snapshot, options: { originals: false, password: "khác" } });
  await settle(); // Worker cache manifest ≤ 5 s
  assert.equal((await fetch(`${BASE}/api/view/${id}`, { headers: { cookie } })).status, 401);

  // gỡ mật khẩu
  await pub.publish({ api, shareId: id, snapshot, options: { originals: false, password: "" } });
  await settle(); // Worker cache manifest ≤ 5 s
  assert.equal((await fetch(`${BASE}/api/view/${id}`)).status, 200);

  // list + manifest admin
  const { shares: list, totalBytes } = await api.list();
  assert.ok(totalBytes > 0);
  const mine = list.find((s) => s.id === id);
  assert.equal(mine.source.folderId, "FOLDER1");
  assert.equal(mine.options.originals, false);

  // key lạ bị chặn
  await assert.rejects(api.putFile(id, "manifest.json", Buffer.from("{}"), "application/json"), /400/);

  // xoá
  const del = await api.remove(id);
  assert.ok(del.deleted >= 3);
  await new Promise((r) => setTimeout(r, 5500)); // Worker cache manifest ≤ 5 s
  assert.equal((await fetch(`${BASE}/api/view/${id}`)).status, 404);
  assert.equal((await fetch(`${BASE}/s/${id}`)).status, 404);
  rmSync(fx, { recursive: true, force: true });
});

test("video preview: transcode, nhớ quyết định, bỏ khi không cần", { skip: !BASE && "đặt VS_BASE để chạy", timeout: 300000 }, async () => {
  const { locateFfmpeg } = require("../../view-share/js/ffmpeg-locate.js");
  const { execFileSync } = await import("node:child_process");
  const bins = await locateFfmpeg(null);
  if (!bins.ffmpeg) return; // máy không có ffmpeg
  const api = pub.createApi({ baseUrl: STORE, publicUrl: BASE, token: TOKEN });
  const dir = join(here, "..", ".temp", "fx-video");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // .mov PNG codec có alpha (như thư viện VFX) và .mp4 H.264 trình duyệt phát được.
  execFileSync(bins.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:d=1,format=rgba", "-c:v", "png", join(dir, "a.mov")]);
  execFileSync(bins.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(dir, "b.mp4")]);
  const logo = join(here, "..", "..", "view-share", "logo.png");
  const mk = (id, ext) => ({ id, name: id, ext, width: 320, height: 180, modifiedAt: 5, filePath: join(dir, `${id === "VA" ? "a" : "b"}.${ext}`), thumbnailPath: logo });
  const snapshot = { title: "vid", root: { id: "R", name: "R", items: ["VA", "VB"], children: [] }, items: [mk("VA", "mov"), mk("VB", "mp4")] };
  const previews = { ffmpeg: bins.ffmpeg, ffprobe: bins.ffprobe, tmpDir: join(dir, "tmp") };
  const id = pub.newShareId();
  const seen = new Set();
  const r1 = await pub.publish({ api, shareId: id, snapshot, options: { originals: true, previews }, onProgress: (p) => seen.add(p.phase) });
  assert.ok(seen.has("preview"));
  assert.deepEqual(r1.warnings, []);
  const m1 = await api.get(id);
  assert.match(m1.items.VA.preview, /\/preview\.mp4$/); // PNG codec → cần preview
  assert.equal(m1.items.VB.preview, null); // H.264 + có file gốc → không cần
  const pv = await fetch(`${BASE}/f/${id}/${m1.items.VA.preview}`);
  assert.equal(pv.headers.get("content-type"), "video/mp4");
  const tmp = join(dir, "p.mp4");
  writeFileSync(tmp, Buffer.from(await pv.arrayBuffer()));
  const info = execFileSync(bins.ffprobe, ["-v", "error", "-show_entries", "stream=codec_type,codec_name,pix_fmt", "-of", "csv=p=0", tmp], { encoding: "utf8" });
  assert.equal(info.trim(), "h264,video,yuv420p");

  // publish lại: không transcode, không upload
  const phases = new Set();
  const r2 = await pub.publish({ api, shareId: id, snapshot, options: { originals: true, previews }, onProgress: (p) => p.phase === "preview" && p.total && phases.add(p.total) });
  assert.equal(r2.uploaded, 0);
  assert.equal(phases.size, 0);

  // không upload file gốc → H.264 cũng cần preview
  const r3 = await pub.publish({ api, shareId: id, snapshot, options: { originals: false, previews } });
  const m3 = await api.get(id);
  assert.match(m3.items.VB.preview, /\/preview\.mp4$/);
  assert.equal(m3.items.VA.file, null);
  assert.ok(r3.pruned >= 2);
  await api.remove(id);
  rmSync(dir, { recursive: true, force: true });
});

test("quản lý kho: dung lượng, upload dở, tự dọn khi publish lỗi", { skip: !BASE && "đặt VS_BASE để chạy", timeout: 300000 }, async () => {
  const api = pub.createApi({ baseUrl: STORE, publicUrl: BASE, token: TOKEN });
  const logo = join(here, "..", "..", "view-share", "logo.png");
  const item = (id) => ({ id, name: id, ext: "png", width: 10, height: 10, modifiedAt: 1, filePath: logo, thumbnailPath: logo });
  const snap = (ids) => ({ title: "mgmt", root: { id: "R", name: "R", items: ids, children: [] }, items: ids.map(item) });
  const find = async (id) => (await api.list()).shares.find((s) => s.id === id);

  // upload dở (không có manifest) → hiện orphan, /prune xoá sạch
  const orphanId = pub.newShareId();
  await api.putFile(orphanId, "i/X/v1/file.png", readFileSync(logo), "image/png");
  const o = await find(orphanId);
  assert.equal(o.orphan, true);
  assert.equal(o.objects, 1);
  assert.ok(o.bytes > 0);
  assert.equal((await api.prune(orphanId)).deleted, 1);
  assert.equal(await find(orphanId), undefined);

  // share mới, upload lỗi giữa chừng → không để lại gì trên R2
  const failing = (n) => {
    let calls = 0;
    return { ...api, putFile: async (...a) => {
      if (++calls <= n) return api.putFile(...a);
      await new Promise((r) => setTimeout(r, 1500)); // để upload trước kịp xong trên R2
      throw Object.assign(new Error("boom"), { status: 400 });
    } };
  };
  const newId = pub.newShareId();
  const err = await pub.publish({ api: failing(1), shareId: newId, snapshot: snap(["A", "B", "C"]), options: {} }).catch((e) => e);
  assert.match(err.message, /boom/);
  assert.ok(err.cleanedUp >= 1, `cleanedUp ${err.cleanedUp}`);
  assert.equal(await find(newId), undefined);

  // share có sẵn, cập nhật lỗi → giữ nguyên bản cũ, chỉ dọn file vừa upload thêm
  const id = pub.newShareId();
  await pub.publish({ api, shareId: id, snapshot: snap(["A"]), options: {} });
  const before = await find(id);
  const err2 = await pub.publish({ api: failing(1), shareId: id, snapshot: snap(["A", "B", "C"]), options: {} }).catch((e) => e);
  assert.ok(err2 instanceof Error);
  const after = await find(id);
  assert.equal(after.objects, before.objects);
  assert.equal(after.itemCount, 1);
  assert.equal((await fetch(`${BASE}/api/view/${id}`)).status, 200);

  // ngừng share → mất khỏi list, link 404
  await api.remove(id);
  assert.equal(await find(id), undefined);
  await new Promise((r) => setTimeout(r, 5500)); // Worker cache manifest ≤ 5 s
  assert.equal((await fetch(`${BASE}/s/${id}`)).status, 404);
});
