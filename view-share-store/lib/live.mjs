/**
 * live.mjs — realtime của View Share chạy trên kho (Worker chỉ chuyển socket qua VPC):
 * status quay/chụp từng item, Sync view (một người dẫn view, người khác theo) và tin báo
 * manifest đổi. Mỗi share một "room"; dữ liệu bền ở shares/<id>/live.json (xoá cùng share).
 *
 *   createLive({ root, getManifest }) → { join(id, conn), manifestChanged(id, info),
 *     pendingNotes(id), ackNotes(id, acks), importStatuses(id, statuses), rooms }
 *
 * conn: WsConn (lib/ws.mjs). Server gửi ngay { type: "snapshot", statuses, notes, sync }.
 * Client gửi text "ping" → "pong", hoặc JSON:
 *   setStatus { item, status }  "todo"|"done"|"hold" → broadcast { type: "set", item, status, at }
 *     Status ↔ tag "Đã làm"/"Tạm hoãn" trong Eagle: plugin ghi tag (pendingStatuses →
 *     ackStatuses); manifest mới có tag khác (sửa trong Eagle) → status theo Eagle.
 *   setNote { item, text, base?, force? } → broadcast { type: "note", item, note: { text, by, at,
 *     applied, conflict? } }. base = bản người dùng bắt đầu sửa; khác bản hiện tại (có người
 *     lưu trước) → chỉ trả { type: "noteConflict", item, mine, theirs } cho người gửi;
 *     force = người dùng đã chọn ghi đè. resolveNote { item } = lấy bản Eagle khi conflict.
 *   editing { item | null } → broadcast { type: "editing", item, editors: [{ id, name }] }
 *     Ghi chú web là lớp phủ lên annotation trong manifest cho tới khi plugin Eagle ghi vào
 *     item (pendingNotes → ackNotes) và manifest mới phản ánh nó (manifestChanged xoá lớp
 *     phủ, broadcast { type: "notes", notes }).
 *   hello { id, name } · lead · follow { on } · view { view } · release · request ·
 *   answer { reqId, ok }  — giống hệt giao thức cũ (xem README Worker, mục Sync view)
 * hello: tên trùng (không phân biệt hoa thường) với người khác trong share → { type: "nameTaken" }
 *   và giữ tên cũ/tên khách; hợp lệ → { type: "helloOk", name }. Tên trống → "Khách <4 ký tự id>".
 * media { media: { i, t, paused, rate } } (chỉ chủ; RAM, không lưu đĩa) → người khác nhận
 *   { type: "media", media: { …, age: 0 } }; sync.media là bản mới nhất kèm age (ms) để người
 *   vào theo sau cộng thêm thời gian đã phát. Đổi/kết thúc chủ thì media = null.
 * Server → client: sync { sync, ended?, handover? } · view · media · request · requestSent ·
 *   requestClosed · answer · manifest { updatedAt } | { deleted } · error { message, item? }
 * Chủ mất kết nối giữ quyền LEADER_GRACE_MS; lời xin hết hạn sau REQUEST_TTL_MS (chỉ trong RAM).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const STATUSES = ["todo", "done", "hold"];
/** Status ↔ tag trên item trong Eagle (không có tag = chưa làm). Plugin dùng đúng tên này. */
export const STATUS_TAGS = { done: "Đã làm", hold: "Tạm hoãn" };
export const statusFromTags = (tags) =>
  Array.isArray(tags) ? (tags.includes(STATUS_TAGS.done) ? "done" : tags.includes(STATUS_TAGS.hold) ? "hold" : "todo") : "todo";
const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
export const LEADER_GRACE_MS = 20000;
export const REQUEST_TTL_MS = 60000;
const MAX_VIEW_BYTES = 8192;
const SAVE_DELAY_MS = 300;
export const MAX_NOTE_CHARS = 4000;

/** Chuẩn hoá ghi chú: NFC, xuống dòng \n, bỏ khoảng trắng cuối, tối đa MAX_NOTE_CHARS. */
export const cleanNote = (s) =>
  String(s ?? "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/\s+$/, "").slice(0, MAX_NOTE_CHARS);
/** Lớp phủ gửi cho client (không lộ trường nội bộ). */
const publicNote = (n) => ({
  text: n.text,
  by: n.by,
  at: n.at,
  applied: Boolean(n.applied),
  ...(n.conflict ? { conflict: { eagle: n.conflict.eagle, at: n.conflict.at } } : {}),
});
const publicNotes = (notes) => Object.fromEntries(Object.entries(notes).map(([k, n]) => [k, publicNote(n)]));

const cleanName = (s) => String(s || "").normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 40);
/** Khoá so trùng tên: không phân biệt hoa thường, giữ dấu ("An" ≠ "Ân"). */
const nameKey = (s) => cleanName(s).toLocaleLowerCase("vi");

export const createLive = ({ root, getManifest, leaderGraceMs = LEADER_GRACE_MS }) => {
  const rooms = new Map(); // id → room

  const file = (id) => join(root, "shares", id, "live.json");

  const loadRoom = async (id) => {
    let room = rooms.get(id);
    if (room) return room.ready.then(() => room);
    room = { id, conns: new Set(), statuses: {}, stPending: {}, notes: {}, leader: null, view: null, media: null, reqs: new Map(), grace: null, saveTimer: null, gone: false };
    rooms.set(id, room);
    room.ready = (async () => {
      try {
        const d = JSON.parse(await readFile(file(id), "utf8"));
        room.statuses = d.statuses || {};
        room.stPending = d.statusPending || {};
        // live.json trước khi có đồng bộ status ↔ Eagle: status đang có phải được ghi vào
        // Eagle trước, không thì manifest (chưa có tag) sẽ xoá mất chúng.
        if (!d.statusV) for (const [item, st] of Object.entries(room.statuses)) room.stPending[item] = { status: st, at: Date.now(), applied: 0 };
        room.notes = d.notes || {};
        room.leader = d.leader || null;
        room.view = d.view || null;
      } catch {
        /* chưa có live.json */
      }
      // Kho vừa khởi động lại: chủ cũ có LEADER_GRACE_MS để nối lại.
      if (room.leader) armGrace(room);
    })();
    await room.ready;
    return room;
  };

  const save = (room) => {
    if (room.gone) return;
    clearTimeout(room.saveTimer);
    room.saveTimer = setTimeout(async () => {
      if (room.gone) return;
      try {
        await mkdir(join(root, "shares", room.id), { recursive: true });
        const tmp = `${file(room.id)}.tmp`;
        await writeFile(tmp, JSON.stringify({ statusV: 1, statuses: room.statuses, statusPending: room.stPending, notes: room.notes, leader: room.leader, view: room.view }), "utf8");
        await rename(tmp, file(room.id));
      } catch (err) {
        console.error(`live ${room.id}: lưu lỗi`, err);
      }
    }, SAVE_DELAY_MS);
  };

  const send = (conn, msg) => conn.send(typeof msg === "string" ? msg : JSON.stringify(msg));
  const broadcast = (room, msg, { except, to } = {}) => {
    const text = JSON.stringify(msg);
    for (const c of room.conns) if (c !== except && (!to || c.cid === to)) send(c, text);
  };

  /** Trạng thái video của chủ; age = ms từ lúc nhận (người vào sau tự cộng thêm khi đang phát). */
  const mediaOut = (room) => (room.media ? { ...room.media.m, age: Date.now() - room.media.ts } : null);
  const syncState = (room) => {
    const L = room.leader;
    const live = [...room.conns];
    return {
      leader: L,
      online: Boolean(L && live.some((c) => c.cid === L.id)),
      followers: new Set(live.filter((c) => c.follow && c.cid && c.cid !== L?.id).map((c) => c.cid)).size,
      view: L ? room.view : null,
      media: L ? mediaOut(room) : null,
    };
  };
  /** Ai đang mở ô sửa ghi chú: item → [{ id, name }] (mỗi người một lần dù nhiều tab). */
  const editorsOf = (room, item) => {
    const seen = new Map();
    for (const c of room.conns) if (c.cid && c.editing === item && !seen.has(c.cid)) seen.set(c.cid, { id: c.cid, name: c.name || "" });
    return [...seen.values()];
  };
  const allEditors = (room) => {
    const out = {};
    for (const item of new Set([...room.conns].map((c) => c.editing).filter(Boolean))) out[item] = editorsOf(room, item);
    return out;
  };
  const broadcastEditors = (room, item) => broadcast(room, { type: "editing", item, editors: editorsOf(room, item) });

  const broadcastSync = (room, extra = {}) => broadcast(room, { type: "sync", sync: syncState(room), ...extra });

  const dropRequests = (room, reason) => {
    for (const [reqId, r] of room.reqs) broadcast(room, { type: "answer", reqId, ok: false, reason }, { to: r.fromId });
    room.reqs.clear();
  };

  const endSync = (room, reason) => {
    room.leader = null;
    room.view = null;
    room.media = null;
    clearTimeout(room.grace);
    dropRequests(room, reason);
    for (const c of room.conns) c.follow = false;
    save(room);
    broadcastSync(room, { ended: reason });
  };

  function armGrace(room) {
    clearTimeout(room.grace);
    room.grace = setTimeout(() => {
      const L = room.leader;
      if (L && ![...room.conns].some((c) => c.cid === L.id)) endSync(room, `${L.name} đã rời, sync view kết thúc.`);
    }, leaderGraceMs);
    room.grace.unref?.();
  }

  const setLeader = (room, conn) => {
    room.leader = { id: conn.cid, name: conn.name };
    room.media = null;
    conn.follow = false;
    save(room);
    broadcastSync(room);
  };

  const onMessage = async (room, conn, text) => {
    if (text === "ping") return send(conn, "pong");
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const L = room.leader;
    const isLeader = Boolean(conn.cid && L?.id === conn.cid);
    const err = (message, extra = {}) => send(conn, { type: "error", message, ...extra });

    switch (msg.type) {
      case "setStatus": {
        const item = String(msg.item || "");
        if (!STATUSES.includes(msg.status)) return err(`status phải là ${STATUSES.join("/")}`, { item });
        const m = await getManifest(room.id);
        if (m?.options?.production !== true) return err("Folder chưa bật dùng cho sản xuất", { item });
        if (!m?.items?.[item]) return err("không có item này trong share", { item });
        if (msg.status === "todo") delete room.statuses[item];
        else room.statuses[item] = msg.status;
        // Chờ plugin ghi tag vào Eagle; "at" tăng dần để xác nhận đúng lần đổi.
        const at = Math.max(Date.now(), (room.stPending[item]?.at || 0) + 1);
        room.stPending[item] = { status: msg.status, at, applied: 0 };
        save(room);
        return broadcast(room, { type: "set", item, status: msg.status, at });
      }
      case "setNote": {
        const item = String(msg.item || "");
        const m = await getManifest(room.id);
        if (m?.options?.production !== true) return err("Ghi chú chỉ được xem khi chưa bật sản xuất", { item, note: true });
        if (!m?.items?.[item]) return err("không có item này trong share", { item, note: true });
        if (String(msg.text ?? "").length > MAX_NOTE_CHARS + 100) return err(`ghi chú tối đa ${MAX_NOTE_CHARS} ký tự`, { item, note: true });
        const text = cleanNote(msg.text);
        const annotation = cleanNote(m.items[item].annotation);
        const cur = room.notes[item];
        const effective = cur ? cur.text : annotation;
        // Kiểm tra phiên bản: người này bắt đầu sửa từ một bản đã cũ (có người lưu bản khác
        // trong lúc đó) → không lưu, trả cả hai bản để người dùng chọn. force = đã chọn ghi đè.
        if (msg.base !== undefined && !msg.force && cleanNote(msg.base) !== effective && text !== effective) {
          return send(conn, {
            type: "noteConflict",
            item,
            mine: text,
            theirs: { text: effective, by: cur ? cur.by : "", at: cur ? cur.at : m.updatedAt || 0, fromEagle: !cur },
          });
        }
        if (!cur && text === annotation) return send(conn, { type: "note", item, note: null });
        if (cur && cur.text === text && !cur.conflict) return send(conn, { type: "note", item, note: publicNote(cur) });
        // Mỗi lần sửa có "at" riêng (tăng dần) để plugin xác nhận đúng phiên bản đã ghi vào Eagle.
        const at = Math.max(Date.now(), (cur?.at || 0) + 1);
        // Bản trong Eagle mà bản web này dựa vào: plugin chỉ ghi khi Eagle vẫn đúng như vậy.
        const eagleBase = !cur ? annotation : cur.conflict ? cur.conflict.eagle : cur.applied ? cur.text : cur.eagleBase;
        room.notes[item] = { text, by: conn.name || "", at, applied: 0, eagleBase };
        save(room);
        return broadcast(room, { type: "note", item, note: publicNote(room.notes[item]) });
      }
      case "resolveNote": {
        // Conflict với Eagle, người dùng chọn lấy bản trong Eagle (giữ bản web = setNote force).
        const item = String(msg.item || "");
        const m = await getManifest(room.id);
        if (m?.options?.production !== true) return err("Ghi chú chỉ được xem khi chưa bật sản xuất", { item, note: true });
        const cur = room.notes[item];
        if (!cur?.conflict) return undefined;
        const now = Date.now();
        room.notes[item] = { text: cur.conflict.eagle, by: "Eagle", at: Math.max(now, cur.at + 1), applied: now, eagleBase: cur.conflict.eagle };
        save(room);
        return broadcast(room, { type: "note", item, note: publicNote(room.notes[item]) });
      }
      case "editing": {
        // Đang mở ô sửa ghi chú của item nào (null = đóng) → người khác thấy "X đang sửa…".
        if (!conn.cid) return undefined;
        const item = msg.item ? String(msg.item).slice(0, 64) : null;
        if (item && !room.production) return undefined;
        const prev = conn.editing || null;
        if (prev === item) return undefined;
        conn.editing = item;
        if (prev) broadcastEditors(room, prev);
        if (item) broadcastEditors(room, item);
        return undefined;
      }
      case "hello": {
        if (!ID_RE.test(String(msg.id || ""))) return err("clientId không hợp lệ");
        conn.cid = msg.id;
        // Tên không được trùng với người khác trong share (kể cả chủ đang tạm mất kết nối).
        const takenBy = (name) =>
          [...room.conns].some((c) => c !== conn && c.cid && c.cid !== conn.cid && c.name && nameKey(c.name) === nameKey(name)) ||
          Boolean(L && L.id !== conn.cid && nameKey(L.name) === nameKey(name));
        const wanted = cleanName(msg.name);
        if (wanted && takenBy(wanted)) {
          // Giữ tên cũ của kết nối này nếu còn hợp lệ, không thì tên khách.
          if (!conn.name || takenBy(conn.name)) conn.name = "";
          send(conn, { type: "nameTaken", name: wanted });
        } else if (wanted) {
          conn.name = wanted;
        }
        if (!conn.name) {
          const base = `Khách ${conn.cid.slice(0, 4)}`;
          let guest = base;
          for (let n = 2; takenBy(guest); n++) guest = `${base} (${n})`;
          conn.name = guest;
        }
        if (!wanted || conn.name === wanted) send(conn, { type: "helloOk", name: conn.name });
        if (L?.id === conn.cid) {
          clearTimeout(room.grace);
          if (L.name !== conn.name) {
            room.leader = { ...L, name: conn.name };
            save(room);
          }
        }
        return broadcastSync(room);
      }
      case "follow":
        if (!conn.cid) return err("chưa hello");
        conn.follow = Boolean(msg.on) && !isLeader;
        return broadcastSync(room);
      case "lead":
        if (!conn.cid) return err("chưa hello");
        if (isLeader) return undefined;
        if (L) return err(`${L.name} đang làm chủ sync view — gửi lời xin làm chủ.`);
        return setLeader(room, conn);
      case "view": {
        if (!isLeader || !msg.view || typeof msg.view !== "object") return undefined;
        if (JSON.stringify(msg.view).length > MAX_VIEW_BYTES) return undefined;
        room.view = msg.view;
        save(room);
        return broadcast(room, { type: "view", view: msg.view }, { except: conn });
      }
      case "media": {
        // Video của chủ: play/pause/tua/tốc độ + vị trí định kỳ. Không lưu đĩa (chỉ có nghĩa lúc đang xem).
        const m = msg.media;
        if (!isLeader || !m || typeof m !== "object") return undefined;
        const t = Number(m.t);
        const rate = Number(m.rate) || 1;
        if (typeof m.i !== "string" || m.i.length > 80 || !Number.isFinite(t) || t < 0 || rate < 0.0625 || rate > 16) return undefined;
        const clean = { i: m.i, t, paused: Boolean(m.paused), rate };
        room.media = { m: clean, ts: Date.now() };
        return broadcast(room, { type: "media", media: { ...clean, age: 0 } }, { except: conn });
      }
      case "release":
        if (isLeader) endSync(room, `${conn.name} đã dừng sync view.`);
        return undefined;
      case "request": {
        if (!conn.cid) return err("chưa hello");
        if (!L) return setLeader(room, conn);
        if (isLeader) return undefined;
        if (!syncState(room).online) return err(`${L.name} đang mất kết nối, thử lại sau.`);
        const now = Date.now();
        for (const [id, r] of room.reqs) if (r.at < now - REQUEST_TTL_MS) room.reqs.delete(id);
        let reqId = [...room.reqs].find(([, r]) => r.fromId === conn.cid)?.[0];
        if (!reqId) {
          reqId = randomUUID();
          room.reqs.set(reqId, { fromId: conn.cid, fromName: conn.name, at: now });
        }
        broadcast(room, { type: "request", reqId, from: { id: conn.cid, name: conn.name }, ttl: REQUEST_TTL_MS }, { to: L.id });
        return send(conn, { type: "requestSent", reqId, to: L.name, ttl: REQUEST_TTL_MS });
      }
      case "answer": {
        if (!isLeader) return undefined;
        const reqId = String(msg.reqId || "");
        const r = room.reqs.get(reqId);
        room.reqs.delete(reqId);
        broadcast(room, { type: "requestClosed", reqId }, { to: conn.cid });
        if (!r || r.at < Date.now() - REQUEST_TTL_MS - 5000) return err("Lời xin đã hết hạn.");
        if (!msg.ok) return broadcast(room, { type: "answer", reqId, ok: false, by: conn.name }, { to: r.fromId });
        room.leader = { id: r.fromId, name: r.fromName };
        room.media = null;
        save(room);
        // Chủ mới thôi "theo", chủ cũ tự chuyển sang theo chủ mới.
        for (const c of room.conns) {
          if (c.cid === r.fromId) c.follow = false;
          else if (c.cid === conn.cid) c.follow = true;
        }
        broadcast(room, { type: "answer", reqId, ok: true, by: conn.name }, { to: r.fromId });
        dropRequests(room, `${conn.name} đã chuyển quyền chủ cho ${r.fromName}.`);
        return broadcastSync(room, { handover: { from: conn.name, to: r.fromName } });
      }
      default:
        return undefined;
    }
  };

  const onClose = (room, conn) => {
    room.conns.delete(conn);
    if (conn.editing) broadcastEditors(room, conn.editing);
    const L = room.leader;
    if (L && conn.cid === L.id && ![...room.conns].some((c) => c.cid === L.id)) armGrace(room);
    broadcastSync(room);
    // Room trống, không có chủ → bỏ khỏi RAM (dữ liệu đã ở live.json).
    if (!room.conns.size && !room.leader) {
      clearTimeout(room.saveTimer);
      if (!room.gone) save(room);
      setTimeout(() => !room.conns.size && rooms.get(room.id) === room && !room.leader && rooms.delete(room.id), SAVE_DELAY_MS * 2).unref?.();
    }
  };

  const joinRoom = async (id, conn, production) => {
    const room = await loadRoom(id);
    room.production ??= production;
    if (room.gone) room.gone = false;
    room.conns.add(conn);
    conn.on("message", (text) => onMessage(room, conn, text).catch((e) => console.error(`live ${id}:`, e)));
    conn.on("close", () => onClose(room, conn));
    send(conn, { type: "snapshot", hub: "kuro", statuses: production ? room.statuses : {}, notes: publicNotes(room.notes), editing: allEditors(room), sync: syncState(room) });
  };

  /** Bỏ room khỏi RAM nếu không ai dùng (dữ liệu đã/đang ghi ra live.json). */
  const maybeUnload = (room) => {
    if (room.conns.size || room.leader) return;
    setTimeout(() => !room.conns.size && rooms.get(room.id) === room && !room.leader && rooms.delete(room.id), SAVE_DELAY_MS * 2).unref?.();
  };

  /** Ghi chú web chưa vào Eagle (plugin lấy về). → [{ item, text, at }] */
  const pendingNotes = async (id) => {
    const room = await loadRoom(id);
    const out = Object.entries(room.notes)
      .filter(([, n]) => !n.applied && !n.conflict)
      .map(([item, n]) => ({ item, text: n.text, at: n.at, ...(n.eagleBase !== undefined ? { eagleBase: n.eagleBase } : {}) }));
    maybeUnload(room);
    return out;
  };

  /**
   * Plugin báo kết quả: acks = [{ item, at, ok, conflict?, eagle? }]. Chỉ nhận đúng phiên bản
   * "at" (sửa thêm trong lúc plugin ghi thì giữ chờ lượt sau). ok=false (item không còn
   * trong Eagle) → bỏ ghi chú đó. conflict=true (annotation trong Eagle đã bị sửa khác bản
   * web dựa vào; plugin KHÔNG ghi đè) → giữ cả hai, web hiện để người dùng chọn.
   */
  const ackNotes = async (id, acks) => {
    const room = await loadRoom(id);
    let n = 0;
    for (const a of Array.isArray(acks) ? acks : []) {
      const cur = room.notes[String(a?.item || "")];
      if (!cur || cur.at !== a.at || cur.applied) continue;
      if (a.conflict) cur.conflict = { eagle: cleanNote(a.eagle), at: Date.now() };
      else if (a.ok === false) delete room.notes[a.item];
      else cur.applied = Date.now();
      n++;
      broadcast(room, { type: "note", item: a.item, note: room.notes[a.item] ? publicNote(cur) : null });
    }
    if (n) save(room);
    maybeUnload(room);
    return n;
  };

  /** Status đổi trên web chưa vào Eagle (plugin ghi tag). → [{ item, status, at }] */
  const pendingStatuses = async (id) => {
    const room = await loadRoom(id);
    const out = Object.entries(room.stPending).filter(([, p]) => !p.applied).map(([item, p]) => ({ item, status: p.status, at: p.at }));
    maybeUnload(room);
    return out;
  };

  /** Plugin đã ghi tag: acks = [{ item, at, ok }] (ok=false: item không còn trong Eagle). */
  const ackStatuses = async (id, acks) => {
    const room = await loadRoom(id);
    let n = 0;
    for (const a of Array.isArray(acks) ? acks : []) {
      const p = room.stPending[String(a?.item || "")];
      if (!p || p.at !== a.at || p.applied) continue;
      if (a.ok === false) delete room.stPending[a.item];
      else p.applied = Date.now();
      n++;
    }
    if (n) save(room);
    maybeUnload(room);
    return n;
  };

  /**
   * Manifest mới (tag status lấy từ Eagle): status chưa vào Eagle thì giữ bản web; đã vào
   * Eagle trước lần ghi này thì bỏ khỏi hàng chờ; còn lại theo tag trong Eagle (ai đó gắn/
   * gỡ tag "Đã làm"/"Tạm hoãn" trong Eagle → web đổi theo).
   */
  const reconcileStatuses = (room, m, updatedAt) => {
    let changed = false;
    for (const [item, it] of Object.entries(m?.items || {})) {
      const p = room.stPending[item];
      if (p) {
        if (!p.applied || updatedAt < p.applied) continue;
        delete room.stPending[item];
        changed = true;
      }
      const tagSt = statusFromTags(it.tags);
      if (tagSt === (room.statuses[item] || "todo")) continue;
      if (tagSt === "todo") delete room.statuses[item];
      else room.statuses[item] = tagSt;
      changed = true;
      broadcast(room, { type: "set", item, status: tagSt, at: Date.now(), from: "eagle" });
    }
    return changed;
  };

  /** Manifest mới: lớp phủ nào đã khớp annotation (hoặc đã vào Eagle trước lần ghi này) thì bỏ. */
  const reconcileNotes = async (id, updatedAt, productionOnly) => {
    const room = await loadRoom(id);
    if (room.gone) return maybeUnload(room);
    const m = await getManifest(id);
    const production = m?.options?.production === true;
    // An options-only change carries no newer Eagle tags or annotations.
    if (production && reconcileStatuses(room, m, productionOnly ? 0 : updatedAt)) save(room);
    // Restore pending edits when production is re-enabled without reconnecting Sync View.
    if (room.production !== production) {
      room.production = production;
      if (!production) for (const c of room.conns) c.editing = null;
      broadcast(room, { type: "statuses", statuses: production ? room.statuses : {} });
    }
    if (productionOnly || !Object.keys(room.notes).length) return maybeUnload(room);
    let changed = false;
    for (const [item, n] of Object.entries(room.notes)) {
      const it = m?.items?.[item];
      if (!it || cleanNote(it.annotation) === n.text || (n.applied && updatedAt >= n.applied)) {
        delete room.notes[item];
        changed = true;
      } else if (n.conflict && cleanNote(it.annotation) !== n.conflict.eagle) {
        // Đang conflict mà Eagle lại sửa tiếp → hiện bản Eagle mới nhất để chọn.
        n.conflict = { eagle: cleanNote(it.annotation), at: Date.now() };
        changed = true;
      }
    }
    if (changed) {
      save(room);
      broadcast(room, { type: "notes", notes: publicNotes(room.notes) });
    }
    maybeUnload(room);
  };

  /** Kho vừa ghi manifest / ngừng share. */
  const manifestChanged = (id, info) => {
    const room = rooms.get(id);
    // Mã share cố định theo folder: share lại sau khi ngừng thì room cũ hoạt động lại.
    if (room?.gone && !info.deleted) room.gone = false;
    if (!info.deleted && info.updatedAt) {
      // Chạy sau tin báo manifest: client tải manifest mới rồi nhận lớp phủ đã dọn.
      reconcileNotes(id, info.updatedAt, info.productionOnly).catch((e) => console.error(`live ${id}: đối chiếu với manifest lỗi`, e));
    }
    if (!room) return;
    broadcast(room, { type: "manifest", ...info });
    if (info.deleted) {
      // Thư mục share đã bị xoá cùng live.json; mã share không dùng lại.
      room.gone = true;
      clearTimeout(room.saveTimer);
      clearTimeout(room.grace);
      room.statuses = {};
      room.stPending = {};
      room.notes = {};
      room.leader = null;
      room.view = null;
      room.reqs.clear();
    }
  };

  /** Nhập status từ nơi khác (admin), không ghi đè status đang có. */
  const importStatuses = async (id, statuses) => {
    const room = await loadRoom(id);
    let n = 0;
    for (const [item, st] of Object.entries(statuses || {})) {
      if (!STATUSES.includes(st) || st === "todo" || room.statuses[item]) continue;
      room.statuses[item] = st;
      room.stPending[item] = { status: st, at: Date.now(), applied: 0 };
      n++;
    }
    if (n) {
      room.gone = false;
      save(room);
      for (const c of room.conns) send(c, { type: "snapshot", hub: "kuro", statuses: room.statuses, notes: publicNotes(room.notes), sync: syncState(room) });
    }
    return n;
  };

  return { join: joinRoom, manifestChanged, importStatuses, pendingNotes, ackNotes, pendingStatuses, ackStatuses, rooms };
};
