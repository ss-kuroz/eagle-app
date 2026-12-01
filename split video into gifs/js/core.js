/**
 * core.js — phần xử lý video không phụ thuộc Eagle (chạy được bằng Node thuần để test).
 *
 * Contract:
 *  - probe(ffprobe, file) -> { duration, width, height, fps }
 *  - analyzeScenes(ffmpeg, file, { duration, fps, onProgress, signal }) -> { times, scores, luma }
 *  - pickCuts(analysis, { sensitivity }) -> number[] (giây, tăng dần) — chạy lại tức thì khi đổi độ nhạy
 *  - buildSegments(cuts, duration, { minShot, maxShot }) -> [{ index, start, end }]
 *  - extractFrame(ffmpeg, file, time, outPath, width) -> outPath (jpg)
 *  - makeGif(ffmpeg, file, seg, outPath, { fps, width, dither, onProgress, signal }) -> outPath
 *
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

// ---------- Scene analysis ----------
//
// Giải mã toàn bộ video ở 96×54 RGB (rawvideo qua stdout) và tính cho mỗi frame
// độ khác với frame trước: trung bình |ΔH|,|ΔS|,|ΔV| theo pixel (giống
// ContentDetector của PySceneDetect, thang 0–255) + độ sáng trung bình. Lưu điểm
// từng frame nên đổi độ nhạy chỉ cần chạy lại pickCuts, không giải mã lại.

const AW = 96;
const AH = 54;
const FRAME_BYTES = AW * AH * 3;

const rgbToHsv = (rgb, out) => {
  for (let p = 0, i = 0; p < AW * AH; p++, i += 3) {
    const r = rgb[i];
    const g = rgb[i + 1];
    const b = rgb[i + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d) {
      if (max === r) h = ((g - b) / d + 6) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
    }
    out[i] = h * 42.5; // 0..255
    out[i + 1] = max ? (d / max) * 255 : 0;
    out[i + 2] = max;
  }
  return out;
};

const frameDelta = (a, b) => {
  let dh = 0;
  let ds = 0;
  let dv = 0;
  for (let i = 0; i < a.length; i += 3) {
    let x = Math.abs(a[i] - b[i]);
    if (x > 127.5) x = 255 - x; // hue là vòng tròn
    dh += x;
    ds += Math.abs(a[i + 1] - b[i + 1]);
    dv += Math.abs(a[i + 2] - b[i + 2]);
  }
  const n = AW * AH;
  return (dh / n + ds / n + dv / n) / 3;
};

// Lưới thô 16×9 ô (mỗi ô 6×6 px) trung bình S và V: nhiễu nén / "nhịp" keyframe
// triệt tiêu nhau trong ô, còn thay đổi bố cục (cut thật) thì vẫn còn.
const BX = 16;
const BY = 9;
const coarse = (hsv, out) => {
  out.fill(0);
  const cw = AW / BX;
  const ch = AH / BY;
  for (let y = 0; y < AH; y++) {
    const by = Math.floor(y / ch);
    for (let x = 0; x < AW; x++) {
      const b = (by * BX + Math.floor(x / cw)) * 2;
      const i = (y * AW + x) * 3;
      out[b] += hsv[i + 1];
      out[b + 1] += hsv[i + 2];
    }
  }
  const n = cw * ch;
  for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
};

const coarseDelta = (a, b) => {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
  return d / a.length;
};

/**
 * Phân tích video → { times: number[], scores: number[], luma: number[] }.
 * scores[i] là độ khác giữa frame i và i-1 (scores[0] = 0).
 */
const analyzeScenes = async (ffmpeg, file, { duration = 0, fps = 30, onProgress, signal } = {}) => {
  const times = [];
  const scores = [];
  const luma = [];
  const coarseScores = [];
  let prev = null;
  let cur = new Float32Array(FRAME_BYTES);
  let prevC = null;
  let curC = new Float32Array(BX * BY * 2);
  let pending = Buffer.alloc(0);
  let lineBuf = "";
  const ptsTimes = [];

  const consume = (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let off = 0;
    while (pending.length - off >= FRAME_BYTES) {
      const rgb = pending.subarray(off, off + FRAME_BYTES);
      off += FRAME_BYTES;
      rgbToHsv(rgb, cur);
      let v = 0;
      for (let i = 2; i < cur.length; i += 3) v += cur[i];
      luma.push(v / (AW * AH));
      scores.push(prev ? frameDelta(cur, prev) : 0);
      coarse(cur, curC);
      coarseScores.push(prevC ? coarseDelta(curC, prevC) : 0);
      const swap = prev || new Float32Array(FRAME_BYTES);
      prev = cur;
      cur = swap;
      const swapC = prevC || new Float32Array(BX * BY * 2);
      prevC = curC;
      curC = swapC;
    }
    pending = pending.subarray(off);
  };

  const onStderr = (s) => {
    lineBuf += s;
    const lines = lineBuf.split(/\r?\n|\r/);
    lineBuf = lines.pop();
    for (const line of lines) {
      const m = line.match(/Parsed_showinfo.*?\bpts_time:\s*(-?[\d.]+)/);
      if (m) ptsTimes.push(Number(m[1]));
    }
    const t = parseProgressTime(s);
    if (t != null && duration > 0) onProgress?.(Math.min(1, t / duration));
  };

  const args = (hw) => [
    "-hide_banner", "-nostdin",
    ...(hw ? ["-hwaccel", "auto"] : []),
    "-i", file,
    "-an", "-sn", "-dn",
    "-vf", `showinfo,scale=${AW}:${AH}:flags=area,format=rgb24`,
    "-fps_mode", "passthrough",
    "-f", "rawvideo",
    "-",
  ];

  const attempt = (hw) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new CancelledError());
      const child = spawn(ffmpeg, args(hw), { windowsHide: true });
      let stderr = "";
      const onAbort = () => child.kill();
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", consume);
      child.stderr.on("data", (d) => {
        const s = d.toString();
        stderr = (stderr + s).slice(-4000);
        onStderr(s);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) return reject(new CancelledError());
        if (code !== 0) return reject(new Error(`ffmpeg exit ${code}\n${stderr.trim().split(/\r?\n/).slice(-6).join("\n")}`));
        resolve();
      });
    });

  try {
    await attempt(true);
  } catch (err) {
    if (err instanceof CancelledError) throw err;
    // hwaccel không dùng được trên máy này → giải mã bằng CPU
    times.length = scores.length = coarseScores.length = luma.length = ptsTimes.length = 0;
    prev = prevC = null;
    pending = Buffer.alloc(0);
    lineBuf = "";
    await attempt(false);
  }
  const m = lineBuf.match(/Parsed_showinfo.*?\bpts_time:\s*(-?[\d.]+)/);
  if (m) ptsTimes.push(Number(m[1]));

  const t0 = ptsTimes.length ? ptsTimes[0] : 0;
  for (let i = 0; i < scores.length; i++) {
    times.push(ptsTimes.length === scores.length ? Math.max(0, ptsTimes[i] - t0) : i / fps);
  }
  onProgress?.(1);
  return { times, scores, coarse: coarseScores, luma };
};

/**
 * Chọn điểm cut từ kết quả analyzeScenes.
 *  sensitivity 0..1 (mặc định 0.6): cao = bắt nhiều cut hơn.
 *  Dùng điểm lưới thô (analysis.coarse) — đo trên footage thật nó tách cut thật
 *  (≥ 5× median, thường 40–90×) khỏi nhịp keyframe của video nén nặng (≤ 3.4×)
 *  tốt hơn điểm theo pixel.
 *  - Cut "adaptive": điểm ≥ median × factor và là đỉnh cục bộ, gấp `ratio` lần
 *    trung bình các frame lân cận (±window) → không dính chuyển động nhanh.
 *  - Cut "cứng": điểm ≥ hardScore thì luôn là cut (cut giữa hai cảnh chuyển động).
 *  - Fade qua đen: đoạn frame tối liên tiếp giữa hai đoạn sáng → cut ở giữa.
 */
const pickCuts = (analysis, { sensitivity = 0.6, minGap = 0.2 } = {}) => {
  const { times, luma } = analysis;
  const scores = analysis.coarse || analysis.scores;
  const s = Math.min(1, Math.max(0, sensitivity));
  const lerp = (a, b) => a + (b - a) * s;
  // Ngưỡng tương đối theo mức nhiễu của chính video (median điểm frame), nên
  // footage ít màu/tối và footage rực rỡ dùng chung một thang độ nhạy.
  const sorted = scores.slice(1).sort((a, b) => a - b);
  const median = sorted.length ? sorted[sorted.length >> 1] : 0;
  const ratio = lerp(6, 2);
  const minScore = Math.max(0.4, median * lerp(9, 1.5));
  const hardScore = Math.max(lerp(40, 12), median * lerp(40, 15));
  const window = 3;
  const cuts = [];
  const push = (t) => {
    if (t <= 0) return;
    if (cuts.length && t - cuts[cuts.length - 1] < minGap) return;
    cuts.push(t);
  };

  for (let i = 1; i < scores.length; i++) {
    const sc = scores[i];
    if (sc < minScore) continue;
    let sum = 0;
    let n = 0;
    for (let k = i - window; k <= i + window; k++) {
      if (k === i || k < 1 || k >= scores.length) continue;
      sum += scores[k];
      n++;
    }
    const avg = n ? sum / n : 0;
    const isPeak = sc >= (scores[i - 1] ?? 0) && sc >= (scores[i + 1] ?? 0);
    if (sc >= hardScore || (isPeak && sc >= ratio * Math.max(avg, median * 0.5, 0.05))) push(times[i]);
  }

  // fade qua đen
  const dark = 12;
  for (let i = 0; i < luma.length; ) {
    if (luma[i] >= dark) {
      i++;
      continue;
    }
    let j = i;
    while (j < luma.length && luma[j] < dark) j++;
    if (i > 0 && j < luma.length) {
      const mid = times[Math.floor((i + j) / 2)];
      if (!cuts.some((c) => Math.abs(c - mid) < Math.max(minGap, times[j] - times[i]))) cuts.push(mid);
    }
    i = j;
  }
  return cuts.sort((a, b) => a - b);
};

/**
 * Biến danh sách cut thành các đoạn. Shot ngắn hơn minShot bị gộp vào shot
 * trước; maxShot > 0 thì chẻ shot dài thành nhiều phần bằng nhau.
 */
const buildSegments = (cuts, duration, { minShot = 0.5, maxShot = 0 } = {}) => {
  const points = [0];
  for (const c of cuts) {
    if (c - points[points.length - 1] >= minShot && duration - c >= minShot) points.push(c);
  }
  points.push(duration);

  const segments = [];
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i];
    const end = points[i + 1];
    const len = end - start;
    if (len <= 0) continue;
    const parts = maxShot > 0 ? Math.ceil(len / maxShot) : 1;
    const step = len / parts;
    for (let p = 0; p < parts; p++) {
      segments.push({ start: start + p * step, end: p === parts - 1 ? end : start + (p + 1) * step });
    }
  }
  return segments.map((s, index) => ({ index, ...s }));
};

const extractFrame = async (ffmpeg, file, time, outPath, width = 160) => {
  await run(ffmpeg, [
    "-hide_banner", "-nostdin", "-y",
    "-ss", time.toFixed(3),
    "-i", file,
    "-frames:v", "1",
    "-vf", `scale=${width}:-2`,
    "-q:v", "4",
    outPath,
  ]);
  return outPath;
};

/**
 * Xuất một đoạn thành GIF chất lượng cao: palette riêng cho từng đoạn
 * (palettegen stats_mode=diff + paletteuse). Bỏ ~1 frame cuối để không dính
 * frame đầu của shot kế tiếp.
 */
const makeGif = async (
  ffmpeg,
  file,
  seg,
  outPath,
  { fps = 12, width = 480, dither = "bayer", onProgress, signal } = {},
) => {
  const trimTail = Math.min(1 / fps, (seg.end - seg.start) / 4);
  const dur = Math.max(0.05, seg.end - seg.start - trimTail);
  const scale = width > 0 ? `scale=${width}:-1:flags=lanczos,` : "";
  const ditherOpt = dither === "bayer" ? "dither=bayer:bayer_scale=5" : `dither=${dither}`;
  await run(
    ffmpeg,
    [
      "-hide_banner", "-nostdin", "-y",
      "-ss", seg.start.toFixed(3),
      "-t", dur.toFixed(3),
      "-i", file,
      "-an",
      "-filter_complex",
      `[0:v]fps=${fps},${scale}split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=${ditherOpt}:diff_mode=rectangle`,
      "-loop", "0",
      outPath,
    ],
    {
      signal,
      onStderr: (s) => {
        const t = parseProgressTime(s);
        if (t != null) onProgress?.(Math.min(1, t / dur));
      },
    },
  );
  onProgress?.(1);
  return outPath;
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
  analyzeScenes,
  pickCuts,
  buildSegments,
  extractFrame,
  makeGif,
  formatTime,
  parseProgressTime,
};
