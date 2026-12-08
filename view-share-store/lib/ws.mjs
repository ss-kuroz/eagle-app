/**
 * ws.mjs — WebSocket server tối giản (RFC 6455) cho kho, không dependency.
 *
 *   acceptWebSocket(req, socket, head) → WsConn | null  (null = đã trả 400 và đóng socket)
 *   WsConn: EventEmitter — "message" (text: string), "close" (); send(text), close(code)
 *
 * Chỉ nhận text frame (binary → đóng 1003), hỗ trợ phân mảnh, ping/pong, close; payload
 * tối đa MAX_PAYLOAD (vượt → đóng 1009). Server → client không mask theo chuẩn.
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_PAYLOAD = 64 * 1024;

const frame = (opcode, payload) => {
  const len = payload.length;
  const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (len < 126) head[1] = len;
  else if (len < 65536) {
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
};

export class WsConn extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    this.parts = [];
    this.open = true;
    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on("data", (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.parse();
    });
    const gone = () => {
      if (!this.open) return;
      this.open = false;
      this.emit("close");
    };
    socket.on("close", gone);
    socket.on("error", gone);
    if (this.buf.length) queueMicrotask(() => this.parse());
  }

  parse() {
    while (this.open && this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_PAYLOAD)) return this.close(1009);
        len = Number(big);
        off = 10;
      }
      if (len > MAX_PAYLOAD) return this.close(1009);
      if (!masked) return this.close(1002); // client phải mask
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4);
      const data = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);

      if (opcode === 0x8) return this.close(data.length >= 2 ? data.readUInt16BE(0) : 1000);
      if (opcode === 0x9) {
        this.raw(frame(0xa, data));
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x2) return this.close(1003);
      if (opcode === 0x1 || opcode === 0x0) {
        this.parts.push(data);
        if (this.parts.reduce((n, p) => n + p.length, 0) > MAX_PAYLOAD) return this.close(1009);
        if (fin) {
          const text = Buffer.concat(this.parts).toString("utf8");
          this.parts = [];
          this.emit("message", text);
        }
        continue;
      }
      return this.close(1002);
    }
  }

  raw(buf) {
    if (!this.open) return;
    try {
      this.socket.write(buf);
    } catch {
      /* socket đang đóng */
    }
  }

  send(text) {
    this.raw(frame(0x1, Buffer.from(String(text), "utf8")));
  }

  close(code = 1000) {
    if (!this.open) return;
    const p = Buffer.alloc(2);
    p.writeUInt16BE(code === 1005 || code === 1006 ? 1000 : code, 0);
    this.raw(frame(0x8, p));
    this.open = false;
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1000).unref();
    this.emit("close");
  }
}

export const acceptWebSocket = (req, socket, head) => {
  const key = req.headers["sec-websocket-key"];
  if (!key || String(req.headers.upgrade || "").toLowerCase() !== "websocket") {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return null;
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return new WsConn(socket, head);
};
