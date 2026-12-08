/**
 * StatusRoom — Durable Object (SQLite), một instance mỗi share (idFromName(shareId)):
 * status quay/chụp từng item + "Sync view" (một người dẫn view, người khác theo), đẩy
 * realtime cho mọi trình duyệt đang mở share qua WebSocket hibernation.
 *
 * Status: "todo" (mặc định — không lưu dòng), "done", "hold".
 * Worker đã kiểm quyền xem share (+ item có trong manifest) trước khi gọi vào đây.
 *
 *   fetch (Upgrade: websocket) — gửi ngay { type: "snapshot", statuses, sync }.
 *   RPC snapshot()             — { itemId: status } (chỉ item khác "todo")
 *   RPC set(item, status)      — ghi + broadcast { type: "set", item, status, at }
 *   RPC manifestChanged(info)  — broadcast { type: "manifest", updatedAt } | { deleted: true };
 *                                share bị ngừng thì xoá luôn status/sync (mã share không dùng lại)
 *
 * Sync view — client gửi JSON (mỗi tab một clientId ngẫu nhiên, giữ qua reload):
 *   hello { id, name }     định danh socket (gửi lại khi đổi tên)
 *   lead                   chưa có chủ → mình làm chủ (người bấm đầu tiên)
 *   follow { on }          theo / thôi theo chủ
 *   view { view }          chỉ chủ: trạng thái view → broadcast { type: "view", view }
 *   release                chỉ chủ: dừng sync
 *   request                xin làm chủ → chủ nhận { type: "request", reqId, from }
 *   answer { reqId, ok }   chỉ chủ: đồng ý (chuyển quyền, chủ cũ thành người theo) / từ chối;
 *                          người xin nhận { type: "answer", reqId, ok, by }
 * Mọi thay đổi chủ/người theo → broadcast { type: "sync", sync: { leader, online, followers, view } }.
 * Chủ mất kết nối được giữ quyền LEADER_GRACE_MS (reload, mạng chập chờn); quá hạn thì
 * sync kết thúc. Lời xin hết hạn sau REQUEST_TTL_MS.
 */
import { DurableObject } from "cloudflare:workers";

export const STATUSES = ["todo", "done", "hold"];
const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const LEADER_GRACE_MS = 20000;
export const REQUEST_TTL_MS = 60000;
const MAX_VIEW_BYTES = 8192;

const cleanName = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 40);

export class StatusRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS status (item TEXT PRIMARY KEY, st TEXT NOT NULL, at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS req (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, from_name TEXT NOT NULL, at INTEGER NOT NULL)");
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ------------------------------------------------------------ helpers

  kvGet(k) {
    const r = [...this.sql.exec("SELECT v FROM kv WHERE k = ?", k)][0];
    return r ? JSON.parse(r.v) : null;
  }

  kvSet(k, v) {
    if (v == null) this.sql.exec("DELETE FROM kv WHERE k = ?", k);
    else this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, JSON.stringify(v));
  }

  att(ws) {
    try {
      return ws.deserializeAttachment() || {};
    } catch {
      return {};
    }
  }

  /** Socket đang mở (bỏ qua socket đang đóng truyền vào `except`). */
  sockets(except) {
    return this.ctx.getWebSockets().filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN);
  }

  send(ws, msg) {
    try {
      ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
    } catch {
      /* socket đang đóng */
    }
  }

  broadcast(msg, { except, to } = {}) {
    const text = JSON.stringify(msg);
    for (const ws of this.sockets(except)) if (!to || this.att(ws).id === to) this.send(ws, text);
  }

  syncState(except) {
    const leader = this.kvGet("leader");
    const live = this.sockets(except).map((ws) => this.att(ws));
    const followers = new Set(live.filter((a) => a.follow && a.id && a.id !== leader?.id).map((a) => a.id)).size;
    return {
      leader,
      online: Boolean(leader && live.some((a) => a.id === leader.id)),
      followers,
      view: leader ? this.kvGet("view") : null,
    };
  }

  broadcastSync(extra = {}, except) {
    this.broadcast({ type: "sync", sync: this.syncState(except), ...extra }, { except });
  }

  /** Huỷ mọi lời xin đang chờ (đổi chủ / dừng sync) và báo người xin. */
  dropRequests(reason) {
    for (const r of [...this.sql.exec("SELECT id, from_id FROM req")]) {
      this.broadcast({ type: "answer", reqId: r.id, ok: false, reason }, { to: r.from_id });
    }
    this.sql.exec("DELETE FROM req");
  }

  endSync(reason, except) {
    this.kvSet("leader", null);
    this.kvSet("view", null);
    this.dropRequests(reason);
    for (const ws of this.sockets(except)) {
      const a = this.att(ws);
      if (a.follow) ws.serializeAttachment({ ...a, follow: false });
    }
    this.broadcastSync({ ended: reason }, except);
  }

  // ------------------------------------------------------------ status

  snapshot() {
    const out = {};
    for (const r of this.sql.exec("SELECT item, st FROM status")) out[r.item] = r.st;
    return out;
  }

  set(item, status) {
    if (!STATUSES.includes(status)) throw new Error(`status không hợp lệ: ${status}`);
    const at = Date.now();
    if (status === "todo") this.sql.exec("DELETE FROM status WHERE item = ?", item);
    else this.sql.exec("INSERT INTO status (item, st, at) VALUES (?, ?, ?) ON CONFLICT(item) DO UPDATE SET st = excluded.st, at = excluded.at", item, status, at);
    this.broadcast({ type: "set", item, status, at });
    return { item, status, at };
  }

  manifestChanged(info) {
    this.broadcast({ type: "manifest", ...info });
    if (info.deleted) for (const t of ["status", "kv", "req"]) this.sql.exec(`DELETE FROM ${t}`);
    return { ok: true };
  }

  // ------------------------------------------------------------ websocket

  async fetch(req) {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("cần WebSocket", { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({});
    this.send(server, { type: "snapshot", statuses: this.snapshot(), sync: this.syncState() });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, data) {
    if (typeof data !== "string" || data.length > MAX_VIEW_BYTES + 512) return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    const a = this.att(ws);
    const leader = this.kvGet("leader");
    const isLeader = Boolean(a.id && leader?.id === a.id);
    const err = (message) => this.send(ws, { type: "error", message });

    switch (msg.type) {
      case "hello": {
        if (!ID_RE.test(String(msg.id || ""))) return err("clientId không hợp lệ");
        const name = cleanName(msg.name) || "Khách";
        ws.serializeAttachment({ ...a, id: msg.id, name });
        if (leader?.id === msg.id) {
          // Chủ nối lại trong thời gian ân hạn → giữ quyền; đổi tên thì cập nhật.
          if (leader.name !== name) this.kvSet("leader", { ...leader, name });
          await this.ctx.storage.deleteAlarm();
        }
        return this.broadcastSync();
      }
      case "follow":
        if (!a.id) return err("chưa hello");
        ws.serializeAttachment({ ...a, follow: Boolean(msg.on) && !isLeader });
        return this.broadcastSync();
      case "lead":
        if (!a.id) return err("chưa hello");
        if (isLeader) return;
        if (leader) return err(`${leader.name} đang làm chủ sync view — gửi lời xin làm chủ.`);
        this.kvSet("leader", { id: a.id, name: a.name });
        ws.serializeAttachment({ ...a, follow: false });
        return this.broadcastSync();
      case "view": {
        if (!isLeader || !msg.view || typeof msg.view !== "object") return;
        const view = JSON.stringify(msg.view);
        if (view.length > MAX_VIEW_BYTES) return;
        this.kvSet("view", msg.view);
        return this.broadcast({ type: "view", view: msg.view }, { except: ws });
      }
      case "release":
        if (isLeader) this.endSync(`${a.name} đã dừng sync view.`);
        return;
      case "request": {
        if (!a.id) return err("chưa hello");
        if (!leader) {
          this.kvSet("leader", { id: a.id, name: a.name });
          ws.serializeAttachment({ ...a, follow: false });
          return this.broadcastSync();
        }
        if (isLeader) return;
        if (!this.syncState().online) return err(`${leader.name} đang mất kết nối, thử lại sau.`);
        const now = Date.now();
        this.sql.exec("DELETE FROM req WHERE at < ?", now - REQUEST_TTL_MS);
        // Mỗi người chỉ một lời xin đang chờ.
        const old = [...this.sql.exec("SELECT id FROM req WHERE from_id = ?", a.id)][0];
        const reqId = old?.id || crypto.randomUUID();
        if (!old) this.sql.exec("INSERT INTO req (id, from_id, from_name, at) VALUES (?, ?, ?, ?)", reqId, a.id, a.name, now);
        this.broadcast({ type: "request", reqId, from: { id: a.id, name: a.name }, ttl: REQUEST_TTL_MS }, { to: leader.id });
        return this.send(ws, { type: "requestSent", reqId, to: leader.name, ttl: REQUEST_TTL_MS });
      }
      case "answer": {
        if (!isLeader) return;
        const r = [...this.sql.exec("SELECT id, from_id, from_name, at FROM req WHERE id = ?", String(msg.reqId || ""))][0];
        this.sql.exec("DELETE FROM req WHERE id = ?", String(msg.reqId || ""));
        // Báo các tab khác của chủ để gỡ thẻ xin.
        this.broadcast({ type: "requestClosed", reqId: msg.reqId }, { to: a.id });
        if (!r || r.at < Date.now() - REQUEST_TTL_MS - 5000) return err("Lời xin đã hết hạn.");
        if (!msg.ok) return this.broadcast({ type: "answer", reqId: r.id, ok: false, by: a.name }, { to: r.from_id });
        this.kvSet("leader", { id: r.from_id, name: r.from_name });
        // Chủ mới thôi "theo", chủ cũ tự chuyển sang theo chủ mới.
        for (const s of this.sockets()) {
          const sa = this.att(s);
          if (sa.id === r.from_id) s.serializeAttachment({ ...sa, follow: false });
          else if (sa.id === a.id) s.serializeAttachment({ ...sa, follow: true });
        }
        this.broadcast({ type: "answer", reqId: r.id, ok: true, by: a.name }, { to: r.from_id });
        this.dropRequests(`${a.name} đã chuyển quyền chủ cho ${r.from_name}.`);
        return this.broadcastSync({ handover: { from: a.name, to: r.from_name } });
      }
      default:
        return undefined;
    }
  }

  async webSocketClose(ws, code) {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      /* đã đóng */
    }
    await this.onGone(ws);
  }

  async webSocketError(ws) {
    await this.onGone(ws);
  }

  async onGone(ws) {
    const a = this.att(ws);
    const leader = this.kvGet("leader");
    if (leader && a.id === leader.id && !this.sockets(ws).some((s) => this.att(s).id === leader.id)) {
      await this.ctx.storage.setAlarm(Date.now() + LEADER_GRACE_MS);
    }
    this.broadcastSync({}, ws);
  }

  async alarm() {
    const leader = this.kvGet("leader");
    if (leader && !this.sockets().some((s) => this.att(s).id === leader.id)) {
      this.endSync(`${leader.name} đã rời, sync view kết thúc.`);
    }
  }
}
