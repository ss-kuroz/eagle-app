/**
 * image-encode.js — nén ảnh thành WebP để xem trên web cho nhẹ, dùng bộ giải mã/mã hoá
 * của Chromium trong Eagle (không cần FFmpeg). Chromium tự xoay theo EXIF orientation và
 * giải mã được jpg/png/webp/avif/bmp/gif (khung đầu).
 *
 * Contract:
 *   createImageEncoder() → encode(filePath, { maxEdge, quality }) → Promise<
 *     { buf: Buffer, w, h, srcW, srcH } | null >   (null = định dạng không hỗ trợ)
 *   Giải mã / mã hoá lỗi → throw (publish ghi cảnh báo, lần sync sau thử lại), không trả null
 *   lặng lẽ như trước.
 *
 * Eagle 4.0 = Electron 22 / Chrome 108: createImageBitmap chưa nhận imageOrientation
 * "from-image" (TypeError) → thử lại không có tuỳ chọn đó (Chrome 108 mặc định vẫn xoay
 * theo EXIF). resize* lỗi → thu nhỏ bằng drawImage. OffscreenCanvas lỗi → canvas DOM.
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

/** createImageBitmap, bỏ dần tuỳ chọn trình duyệt cũ không hiểu. */
const decode = async (blob, extra = {}) => {
  let last;
  for (const opts of [{ imageOrientation: "from-image", ...extra }, extra]) {
    try {
      return await createImageBitmap(blob, opts);
    } catch (err) {
      last = err;
    }
  }
  throw new Error(`không giải mã được ảnh (${last?.message || last})`);
};

const toWebp = async (bmp, w, h, quality) => {
  const draw = (canvas) => {
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, w, h); // bmp chưa thu nhỏ (resize lỗi) thì drawImage thu nhỏ
    return canvas;
  };
  let out = null;
  try {
    out = await draw(new OffscreenCanvas(w, h)).convertToBlob({ type: "image/webp", quality });
  } catch {
    if (typeof document !== "undefined") {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      out = await new Promise((resolve) => draw(c).toBlob(resolve, "image/webp", quality));
    }
  }
  if (!out || out.type !== "image/webp") throw new Error("trình duyệt không mã hoá được WebP");
  return out;
};

const createImageEncoder = () => {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") return null;
  return async (filePath, { maxEdge = 2560, quality = 0.85 } = {}) => {
    const ext = String(filePath).split(".").pop().toLowerCase();
    const type = MIME[ext];
    if (!type) return null;
    const blob = new Blob([await fs.promises.readFile(filePath)], { type });
    const src = await decode(blob);
    const srcW = src.width;
    const srcH = src.height;
    const k = Math.min(1, maxEdge / Math.max(srcW, srcH));
    const w = Math.max(1, Math.round(srcW * k));
    const h = Math.max(1, Math.round(srcH * k));
    let bmp = src;
    if (k < 1) {
      // Thu nhỏ bằng bộ lọc chất lượng cao của trình duyệt (đẹp hơn drawImage thường).
      bmp = await decode(blob, { resizeWidth: w, resizeHeight: h, resizeQuality: "high" }).catch(() => src);
      if (bmp !== src) src.close();
    }
    const out = await toWebp(bmp, w, h, quality);
    bmp.close();
    return { buf: Buffer.from(await out.arrayBuffer()), w, h, srcW, srcH };
  };
};

module.exports = { createImageEncoder };
