/**
 * ffmpeg-locate.js — tìm ffmpeg/ffprobe cho plugin Eagle (bản copy giống nhau ở mỗi plugin).
 *
 * Contract: locateFfmpeg(eagle) -> Promise<{ ffmpeg, ffprobe, source, tried: string[] }>
 *   hoặc { ffmpeg: null, ffprobe: null, source: null, tried } khi không tìm thấy.
 *   Mọi ứng viên đều được xác thực bằng `<bin> -version` (exit 0) trước khi nhận.
 *
 * Thứ tự:
 *  1. eagle.extraModule.ffmpeg — chấp nhận getPaths()/paths dạng hàm, property hay
 *     promise, key bất kỳ chứa "ffmpeg"/"ffprobe".
 *  2. Thư mục FFmpeg Dependency Plugin của Eagle: <userData>/Plugins/ffmpeg-*\/
 *     (Windows: %APPDATA%\Eagle\Plugins\ffmpeg-win-x64\ffmpeg.exe).
 *  3. PATH và vài vị trí cài phổ biến (Eagle mở từ GUI thường không có PATH của shell).
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFile } = require("node:child_process");

const EXE = process.platform === "win32" ? ".exe" : "";

const works = (bin) =>
  new Promise((resolve) => {
    execFile(bin, ["-hide_banner", "-version"], { windowsHide: true, timeout: 15000 }, (err) => resolve(!err));
  });

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

const pick = (obj, word) => {
  if (!obj) return null;
  if (typeof obj === "string") return null;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && k.toLowerCase().includes(word)) return v;
  }
  return null;
};

const fromExtraModule = async (eagle, tried) => {
  const mod = eagle?.extraModule?.ffmpeg;
  if (!mod) {
    tried.push("extraModule.ffmpeg: không có");
    return null;
  }
  try {
    const rawInstalled = typeof mod.isInstalled === "function" ? mod.isInstalled() : mod.isInstalled;
    const installed = await rawInstalled;
    const rawPaths = typeof mod.getPaths === "function" ? mod.getPaths() : mod.paths;
    const paths = await rawPaths;
    const ffmpeg = pick(paths, "ffmpeg");
    const ffprobe = pick(paths, "ffprobe");
    tried.push(`extraModule.ffmpeg: isInstalled=${installed} paths=${JSON.stringify(paths)}`);
    if (ffmpeg && ffprobe) return { ffmpeg, ffprobe };
  } catch (err) {
    tried.push(`extraModule.ffmpeg lỗi: ${err?.message || err}`);
  }
  return null;
};

const eagleDataDirs = (eagle) => {
  const dirs = [];
  if (eagle?.app?.userDataPath) dirs.push(eagle.app.userDataPath);
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, "Eagle"));
  dirs.push(path.join(os.homedir(), "Library", "Application Support", "Eagle"));
  dirs.push(path.join(os.homedir(), ".config", "Eagle"));
  return [...new Set(dirs)];
};

const fromEaglePluginDir = (eagle, tried) => {
  const found = [];
  for (const base of eagleDataDirs(eagle)) {
    const pluginsDir = path.join(base, "Plugins");
    let entries = [];
    try {
      entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || !/ffmpeg/i.test(e.name)) continue;
      const root = path.join(pluginsDir, e.name);
      for (const dir of [root, path.join(root, "bin")]) {
        const ffmpeg = path.join(dir, `ffmpeg${EXE}`);
        const ffprobe = path.join(dir, `ffprobe${EXE}`);
        tried.push(`plugin dir: ${dir}`);
        if (isFile(ffmpeg) && isFile(ffprobe)) found.push({ ffmpeg, ffprobe });
      }
    }
  }
  return found;
};

const commonLocations = () => {
  const home = os.homedir();
  const dirs =
    process.platform === "win32"
      ? [
          path.join(home, ".local", "bin"),
          path.join(home, "scoop", "shims"),
          "C:\\ffmpeg\\bin",
          "C:\\Program Files\\ffmpeg\\bin",
          "C:\\ProgramData\\chocolatey\\bin",
          path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links"),
        ]
      : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", path.join(home, ".local", "bin")];
  return dirs
    .map((d) => ({ ffmpeg: path.join(d, `ffmpeg${EXE}`), ffprobe: path.join(d, `ffprobe${EXE}`) }))
    .filter((c) => isFile(c.ffmpeg) && isFile(c.ffprobe));
};

const locateFfmpeg = async (eagle) => {
  const tried = [];
  const candidates = [];
  const ext = await fromExtraModule(eagle, tried);
  if (ext) candidates.push({ ...ext, source: "Eagle FFmpeg module" });
  for (const c of fromEaglePluginDir(eagle, tried)) candidates.push({ ...c, source: "Eagle FFmpeg plugin" });
  candidates.push({ ffmpeg: "ffmpeg", ffprobe: "ffprobe", source: "PATH" });
  for (const c of commonLocations()) candidates.push({ ...c, source: path.dirname(c.ffmpeg) });

  for (const c of candidates) {
    const ok = (await works(c.ffmpeg)) && (await works(c.ffprobe));
    tried.push(`${ok ? "OK" : "fail"}: ${c.ffmpeg}`);
    if (ok) return { ...c, tried };
  }
  return { ffmpeg: null, ffprobe: null, source: null, tried };
};

module.exports = { locateFfmpeg };
