/**
 * live.mjs — realtime của View Share chạy trên kho (Worker chỉ chuyển socket qua VPC):
 * status quay/chụp từng item, Sync view (một người dẫn view, người khác theo) và tin báo
 * manifest đổi. Mỗi share một "room"; dữ liệu bền ở shares/<id>/live.json (xoá cùng share).
 *
 *   createLive({ root, getManifest }) → { join(id, conn), manifestChanged(id, info), rooms }
 *
 * conn: WsConn (lib/ws.mjs). Server gửi ngay { type: "snapshot", statuses, sync }.
 * Client gửi text "ping" → "pong", hoặc JSON:
 *   setStatus { item, status }  "todo"|"done"|"hold" → broadcast { type: "set", item, status, at }
 *   hello { id, name } · lead · follow { on } · view { view } · release · request ·
 *   answer { reqId, ok }  — giống hệt giao thức cũ (xem README Worker, mục Sync view)
 * hello: tên trùng (không phân biệt hoa thường) với người khác trong share → { type: "nameTaken" }
 *   và giữ tên cũ/tên khách; hợp lệ → { type: "helloOk", name }. Tên trống → "Khách <4 ký tự id>".
 * Server → client: sync { sync, ended?, handover? } · view · request · requestSent ·
 *   requestClosed · answer · manifest { updatedAt } | { deleted } · error { message, item? }
 * Chủ mất kết nối giữ quyền LEADER_GRACE_MS; lời xin hết hạn sau REQUEST_TTL_MS (chỉ trong RAM).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const STATUSES = ["todo", "done", "hold"];
const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
export const LEADER_GRACE_MS = 20000;
export const REQUEST_TTL_MS = 60000;
const MAX_VIEW_BYTES = 8192;
const SAVE_DELAY_MS = 300;

const cleanName = (s) => String(s || "").normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 40);
/** Khoá so trùng tên: không phân biệt hoa thường, giữ dấu ("An" ≠ "Ân"). */
const nameKey = (s) => cleanName(s).toLocaleLowerCase("vi");

export const createLive = ({ root, getManifest, leaderGraceMs = LEADER_GRACE_MS }) => {
  const rooms = new Map(); // id → room

  const file = (id) => join(root, "shares", id, "live.json");

  const loadRoom = async (id) => {
    let room = rooms.get(id);
    if (room) return room.ready.then(() => room);
    room = { id, conns: new Set(), statuses: {}, leader: null, view: null, reqs: new Map(), grace: null, saveTimer: null, gone: false };
    rooms.set(id, room);
    room.ready = (async () => {
      try {
        const d = JSON.parse(await readFile(file(id), "utf8"));
        room.statuses = d.statuses || {};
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
        await writeFile(tmp, JSON.stringify({ statuses: room.statuses, leader: room.leader, view: room.view }), "utf8");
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

  const syncState = (room) => {
    const L = room.leader;
    const live = [...room.conns];
    return {
      leader: L,
      online: Boolean(L && live.some((c) => c.cid === L.id)),
      followers: new Set(live.filter((c) => c.follow && c.cid && c.cid !== L?.id).map((c) => c.cid)).size,
      view: L ? room.view : null,
    };
  };
  const broadcastSync = (room, extra = {}) => broadcast(room, { type: "sync", sync: syncState(room), ...extra });

  const dropRequests = (room, reason) => {
    for (const [reqId, r] of room.reqs) broadcast(room, { type: "answer", reqId, ok: false, reason }, { to: r.fromId });
    room.reqs.clear();
  };

  const endSync = (room, reason) => {
    room.leader = null;
    room.view = null;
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
        if (!m?.items?.[item]) return err("không có item này trong share", { item });
        if (msg.status === "todo") delete room.statuses[item];
        else room.statuses[item] = msg.status;
        save(room);
        return broadcast(room, { type: "set", item, status: msg.status, at: Date.now() });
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

  const joinRoom = async (id, conn) => {
    const room = await loadRoom(id);
    if (room.gone) room.gone = false;
    room.conns.add(conn);
    conn.on("message", (text) => onMessage(room, conn, text).catch((e) => console.error(`live ${id}:`, e)));
    conn.on("close", () => onClose(room, conn));
    send(conn, { type: "snapshot", hub: "kuro", statuses: room.statuses, sync: syncState(room) });
  };

  /** Kho vừa ghi manifest / ngừng share. */
  const manifestChanged = (id, info) => {
    const room = rooms.get(id);
    if (!room) return;
    broadcast(room, { type: "manifest", ...info });
    if (info.deleted) {
      // Thư mục share đã bị xoá cùng live.json; mã share không dùng lại.
      room.gone = true;
      clearTimeout(room.saveTimer);
      clearTimeout(room.grace);
      room.statuses = {};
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
      n++;
    }
    if (n) {
      room.gone = false;
      save(room);
      for (const c of room.conns) send(c, { type: "snapshot", hub: "kuro", statuses: room.statuses, sync: syncState(room) });
    }
    return n;
  };

  return { join: joinRoom, manifestChanged, importStatuses, rooms };
};
