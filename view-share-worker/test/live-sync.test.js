/**
 * Live sync + eagle-share + settings với Eagle API giả lập, publish thật lên Worker.
 *   VS_BASE=http://127.0.0.1:8797 VS_TOKEN=local-test-token npm test
 * Phần không cần Worker (settings, bản copy plugin) luôn chạy.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, "..", "..", "view-share");
const pub = require(join(pluginDir, "js", "publish.js"));
const es = require(join(pluginDir, "js", "eagle-share.js"));
const st = require(join(pluginDir, "js", "settings.js"));
const { createLiveSync } = require(join(pluginDir, "js", "live-sync.js"));
const BASE = process.env.VS_BASE;
const TOKEN = process.env.VS_TOKEN;
// Kho trên server (view-share-store); mặc định giả định chạy local cạnh wrangler dev.
const STORE = process.env.VS_STORE || "http://127.0.0.1:8791";
const logo = join(pluginDir, "logo.png");

test("lỗi theo từng link, phục hồi không cần thay đổi nội dung folder", async () => {
  const broken = new Set(["one", "two"]);
  let missing = false;
  const sync = createLiveSync({
    getApi: () => ({ async eagleSync(id) {
      if (broken.has(id)) throw Error("pull " + id);
      return {};
    } }),
    es: {
      sameLibrary: () => true, optsOfShare: () => ({}), titleFor: () => "test",
      snapshotFolder: async () => {
        if (missing) throw Error("missing folder");
        return { source: {} };
      },
      signature: () => "same",
    },
  });
  const list = ["one", "two", "ok"].map(id => ({ id, source: { folderId: id }, options: { liveSync: id === "one" } }));
  sync.setShares(list);
  sync.markPublished("one", "same");
  missing = true;
  await sync.tick();
  assert.deepEqual([...sync.state().noteErrors], [["one", "pull one"], ["two", "pull two"]]);
  assert.equal(sync.state().status.get("one").error, "missing folder");
  missing = false;
  broken.delete("one");
  await sync.tick();
  assert.equal(sync.state().status.has("one"), false);
  assert.deepEqual([...sync.state().noteErrors.keys()], ["two"]);
  sync.setShares([]);
  assert.equal(sync.state().noteErrors.size, 0);
});

test("bản copy module trong view-share-folder khớp nguồn", () => {
  execFileSync(process.execPath, [join(here, "..", "..", "scripts", "sync-shared.mjs"), "--check"]);
});

test("settings: đọc token từ .env ở thư mục cha, file settings thắng .env", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-set-"));
  const old = { APPDATA: process.env.APPDATA, XDG: process.env.XDG_CONFIG_HOME };
  process.env.APPDATA = dir;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    const nested = join(dir, "ws", "working", "eagle-app", "view-share");
    execFileSync(process.execPath, ["-e", `require("fs").mkdirSync(${JSON.stringify(nested)}, { recursive: true })`]);
    writeFileSync(join(dir, "ws", ".env"), 'OTHER=1\nEAGLE_VIEW_SHARE_TOKEN="tok-from-env"\nEAGLE_VIEW_SHARE_URL=https://x.example\n');
    let s = st.loadSettings(nested);
    assert.equal(s.token, "tok-from-env");
    assert.equal(s.baseUrl, "https://x.example");
    assert.equal(s.tokenSource, join(dir, "ws", ".env"));
    assert.equal(s.defaults.liveSync, true);
    st.saveSettings({ token: "tok-saved", defaults: { maxOriginalMB: 50 } });
    s = st.loadSettings(nested);
    assert.equal(s.token, "tok-saved");
    assert.equal(s.tokenSource, "settings");
    assert.equal(s.defaults.maxOriginalMB, 50);
    assert.equal(s.defaults.previews, true);
    assert.equal(st.publishOptions(s.defaults).maxOriginalBytes, 50 * 1024 * 1024);
  } finally {
    process.env.APPDATA = old.APPDATA;
    if (old.XDG === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old.XDG;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Eagle giả: một library, cây folder, item trỏ tới logo.png. */
const fakeEagle = () => {
  const folders = [{ id: "TOP", name: "Moodboard", children: [{ id: "SUB", name: "Refs", children: [] }] }];
  const items = [
    { id: "I1", folders: ["TOP"], name: "one", ext: "png", width: 10, height: 10, size: 1, modifiedAt: 1, tags: [] },
    { id: "I2", folders: ["SUB"], name: "two", ext: "png", width: 10, height: 10, size: 1, modifiedAt: 1, tags: [] },
  ].map((it) => ({ ...it, filePath: logo, thumbnailPath: logo }));
  return {
    library: { name: "Test", path: "C:/fake/Test.library" },
    folder: { getAll: async () => folders },
    item: { get: async ({ folders: [f] }) => items.filter((it) => it.folders.includes(f)).map((it) => ({ ...it })) },
    _items: items,
    _folders: folders,
  };
};

test("shareFolder + live sync: lần đầu đồng bộ, đổi thì chờ ổn định một lượt rồi publish", { skip: !BASE && "đặt VS_BASE để chạy", timeout: 120000 }, async () => {
  const api = pub.createApi({ baseUrl: STORE, publicUrl: BASE, token: TOKEN });
  const eagle = fakeEagle();
  const opts = st.publishOptions({ ...st.DEFAULTS, previews: false });

  const r1 = await es.shareFolder({ eagle, pub, api, folderId: "TOP", share: null, opts, bins: null, tmpBase: tmpdir() });
  assert.equal(r1.itemCount, 2);
  let { shares } = await api.list();
  let share = es.findShare(shares, eagle, "TOP");
  assert.equal(share.id, r1.id);
  assert.equal(share.options.liveSync, true);
  assert.equal(share.options.production, false);
  await api.setProduction(share.id, true);
  share = es.findShare((await api.list()).shares, eagle, "TOP");
  assert.equal(share.options.production, true);
  assert.equal(share.source.libraryPath, "C:/fake/Test.library");
  assert.equal(share.title, "Moodboard");
  // library khác → không phải share của folder này
  assert.equal(es.findShare(shares, { library: { name: "Test", path: "D:/other.library" } }, "TOP"), null);

  let locks = 0;
  const states = [];
  const sync = createLiveSync({
    eagle, pub, es, getApi: () => api, getBins: () => null, tmpBase: tmpdir(),
    withLock: async (fn) => (locks++, fn()),
    onState: (s) => states.push(s),
  });
  // Simulate a sync tick using the list fetched before the production checkbox changed.
  sync.setShares(shares);
  assert.deepEqual(sync.state().watched, [share.id]);

  await sync.tick(); // lần đầu: đồng bộ (bắt kịp lúc Eagle tắt)
  assert.equal(locks, 1);
  assert.equal(sync.state().status.get(share.id).ok, true);
  await sync.tick(); // không đổi → không publish
  assert.equal(locks, 1);

  // Thêm item + đổi tên folder → lượt 1 chờ, lượt 2 publish
  eagle._items.push({ id: "I3", folders: ["TOP"], name: "three", ext: "png", width: 10, height: 10, size: 1, modifiedAt: 2, tags: ["x"], filePath: logo, thumbnailPath: logo });
  eagle._folders[0].name = "Moodboard v2";
  await sync.tick();
  assert.equal(locks, 1);
  assert.match(sync.state().status.get(share.id).msg, /chờ ổn định/);
  await sync.tick();
  assert.equal(locks, 2);
  ({ shares } = await api.list());
  share = shares.find((s) => s.id === share.id);
  assert.equal(share.itemCount, 3);
  assert.equal(share.title, "Moodboard v2"); // tiêu đề theo tên folder khi chưa đặt riêng
  assert.equal(share.options.production, true);

  // Sửa metadata (tag) cũng được bắt
  eagle._items[0].tags = ["new-tag"];
  await sync.tick();
  await sync.tick();
  assert.equal(locks, 3);
  const m = await api.get(share.id);
  assert.deepEqual(m.items.I1.tags, ["new-tag"]);

  // Folder bị xoá trong Eagle → lỗi được ghi lại, vòng lặp không chết
  eagle._folders.length = 0;
  await sync.tick();
  assert.equal(sync.state().status.get(share.id).ok, false);

  // Tắt live sync (share không còn liveSync) → ngừng theo dõi
  sync.setShares(shares.map((s) => (s.id === share.id ? { ...s, options: { ...s.options, liveSync: false } } : s)));
  assert.deepEqual(sync.state().watched, []);
  await api.remove(share.id);
});

test("maxOriginalBytes: file lớn hơn ngưỡng chỉ có thumbnail", { skip: !BASE && "đặt VS_BASE để chạy" }, async () => {
  const api = pub.createApi({ baseUrl: STORE, publicUrl: BASE, token: TOKEN });
  const eagle = fakeEagle();
  const res = await es.shareFolder({
    eagle, pub, api, folderId: "TOP", share: null, bins: null, tmpBase: tmpdir(),
    opts: { ...st.publishOptions({ ...st.DEFAULTS, previews: false }), maxOriginalBytes: 10 }, // logo > 10 byte
  });
  const m = await api.get(res.id);
  assert.equal(m.items.I1.file, null);
  assert.ok(m.items.I1.thumb);
  await api.remove(res.id);
});

test("client HTTP không phụ thuộc URL toàn cục (Eagle/Electron dùng URL của Chromium)", async () => {
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url, auth: req.headers.authorization }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const RealURL = globalThis.URL;
  globalThis.URL = class FakeChromiumURL {
    constructor(u) {
      this.href = String(u);
    }
  };
  try {
    const api = pub.createApi({ baseUrl: `http://127.0.0.1:${server.address().port}/`, publicUrl: "https://x.example", token: "tok" });
    const r = await api.ping();
    assert.equal(r.path, "/api/admin/ping");
    assert.equal(r.auth, "Bearer tok");
    assert.equal(api.shareUrl("abc"), "https://x.example/s/abc");
    await assert.rejects(pub.createApi({ baseUrl: "http://127.0.0.1:9", publicUrl: "https://x.example", token: "t" }).ping(), /ECONNREFUSED.*Tailscale/);
    // Thiếu địa chỉ Worker công khai → báo lỗi rõ, không lấy nhầm địa chỉ kho làm link share
    assert.throws(() => pub.createApi({ baseUrl: "http://127.0.0.1:9", token: "t" }), /EAGLE_VIEW_SHARE_URL/);
    assert.throws(() => pub.createApi({ publicUrl: "https://x.example", token: "t" }), /EAGLE_VIEW_SHARE_STORE_URL/);
  } finally {
    globalThis.URL = RealURL;
    server.close();
  }
});
