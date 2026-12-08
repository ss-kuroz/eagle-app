/**
 * image-encode.js — nén ảnh thành WebP để xem trên web cho nhẹ, dùng bộ giải mã/mã hoá
 * của Chromium trong Eagle (không cần FFmpeg). Chromium tự xoay theo EXIF orientation và
 * giải mã được jpg/png/webp/avif/bmp/gif (khung đầu).
 *
 * Contract:
 *   createImageEncoder() → encode(filePath, { maxEdge, quality }) → Promise<
 *     { buf: Buffer, w, h, srcW, srcH } | null >   (null = không giải mã được / không có canvas)
 *
 * Chỉ chạy trong renderer có DOM (plugin Eagle). Trong Node thuần createImageEncoder() trả
 * null và publish bỏ qua bước nén (dùng file gốc như trước).
 */
"use strict";

const fs = require("node:fs");

const MIME = {
  jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg", png: "image/png", webp: "image/webp",
  avif: "image/avif", bmp: "image/bmp", gif: "image/gif",
};

const createImageEncoder = () => {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") return null;
  return async (filePath, { maxEdge = 2560, quality = 0.85 } = {}) => {
    const ext = String(filePath).split(".").pop().toLowerCase();
    const type = MIME[ext];
    if (!type) return null;
    const blob = new Blob([await fs.promises.readFile(filePath)], { type });
    let src;
    try {
      src = await createImageBitmap(blob, { imageOrientation: "from-image" });
    } catch {
      return null;
    }
    const srcW = src.width;
    const srcH = src.height;
    const k = Math.min(1, maxEdge / Math.max(srcW, srcH));
    const w = Math.max(1, Math.round(srcW * k));
    const h = Math.max(1, Math.round(srcH * k));
    let bmp = src;
    if (k < 1) {
      // Thu nhỏ bằng bộ lọc chất lượng cao của trình duyệt (đẹp hơn drawImage thường).
      bmp = await createImageBitmap(blob, { imageOrientation: "from-image", resizeWidth: w, resizeHeight: h, resizeQuality: "high" });
      src.close();
    }
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext("2d").drawImage(bmp, 0, 0);
    bmp.close();
    const out = await canvas.convertToBlob({ type: "image/webp", quality });
    if (out.type !== "image/webp") return null; // trình duyệt không mã hoá được WebP
    return { buf: Buffer.from(await out.arrayBuffer()), w, h, srcW, srcH };
  };
};

module.exports = { createImageEncoder };
