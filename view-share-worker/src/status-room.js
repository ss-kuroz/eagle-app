/**
 * StatusRoom — Durable Object (SQLite) giữ status quay/chụp của từng item trong MỘT share
 * (idFromName(shareId)) và đẩy thay đổi realtime cho mọi trình duyệt đang mở share.
 *
 * Status: "todo" (mặc định — không lưu dòng), "done", "hold".
 * Worker đã kiểm quyền xem share + item có trong manifest trước khi gọi vào đây.
 *
 *   fetch (Upgrade: websocket) — nhận WebSocket (hibernation); gửi ngay
 *                                { type: "snapshot", statuses } rồi { type: "set", item, status, at }
 *                                mỗi lần có người đổi. Client gửi "ping" → "pong" (auto-response).
 *   RPC snapshot()             — { itemId: status } (chỉ item khác "todo")
 *   RPC set(item, status)      — ghi + broadcast, trả { item, status, at }
 */
import { DurableObject } from "cloudflare:workers";

export const STATUSES = ["todo", "done", "hold"];

export class StatusRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS status (item TEXT PRIMARY KEY, st TEXT NOT NULL, at INTEGER NOT NULL)");
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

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
    const msg = JSON.stringify({ type: "set", item, status, at });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch {
        /* socket đang đóng */
      }
    }
    return { item, status, at };
  }

  async fetch(req) {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("cần WebSocket", { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "snapshot", statuses: this.snapshot() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage() {
    /* client chỉ gửi "ping" (auto-response); đổi status đi qua POST */
  }

  webSocketClose(ws, code) {
    try {
      ws.close(code === 1005 ? 1000 : code);
    } catch {
      /* đã đóng */
    }
  }
}
