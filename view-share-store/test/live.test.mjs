/** Test realtime trên kho: WebSocket thật qua createUpgradeHandler, nhiều client. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandler, createUpgradeHandler } from "../server.mjs";
import { createStore } from "../lib/store.mjs";
import { createLive } from "../lib/live.mjs";

const TOKEN = "t".repeat(32);
const ID = "share01";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const setup = async ({ leaderGraceMs = 200 } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "vsl-"));
  const store = createStore(root, { minFreeBytes: 0 });
  const live = createLive({ root, getManifest: (id) => store.getManifest(id), leaderGraceMs });
  const notify = (id, info) => live.manifestChanged(id, info);
  const server = createServer(createHandler({ store, token: TOKEN, notify, live }));
  server.on("upgrade", createUpgradeHandler({ store, token: TOKEN, live }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `127.0.0.1:${server.address().port}`;
  const admin = (method, path, body) =>
    fetch(`http://${base}${path}`, { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${TOKEN}` } });
  const putManifest = (title = "t", options) =>
    admin("PUT", `/api/admin/shares/${ID}/manifest`, { title, options, root: { id: "R", name: "R", items: ["A", "B"], children: [] }, items: { A: { name: "a", ext: "png" }, B: { name: "b", ext: "png" } } });
  // Client WebSocket của Node không đặt được header → test qua một upgrade handler bọc thêm token.
  const client = (id = ID) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${base}/internal/live/${id}?t=1`);
      const msgs = [];
      ws.onmessage = (e) => msgs.push(e.data === "pong" ? "pong" : JSON.parse(e.data));
      ws.onopen = () => resolve({ ws, msgs, send: (o) => ws.send(typeof o === "string" ? o : JSON.stringify(o)), last: (t) => msgs.filter((m) => m.type === t).at(-1) });
      ws.onerror = () => reject(new Error("ws lỗi"));
    });
  return { root, store, live, server, admin, putManifest, client, close: () => (server.closeAllConnections(), server.close(), rmSync(root, { recursive: true, force: true })) };
};

// WebSocket của Node không gửi Authorization → test chèn header bằng cách vá req trước handler.
const withAuth = (server) => {
  const [h] = server.listeners("upgrade");
  server.removeAllListeners("upgrade");
  server.on("upgrade", (req, socket, head) => {
    if (req.url.includes("?t=1")) req.headers.authorization = `Bearer ${TOKEN}`;
    h(req, socket, head);
  });
};

test("upgrade: sai token / share không tồn tại bị từ chối", async () => {
  const s = await setup();
  try {
    await s.putManifest();
    await assert.rejects(new Promise((res, rej) => {
      const ws = new WebSocket(`ws://127.0.0.1:${s.server.address().port}/internal/live/${ID}`);
      ws.onopen = res;
      ws.onerror = () => rej(new Error("401"));
    }));
    withAuth(s.server);
    await assert.rejects(s.client("nope0000"));
  } finally {
    s.close();
  }
});

test("status chỉ bật khi dùng cho sản xuất, tạm dừng đồng bộ khi tắt", async () => {
  const s = await setup();
  withAuth(s.server);
  const toggle = production => s.admin("PUT", `/api/admin/shares/${ID}/production`, { production });
  const sync = async () => (await (await s.admin("GET", `/api/admin/shares/${ID}/eagle-sync`)).json()).statuses;
  try {
    await s.putManifest();
    const a = await s.client();
    const set = () => a.send({ type: "setStatus", item: "A", status: "done" });
    set();
    await sleep(80);
    assert.match(a.last("error").message, /sản xuất/);
    assert.deepEqual(await sync(), []);
    assert.equal((await toggle(true)).status, 200);
    set();
    await sleep(80);
    assert.equal((await sync())[0].status, "done");
    await toggle(false);
    await sleep(80);
    assert.deepEqual(await sync(), []);
    assert.deepEqual(a.last("statuses").statuses, {});
    const b = await s.client();
    await sleep(50);
    assert.deepEqual(b.last("snapshot").statuses, {});
    await toggle(true);
    await sleep(80);
    assert.deepEqual(b.last("statuses").statuses, { A: "done" });
    a.ws.close();
    b.ws.close();
    await sleep(400);
  } finally {
    s.close();
  }
});

test("status realtime + lưu bền + báo manifest + ngừng share", async () => {
  const s = await setup();
  withAuth(s.server);
  try {
    await s.putManifest("t", { production: true });
    const a = await s.client();
    const b = await s.client();
    await sleep(50);
    assert.deepEqual(a.msgs[0].statuses, {});
    a.send({ type: "setStatus", item: "A", status: "done" });
    a.send({ type: "setStatus", item: "NOPE", status: "done" });
    a.send({ type: "setStatus", item: "B", status: "bogus" });
    a.send("ping");
    await sleep(100);
    assert.equal(b.last("set").item, "A");
    assert.equal(b.last("set").status, "done");
    assert.equal(a.msgs.filter((m) => m.type === "error").length, 2);
    assert.ok(a.msgs.includes("pong"));
    await sleep(400); // debounce lưu
    assert.deepEqual(JSON.parse(readFileSync(join(s.root, "shares", ID, "live.json"), "utf8")).statuses, { A: "done" });
    // client mới nhận snapshot có status
    const c = await s.client();
    await sleep(50);
    assert.deepEqual(c.msgs[0].statuses, { A: "done" });
    // plugin ghi manifest → mọi client nhận tin báo
    const r = await (await s.putManifest("t2", { production: true })).json();
    await sleep(50);
    assert.equal(b.last("manifest").updatedAt, r.updatedAt);
    // nhập status cũ: không ghi đè
    const imp = await (await s.admin("POST", `/api/admin/shares/${ID}/live/import`, { statuses: { A: "hold", B: "hold" } })).json();
    assert.equal(imp.imported, 1);
    await sleep(50);
    assert.deepEqual(c.last("snapshot").statuses, { A: "done", B: "hold" });
    // ngừng share → báo deleted, live.json đi cùng thư mục
    await s.admin("DELETE", `/api/admin/shares/${ID}`);
    await sleep(400);
    assert.deepEqual(a.last("manifest"), { type: "manifest", deleted: true });
    assert.equal(existsSync(join(s.root, "shares", ID, "live.json")), false);
    for (const x of [a, b, c]) x.ws.close();
  } finally {
    s.close();
  }
});

test("sync view: lead, follow, view, xin/từ chối/đồng ý, chủ rời", async () => {
  const s = await setup({ leaderGraceMs: 200 });
  withAuth(s.server);
  try {
    await s.putManifest();
    const [a, b, c] = [await s.client(), await s.client(), await s.client()];
    a.send({ type: "hello", id: "aaaaaa01", name: "An" });
    b.send({ type: "hello", id: "bbbbbb01", name: "Bình" });
    c.send({ type: "hello", id: "cccccc01", name: "Chi" });
    await sleep(50);
    a.send({ type: "lead" });
    await sleep(50);
    b.send({ type: "lead" }); // đã có chủ
    b.send({ type: "follow", on: true });
    c.send({ type: "follow", on: true });
    await sleep(50);
    assert.match(b.last("error").message, /An đang làm chủ/);
    assert.equal(a.last("sync").sync.followers, 2);
    a.send({ type: "view", view: { f: "R", i: "A" } });
    b.send({ type: "view", view: { f: "X" } }); // không phải chủ → bỏ qua
    await sleep(50);
    assert.deepEqual(c.last("view").view, { f: "R", i: "A" });
    assert.equal(a.last("view"), undefined);
    // Video của chủ: chuyển tiếp cho người khác; người không phải chủ / dữ liệu xấu bị bỏ qua.
    a.send({ type: "media", media: { i: "A", t: 12.5, paused: false, rate: 1.5 } });
    b.send({ type: "media", media: { i: "A", t: 99, paused: true, rate: 1 } });
    a.send({ type: "media", media: { i: "A", t: -1, paused: true } });
    await sleep(50);
    assert.deepEqual(c.last("media").media, { i: "A", t: 12.5, paused: false, rate: 1.5, age: 0 });
    assert.equal(a.last("media"), undefined);
    // Người vào theo sau nhận trạng thái video trong sync (kèm tuổi để tự cộng thêm).
    c.send({ type: "follow", on: false });
    await sleep(30);
    const sm = c.last("sync").sync.media;
    assert.equal(sm.t, 12.5);
    assert.ok(sm.age >= 0);
    // B xin → A từ chối
    b.send({ type: "request" });
    await sleep(50);
    const req1 = a.last("request");
    assert.equal(req1.from.name, "Bình");
    assert.equal(b.last("requestSent").to, "An");
    a.send({ type: "answer", reqId: req1.reqId, ok: false });
    await sleep(50);
    assert.equal(b.last("answer").ok, false);
    // C xin → A đồng ý: C làm chủ, A tự theo; lời xin của B (nếu có) bị huỷ
    c.send({ type: "request" });
    await sleep(50);
    a.send({ type: "answer", reqId: a.last("request").reqId, ok: true });
    await sleep(50);
    assert.equal(c.last("answer").ok, true);
    const st = b.last("sync");
    assert.equal(st.sync.leader.name, "Chi");
    assert.deepEqual(st.handover, { from: "An", to: "Chi" });
    assert.equal(st.sync.followers, 2); // A + B
    assert.equal(st.sync.media, null); // chủ mới chưa gửi video của mình
    // chủ rời → hết ân hạn thì kết thúc
    c.ws.close();
    await sleep(80);
    assert.equal(a.last("sync").sync.online, false);
    await sleep(300);
    assert.equal(a.last("sync").sync.leader, null);
    assert.match(a.last("sync").ended, /Chi đã rời/);
    for (const x of [a, b]) x.ws.close();
  } finally {
    s.close();
  }
});

test("tên không được trùng trong share (không phân biệt hoa thường, kể cả chủ đang mất kết nối)", async () => {
  const s = await setup({ leaderGraceMs: 500 });
  withAuth(s.server);
  try {
    await s.putManifest();
    const [a, b, c] = [await s.client(), await s.client(), await s.client()];
    a.send({ type: "hello", id: "aaaaaa01", name: "An" });
    await sleep(50);
    assert.equal(a.last("helloOk").name, "An");
    b.send({ type: "hello", id: "bbbbbb01", name: "  an " }); // trùng (hoa thường + khoảng trắng)
    await sleep(50);
    assert.equal(b.last("nameTaken").name, "an");
    assert.equal(b.last("helloOk"), undefined);
    b.send({ type: "hello", id: "bbbbbb01", name: "Ân" }); // khác dấu → hợp lệ
    await sleep(50);
    assert.equal(b.last("helloOk").name, "Ân");
    b.send({ type: "hello", id: "bbbbbb01", name: "AN" }); // đổi sang tên trùng → giữ tên cũ
    await sleep(50);
    assert.equal(b.msgs.filter((m) => m.type === "nameTaken").length, 2);
    b.send({ type: "follow", on: true });
    a.send({ type: "lead" });
    await sleep(50);
    assert.equal(b.last("sync").sync.leader.name, "An");
    // tên trống → tên khách
    c.send({ type: "hello", id: "cccccc01", name: "" });
    await sleep(50);
    assert.equal(c.last("helloOk").name, "Khách cccc");
    // chủ mất kết nối: tên vẫn được giữ trong thời gian ân hạn
    a.ws.close();
    await sleep(80);
    c.send({ type: "hello", id: "cccccc01", name: "an" });
    await sleep(50);
    assert.equal(c.last("nameTaken").name, "an");
    // chủ quay lại (cùng id) dùng lại được tên của mình
    const a2 = await s.client();
    a2.send({ type: "hello", id: "aaaaaa01", name: "An" });
    await sleep(50);
    assert.equal(a2.last("helloOk").name, "An");
    assert.equal(a2.last("sync").sync.online, true);
    for (const x of [a2, b, c]) x.ws.close();
  } finally {
    s.close();
  }
});

test("mô tả chỉ đọc mặc định và khóa lại ngay trên kết nối đang mở", async () => {
  const s = await setup();
  withAuth(s.server);
  const toggle = production => s.admin("PUT", `/api/admin/shares/${ID}/production`, { production });
  try {
    await s.putManifest();
    const a = await s.client();
    const edit = text => a.send({ type: "setNote", item: "A", text, force: true });
    edit("blocked");
    await sleep(80);
    assert.equal(a.last("error").note, true);
    assert.deepEqual(await s.live.pendingNotes(ID), []);
    await toggle(true);
    edit("saved");
    await sleep(80);
    assert.equal(a.last("note").note.text, "saved");
    await toggle(false);
    edit("blocked again");
    a.send({ type: "resolveNote", item: "A" });
    await sleep(80);
    assert.equal(a.msgs.filter(m => m.type === "error" && m.note).length, 3);
    assert.equal((await s.live.pendingNotes(ID))[0].text, "saved");
    a.ws.close();
    await sleep(400);
  } finally {
    s.close();
  }
});

test("ghi chú: realtime, plugin lấy về + xác nhận, manifest mới dọn lớp phủ", async () => {
  const s = await setup();
  withAuth(s.server);
  const put = (annA = "") =>
    s.admin("PUT", `/api/admin/shares/${ID}/manifest`, {
      title: "t",
      options: { production: true },
      root: { id: "R", name: "R", items: ["A", "B"], children: [] },
      items: { A: { name: "a", ext: "png", annotation: annA }, B: { name: "b", ext: "png" } },
    });
  const pending = async () => (await (await s.admin("GET", `/api/admin/shares/${ID}/notes`)).json()).notes;
  const ack = async (acks) => (await (await s.admin("POST", `/api/admin/shares/${ID}/notes/ack`, { acks })).json()).acked;
  try {
    await put("cũ");
    const a = await s.client();
    const b = await s.client();
    a.send({ type: "hello", id: "clientA1", name: "An" });
    await sleep(50);
    a.send({ type: "setNote", item: "A", text: "cảnh 3\r\nquay lại  " });
    a.send({ type: "setNote", item: "B", text: "" }); // trùng annotation gốc → không tạo lớp phủ
    a.send({ type: "setNote", item: "NOPE", text: "x" });
    await sleep(100);
    assert.deepEqual(b.last("note"), { type: "note", item: "A", note: { text: "cảnh 3\nquay lại", by: "An", at: b.last("note").note.at, applied: false } });
    assert.equal(a.msgs.filter((m) => m.type === "error" && m.note).length, 1);
    const p1 = await pending();
    assert.deepEqual(p1.map((n) => [n.item, n.text]), [["A", "cảnh 3\nquay lại"]]);
    // Sửa thêm trong lúc plugin ghi → ack phiên bản cũ bị bỏ qua.
    a.send({ type: "setNote", item: "A", text: "cảnh 4" });
    await sleep(50);
    assert.equal(await ack([{ item: "A", at: p1[0].at, ok: true }]), 0);
    const p2 = await pending();
    assert.equal(p2[0].text, "cảnh 4");
    assert.equal(await ack([{ item: "A", at: p2[0].at, ok: true }]), 1);
    await sleep(50);
    assert.equal(b.last("note").note.applied, true);
    assert.deepEqual(await pending(), []);
    // client mới thấy lớp phủ trong snapshot
    const c = await s.client();
    await sleep(50);
    assert.equal(c.msgs[0].notes.A.text, "cảnh 4");
    // live sync publish manifest có annotation mới → lớp phủ được dọn
    await put("cảnh 4");
    await sleep(100);
    assert.deepEqual(b.last("notes").notes, {});
    await sleep(400);
    assert.deepEqual(JSON.parse(readFileSync(join(s.root, "shares", ID, "live.json"), "utf8")).notes, {});
    // Plugin báo item không còn trong Eagle → bỏ ghi chú.
    a.send({ type: "setNote", item: "B", text: "xoá rồi" });
    await sleep(50);
    const p3 = await pending();
    assert.equal(await ack([{ item: "B", at: p3[0].at, ok: false }]), 1);
    await sleep(50);
    assert.equal(b.last("note").note, null);
    for (const x of [a, b, c]) x.ws.close();
    await sleep(50);
  } finally {
    s.close();
  }
});

test("ghi chú: chặn ghi đè ngầm, người đang sửa, conflict với Eagle", async () => {
  const s = await setup();
  withAuth(s.server);
  const put = (annA = "") =>
    s.admin("PUT", `/api/admin/shares/${ID}/manifest`, {
      title: "t",
      options: { production: true },
      root: { id: "R", name: "R", items: ["A", "B"], children: [] },
      items: { A: { name: "a", ext: "png", annotation: annA }, B: { name: "b", ext: "png" } },
    });
  const pending = async () => (await (await s.admin("GET", `/api/admin/shares/${ID}/notes`)).json()).notes;
  const ack = async (acks) => (await (await s.admin("POST", `/api/admin/shares/${ID}/notes/ack`, { acks })).json()).acked;
  try {
    await put("gốc");
    const a = await s.client();
    const b = await s.client();
    a.send({ type: "hello", id: "clientA1", name: "An" });
    b.send({ type: "hello", id: "clientB1", name: "Bình" });
    await sleep(50);
    // Người đang sửa
    a.send({ type: "editing", item: "A" });
    await sleep(50);
    assert.deepEqual(b.last("editing"), { type: "editing", item: "A", editors: [{ id: "clientA1", name: "An" }] });
    const c = await s.client();
    await sleep(50);
    assert.deepEqual(c.msgs[0].editing, { A: [{ id: "clientA1", name: "An" }] });
    // Hai người cùng sửa từ bản "gốc": Bình lưu trước, An lưu sau → An nhận conflict, không ghi đè.
    b.send({ type: "setNote", item: "A", text: "bản Bình", base: "gốc" });
    await sleep(50);
    a.send({ type: "setNote", item: "A", text: "bản An", base: "gốc" });
    await sleep(50);
    assert.deepEqual(a.last("noteConflict"), { type: "noteConflict", item: "A", mine: "bản An", theirs: { text: "bản Bình", by: "Bình", at: a.last("note").note.at, fromEagle: false } });
    assert.equal(b.last("note").note.text, "bản Bình");
    // An chọn ghi đè
    a.send({ type: "setNote", item: "A", text: "bản An", base: "gốc", force: true });
    a.send({ type: "editing", item: null });
    await sleep(50);
    assert.equal(b.last("note").note.text, "bản An");
    assert.deepEqual(b.last("editing").editors, []);
    // Plugin: Eagle vẫn là "gốc" → ghi được. Rồi lần sửa sau dựa trên bản đã vào Eagle.
    const p1 = await pending();
    assert.equal(p1[0].eagleBase, "gốc");
    await ack([{ item: "A", at: p1[0].at, ok: true }]);
    a.send({ type: "setNote", item: "A", text: "bản An 2", base: "bản An" });
    await sleep(50);
    const p2 = await pending();
    assert.equal(p2[0].eagleBase, "bản An");
    // Trong lúc đó ai đó sửa trong Eagle → plugin không ghi đè, báo conflict.
    assert.equal(await ack([{ item: "A", at: p2[0].at, ok: false, conflict: true, eagle: "sửa trong Eagle\r\n" }]), 1);
    await sleep(50);
    assert.deepEqual(b.last("note").note.conflict.eagle, "sửa trong Eagle");
    assert.deepEqual(await pending(), []); // conflict không được ghi tiếp
    // Chọn "Giữ bản web" = setNote force → lần ghi sau dựa trên bản Eagle hiện tại.
    a.send({ type: "setNote", item: "A", text: "bản An 2", force: true });
    await sleep(50);
    const p3 = await pending();
    assert.equal(p3[0].eagleBase, "sửa trong Eagle");
    assert.equal(b.last("note").note.conflict, undefined);
    // Conflict lần nữa, lần này chọn lấy bản Eagle.
    await ack([{ item: "A", at: p3[0].at, ok: false, conflict: true, eagle: "Eagle lần 2" }]);
    a.send({ type: "resolveNote", item: "A" });
    await sleep(50);
    assert.deepEqual([b.last("note").note.text, b.last("note").note.applied, b.last("note").note.by], ["Eagle lần 2", true, "Eagle"]);
    assert.deepEqual(await pending(), []);
    await put("Eagle lần 2");
    await sleep(100);
    assert.deepEqual(b.last("notes").notes, {});
    for (const x of [a, b, c]) x.ws.close();
    await sleep(50);
  } finally {
    s.close();
  }
});

test("status ↔ tag Eagle: plugin ghi tag, sửa tag trong Eagle thì web đổi theo", async () => {
  const s = await setup();
  withAuth(s.server);
  const put = (tagsA = [], tagsB = []) =>
    s.admin("PUT", `/api/admin/shares/${ID}/manifest`, {
      title: "t",
      options: { production: true },
      root: { id: "R", name: "R", items: ["A", "B"], children: [] },
      items: { A: { name: "a", ext: "png", tags: tagsA }, B: { name: "b", ext: "png", tags: tagsB } },
    });
  const sync = async () => (await (await s.admin("GET", `/api/admin/shares/${ID}/eagle-sync`)).json());
  const ack = async (body) => (await (await s.admin("POST", `/api/admin/shares/${ID}/eagle-sync/ack`, body)).json());
  try {
    await put();
    const a = await s.client();
    await sleep(50);
    a.send({ type: "setStatus", item: "A", status: "done" });
    await sleep(50);
    // Manifest cũ (chưa có tag) không được xoá status chưa vào Eagle.
    await put();
    await sleep(80);
    assert.equal(a.last("set").status, "done");
    const p = (await sync()).statuses;
    assert.deepEqual(p.map((x) => [x.item, x.status]), [["A", "done"]]);
    assert.deepEqual(await ack({ statuses: [{ item: "A", at: p[0].at, ok: true }] }), { ok: true, notes: 0, statuses: 1 });
    assert.deepEqual((await sync()).statuses, []);
    // Live sync publish (đã có tag) → giữ nguyên. Rồi ai đó gắn "Tạm hoãn" cho B trong Eagle.
    await put(["Đã làm", "x"], ["Tạm hoãn"]);
    await sleep(80);
    assert.deepEqual([a.last("set").item, a.last("set").status, a.last("set").from], ["B", "hold", "eagle"]);
    // Gỡ tag của A trong Eagle → về "chưa làm".
    await put(["x"], ["Tạm hoãn"]);
    await sleep(80);
    assert.deepEqual([a.last("set").item, a.last("set").status], ["A", "todo"]);
    await sleep(400);
    const saved = JSON.parse(readFileSync(join(s.root, "shares", ID, "live.json"), "utf8"));
    assert.deepEqual([saved.statuses, saved.statusPending, saved.statusV], [{ B: "hold" }, {}, 1]);
    a.ws.close();
    await sleep(50);
  } finally {
    s.close();
  }
});
