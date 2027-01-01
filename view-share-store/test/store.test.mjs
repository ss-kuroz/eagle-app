/** Test kho: HTTP handler + lưu đĩa, chạy trên port ngẫu nhiên, không cần server. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webcrypto } from "node:crypto";
import { createHandler, parseRange } from "../server.mjs";
import { createStore, hashPassword, verifyPassword } from "../lib/store.mjs";

const TOKEN = "t".repeat(32);

const withServer = async (fn, { notify } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "vss-"));
  const store = createStore(root, { minFreeBytes: 0 });
  const server = createServer(createHandler({ store, token: TOKEN, notify }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, { body, headers = {}, token = TOKEN } = {}) =>
    fetch(base + path, { method, body, headers: { authorization: `Bearer ${token}`, ...headers } });
  try {
    await fn({ call, root, store });
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
};

const manifest = (keys) => ({
  title: "t",
  root: { id: "R", name: "R", items: ["A"], children: [] },
  items: { A: { name: "a", ext: "png", thumb: keys[0], file: keys[1] ?? null } },
});

test("toggle production without reuploading or changing the rest of the share", async () => {
  await withServer(async ({ call, store }) => {
    const route = "/api/admin/shares/toggle01/production";
    const toggle = production => call("PUT", route, { body: JSON.stringify({ production }) });
    assert.equal((await toggle(true)).status, 404);
    const body = { ...manifest([]), options: { liveSync: true }, password: "test-password" };
    await store.putManifest("toggle01", body);
    const original = await store.getManifest("toggle01");
    assert.equal((await toggle("true")).status, 400);
    assert.equal((await call("PUT", route, { token: "invalid" })).status, 401);
    const result = await (await toggle(true)).json();
    assert.ok(result.updatedAt > original.updatedAt);
    assert.deepEqual(await store.getManifest("toggle01"), {
      ...original, updatedAt: result.updatedAt, options: { liveSync: true, production: true },
    });
    await store.putManifest("toggle01", { ...manifest([]), options: { liveSync: true } });
    assert.equal((await store.getManifest("toggle01")).options.production, true);
    await toggle(false);
    assert.equal((await store.getManifest("toggle01")).options.production, false);
  });
});

test("parseRange", () => {
  assert.deepEqual(parseRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=100-", 100), { unsatisfiable: true });
  assert.equal(parseRange("bytes=0-1,5-6", 100), null);
  assert.equal(parseRange(undefined, 100), null);
});

test("mật khẩu: định dạng khớp WebCrypto PBKDF2 của Worker", async () => {
  const stored = await hashPassword("bí mật");
  assert.ok(await verifyPassword("bí mật", stored));
  assert.ok(!(await verifyPassword("sai", stored)));
  const [, iter, salt, hash] = stored.split("$");
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode("bí mật"), "PBKDF2", false, ["deriveBits"]);
  const bits = await webcrypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: Buffer.from(salt, "hex"), iterations: Number(iter) }, key, 256);
  assert.equal(Buffer.from(bits).toString("hex"), hash);
});

test("auth, upload, range, manifest 409, prune, orphan, xoá", async () => {
  await withServer(async ({ call, root }) => {
    assert.equal((await call("GET", "/api/admin/ping", { token: "x".repeat(32) })).status, 401);
    assert.equal((await call("GET", "/internal/manifest/abcdef")).status, 404);
    assert.equal((await (await call("GET", "/api/admin/ping")).json()).store, "server");

    const k1 = "i/A/t1-10/thumb.png";
    const k2 = "i/A/v1-2000/file.png";
    assert.equal((await call("PUT", "/api/admin/shares/abcdef/files/manifest.json", { body: "x" })).status, 400);
    assert.equal((await call("PUT", "/api/admin/shares/bad/files/" + k1, { body: "x" })).status, 400);
    const body = Buffer.alloc(2000, 7);
    assert.equal((await call("PUT", `/api/admin/shares/abcdef/files/${k2}`, { body })).status, 200);

    // manifest trỏ tới key chưa upload → 409
    let r = await call("PUT", "/api/admin/shares/abcdef/manifest", { body: JSON.stringify(manifest([k1, k2])) });
    assert.equal(r.status, 409);
    // chưa có manifest → orphan
    let list = await (await call("GET", "/api/admin/shares")).json();
    assert.equal(list.shares[0].orphan, true);
    assert.equal(list.shares[0].bytes, 2000);
    assert.equal((await call("GET", "/internal/catalog", { token: "bad" })).status, 401);
    assert.deepEqual(await (await call("GET", "/internal/catalog")).json(), []);

    await call("PUT", `/api/admin/shares/abcdef/files/${k1}`, { body: "0123456789" });
    r = await call("PUT", "/api/admin/shares/abcdef/manifest", { body: JSON.stringify({ ...manifest([k1, k2]), password: "pw" }) });
    assert.equal(r.status, 200);
    const m = await (await call("GET", "/internal/manifest/abcdef")).json();
    assert.match(m.passwordHash, /^pbkdf2\$/);
    assert.ok(m.createdAt && m.updatedAt);
    const [row] = await (await call("GET", "/internal/catalog")).json();
    assert.equal(row.id, "abcdef");
    assert.equal(row.itemCount, 1);
    assert.deepEqual(row.thumbs, [k1]);
    assert.equal(row.passwordHash, m.passwordHash);

    // file: content-type, range, 416, etag/304, HEAD
    let f = await call("GET", `/internal/file/abcdef/${k2}`, { headers: { range: "bytes=100-199" } });
    assert.equal(f.status, 206);
    assert.equal(f.headers.get("content-type"), "image/png");
    assert.equal(f.headers.get("content-range"), "bytes 100-199/2000");
    assert.equal((await f.arrayBuffer()).byteLength, 100);
    assert.equal((await call("GET", `/internal/file/abcdef/${k2}`, { headers: { range: "bytes=2000-" } })).status, 416);
    f = await call("GET", `/internal/file/abcdef/${k2}`);
    const etag = f.headers.get("etag");
    await f.arrayBuffer();
    assert.equal((await call("GET", `/internal/file/abcdef/${k2}`, { headers: { "if-none-match": etag } })).status, 304);
    f = await call("HEAD", `/internal/file/abcdef/${k2}`);
    assert.equal(f.headers.get("content-length"), "2000");

    // bỏ file khỏi manifest → bị dọn; giữ mật khẩu khi không gửi password
    r = await (await call("PUT", "/api/admin/shares/abcdef/manifest", { body: JSON.stringify(manifest([k1])) })).json();
    assert.equal(r.pruned, 1);
    assert.equal((await call("GET", `/internal/file/abcdef/${k2}`)).status, 404);
    assert.ok((await (await call("GET", "/internal/manifest/abcdef")).json()).passwordHash);
    assert.deepEqual(readdirSync(join(root, "shares", "abcdef", "i", "A")), ["t1-10"]); // thư mục rỗng đã xoá

    list = await (await call("GET", "/api/admin/shares")).json();
    assert.equal(list.shares[0].orphan, false);
    assert.equal(list.shares[0].hasPassword, true);
    assert.ok(list.freeBytes > 0);

    assert.equal((await (await call("DELETE", "/api/admin/shares/abcdef")).json()).deleted, 2);
    assert.equal((await (await call("GET", "/api/admin/shares")).json()).shares.length, 0);
    assert.deepEqual(await (await call("GET", "/internal/catalog")).json(), []);
  });
});

test("báo hub realtime khi manifest đổi / ngừng share", async () => {
  const calls = [];
  await withServer(
    async ({ call }) => {
      const r = await (await call("PUT", "/api/admin/shares/notify1/manifest", { body: JSON.stringify(manifest([])) })).json();
      assert.deepEqual(calls, [["notify1", { updatedAt: r.updatedAt }]]);
      await call("DELETE", "/api/admin/shares/notify1");
      assert.deepEqual(calls[1], ["notify1", { deleted: true }]);
      // manifest lỗi → không báo
      await call("PUT", "/api/admin/shares/notify1/manifest", { body: "{}" });
      assert.equal(calls.length, 2);
    },
    { notify: (id, info) => calls.push([id, info]) },
  );
});

