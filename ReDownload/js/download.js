const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");

function findDownloader(userData) {
  const root = userData || (process.env.APPDATA
    ? path.join(process.env.APPDATA, "Eagle")
    : path.join(os.homedir(), "Library/Application Support/Eagle"));
  const exe = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
  for (const id of ["75328212-f4fd-4152-952d-26aa1bfcedf9", "ea5e368c-df2a-4a4c-8aa1-f42bd8b3fd26"]) {
    for (const folder of ["bin", "", "Bin"]) {
      const file = path.join(root, "Plugins", id, folder, exe);
      if (fs.existsSync(file)) return file;
    }
  }
  throw new Error("Hãy cài và mở Video Downloader để cài yt-dlp trước.");
}

function sourceOf(item) {
  if (item.url?.trim()) return item.url.trim();
  if (item.ext?.toLowerCase() !== "url") return "";
  try {
    const bytes = fs.readFileSync(item.filePath);
    const text = bytes.toString(bytes[0] === 255 ? "utf16le" : "utf8");
    return text.match(/^URL[ \t]*=(.*)$/im)?.[1].trim() || "";
  } catch {
    return "";
  }
}

function validUrl(value) {
  try {
    return /^https?:\/\//i.test(value) && !!new URL(value).hostname;
  } catch {
    return false;
  }
}

function run(bin, args, cwd, signal, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, signal, windowsHide: true, stdio: ["ignore", onProgress ? "pipe" : "ignore", "pipe"] });
    if (onProgress) {
      const lines = createInterface({ input: child.stdout });
      lines.on("line", line => {
        const match = /^RD:(\S+):\s*(\d+(?:\.\d+)?%)/.exec(line);
        if (match) {
          const stream = match[1] === "none" ? "âm thanh" : "video";
          onProgress("Đang tải " + stream + " " + match[2]);
        } else if (line.startsWith("[Merger]")) {
          onProgress("Đang ghép hình và âm thanh");
        }
      });
    }
    let errors = "";
    child.stderr.on("data", data => { errors = (errors + data).slice(-2000); });
    // Wait for close before removing the temporary directory on cancellation.
    let failure;
    child.on("error", error => { failure = error; });
    child.on("close", code => {
      if (failure) reject(failure);
      else if (code === 0) resolve();
      else reject(new Error(errors.trim().split(/\r?\n/).pop() || "Không thể tải hoặc đọc video."));
    });
  });
}

async function updateMetadata(item, metadata) {
  const changes = [];
  for (const [field, value, label] of [
    ["name", metadata.title, "Title"],
    ["annotation", metadata.description, "Notes"],
  ]) {
    if (typeof value !== "string" || !value.trim()) continue;
    const next = value.trim().replace(/\r\n/g, "\n");
    if (next === (item[field] || "").trim().replace(/\r\n/g, "\n")) continue;
    item[field] = next;
    changes.push(label);
  }
  if (changes.length && await item.save() === false) {
    throw new Error("Eagle từ chối lưu thay đổi.");
  }
  return changes;
}

async function replaceVideo({ item, url, downloader, ffmpeg, signal, onProgress }) {
  if (!validUrl(url)) throw new Error("Cần URL http hoặc https hợp lệ.");
  if (typeof item.replaceFile !== "function") throw new Error("Hãy cập nhật Eagle để dùng replaceFile.");
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "redownload-"));
  try {
    signal.throwIfAborted();
    await run(downloader, [
      "--ignore-config", "--no-playlist", "--no-simulate", "--newline", "--no-colors",
      "--progress", "--progress-template", "download:RD:%(info.vcodec)s:%(progress._percent_str)s",
      "--abort-on-unavailable-fragments", "--ffmpeg-location", ffmpeg,
      "--write-info-json",
      "-f", "bv*+ba/b", "--merge-output-format", "mp4", "-o", "video.%(ext)s", "--", url,
    ], dir, signal, onProgress);
    const files = (await fs.promises.readdir(dir)).filter(name => /^video\.[a-z0-9]+$/i.test(name));
    if (files.length !== 1) throw new Error("Không xác định được một video duy nhất từ URL này.");
    const file = path.join(dir, files[0]);
    onProgress?.("Đang kiểm tra video");
    // Require a decodable video frame, excluding audio cover art.
    await run(ffmpeg, [
      "-nostdin", "-v", "error", "-xerror", "-abort_on", "empty_output",
      "-i", file, "-map", "0:V:0", "-frames:v", "1", "-f", "null", "-",
    ], dir, signal);
    const metadata = JSON.parse(await fs.promises.readFile(path.join(dir, "video.info.json"), "utf8"));
    signal.throwIfAborted();
    onProgress?.("Đang thay file");
    // Eagle 4 resolves without a value on success and rejects on failure.
    const result = await item.replaceFile(file);
    if (result === false) throw new Error("Eagle không thể thay file của item này.");
    return metadata;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(console.warn);
  }
}

module.exports = { findDownloader, sourceOf, validUrl, replaceVideo, updateMetadata };
