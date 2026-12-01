/**
 * core.js — phần xử lý video không phụ thuộc Eagle (chạy được bằng Node thuần để test).
 *
 * Contract:
 *  - probe(ffprobe, file) -> { duration, width, height, fps }
 *  - detectCuts(ffmpeg, file, { threshold, duration, onProgress, signal }) -> number[] (giây, tăng dần)
 *  - buildScenes(cuts, duration, { minShot }) -> [{ index, start, end }]
 *  - pickTime(scene, mode, fps) -> giây của frame đại diện ("start" | "middle" | "end")
 *  - extractFrame(ffmpeg, file, time, outPath, { width, quality, signal }) -> outPath
 *      width 0 = giữ độ phân giải gốc; đuôi outPath quyết định định dạng (.jpg/.png/.webp)
 *  - mapLimit(items, limit, fn) -> chạy fn song song tối đa `limit` cái
 *
 * Copy có chỉnh từ "split video into gifs/js/core.js" — mỗi plugin Eagle phải tự chứa.
 * CommonJS vì Eagle nạp bằng require() trong renderer có Node integration.
 */
"use strict";

const { spawn } = require("node:child_process");

class CancelledError extends Error {
  constructor() {
    super("Đã huỷ");
    this.name = "CancelledError";
  }
}

/** Chạy một binary, gom stdout/stderr; reject khi exit code khác 0 hoặc bị huỷ. */
const run = (bin, args, { onStderr, signal } = {}) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const child = spawn(bin, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    const onAbort = () => child.kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => {
      const s = d.toString();
      stderr += s;
      onStderr?.(s);
    });
    child.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) return reject(new CancelledError());
      if (code !== 0) {
        const tail = stderr.trim().split(/\r?\n/).slice(-6).join("\n");
        return reject(new Error(`${bin} exit ${code}\n${tail}`));
      }
      resolve({ stdout, stderr });
    });
  });

const parseRate = (r) => {
  if (!r || r === "0/0") return 0;
  const [n, d] = String(r).split("/").map(Number);
  return d ? n / d : n;
};

const probe = async (ffprobe, file) => {
  const { stdout } = await run(ffprobe, [
    "-v", "error",
    "-print_format", "json",
    "-show_format",
    "-show_streams",
    file,
  ]);
  const info = JSON.parse(stdout);
  const video = (info.streams || []).find((s) => s.codec_type === "video");
  if (!video) throw new Error("File không có video stream");
  const duration = Number(info.format?.duration) || Number(video.duration) || 0;
  return {
    duration,
    width: video.width,
    height: video.height,
    fps: parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate) || 30,
  };
};

/** "time=00:01:02.50" trong stderr của ffmpeg -> giây. */
const parseProgressTime = (chunk) => {
  const matches = [...chunk.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  if (!matches.length) return null;
  const [, h, m, s] = matches[matches.length - 1];
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
};

/**
 * Lấy các điểm cut bằng filter scene của ffmpeg. Hạ độ phân giải trước khi so
 * để nhanh hơn; showinfo in pts_time của frame đầu mỗi shot mới.
 */
const detectCuts = async (ffmpeg, file, { threshold = 0.3, duration = 0, onProgress, signal } = {}) => {
  const cuts = [];
  let buffer = "";
  const take = (line) => {
    const m = line.match(/Parsed_showinfo.*?pts_time:\s*([\d.]+)/);
    if (m) cuts.push(Number(m[1]));
  };
  const onStderr = (s) => {
    buffer += s;
    const lines = buffer.split(/\r?\n|\r/);
    buffer = lines.pop();
    lines.forEach(take);
    const t = parseProgressTime(s);
    if (t != null && duration > 0) onProgress?.(Math.min(1, t / duration));
  };
  await run(
    ffmpeg,
    [
      "-hide_banner",
      "-nostdin",
      "-i", file,
      "-an", "-sn", "-dn",
      "-vf", `scale=320:-2,select='gt(scene\\,${threshold})',showinfo`,
      "-fps_mode", "vfr",
      "-f", "null",
      "-",
    ],
    { onStderr, signal },
  );
  take(buffer);
  onProgress?.(1);
  return [...new Set(cuts)].sort((a, b) => a - b);
};

/** Danh sách cut -> các scene. Scene ngắn hơn minShot bị gộp vào scene trước. */
const buildScenes = (cuts, duration, { minShot = 0.5 } = {}) => {
  const points = [0];
  for (const c of cuts) {
    if (c - points[points.length - 1] >= minShot && duration - c >= minShot) points.push(c);
  }
  points.push(duration);
  const scenes = [];
  for (let i = 0; i < points.length - 1; i++) {
    if (points[i + 1] > points[i]) scenes.push({ index: scenes.length, start: points[i], end: points[i + 1] });
  }
  return scenes;
};

/**
 * Thời điểm frame đại diện của scene. "start"/"end" lùi vào trong vài frame để
 * tránh frame chuyển cảnh (fade, motion blur, frame của shot kế).
 */
const pickTime = (scene, mode = "middle", fps = 30) => {
  const len = scene.end - scene.start;
  const pad = Math.min(3 / (fps || 30), len / 4);
  if (mode === "start") return scene.start + pad;
  if (mode === "end") return Math.max(scene.start, scene.end - pad);
  return scene.start + len / 2;
};

const extractFrame = async (ffmpeg, file, time, outPath, { width = 0, quality = 2, signal } = {}) => {
  const ext = outPath.split(".").pop().toLowerCase();
  const args = [
    "-hide_banner", "-nostdin", "-y",
    "-ss", Math.max(0, time).toFixed(3),
    "-i", file,
    "-frames:v", "1",
    "-an", "-sn", "-dn",
  ];
  if (width > 0) args.push("-vf", `scale=${width}:-2:flags=lanczos`);
  if (ext === "jpg" || ext === "jpeg") args.push("-q:v", String(quality));
  if (ext === "webp") args.push("-quality", "92");
  args.push("-update", "1", outPath);
  await run(ffmpeg, args, { signal });
  return outPath;
};

const mapLimit = async (items, limit, fn) => {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const formatTime = (sec) => {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
};

module.exports = {
  CancelledError,
  run,
  probe,
  detectCuts,
  buildScenes,
  pickTime,
  extractFrame,
  mapLimit,
  formatTime,
  parseProgressTime,
};
