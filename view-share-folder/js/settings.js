/**
 * settings.js — cấu hình dùng chung giữa hai plugin View Share và Share folder
 * (bản copy giống hệt ở cả hai; nguồn là view-share/js, đồng bộ bằng
 * `node scripts/sync-shared.mjs`).
 *
 * Contract:
 *   loadSettings(pluginPath) → { baseUrl, storeUrl, token, tokenSource, defaults, file }
 *     baseUrl  = Worker công khai (link /s/<id> cho người xem)
 *     storeUrl = kho file trên server qua Tailscale (plugin upload thẳng vào đây)
 *   saveSettings(patch) → settings đã ghi (merge nông; defaults merge riêng)
 *
 * File: %APPDATA%\eagle-view-share\settings.json (macOS ~/Library/Application Support,
 * Linux ~/.config). Mỗi plugin Eagle có localStorage riêng nên phải chia sẻ qua file.
 * Token chưa có trong file thì tìm EAGLE_VIEW_SHARE_TOKEN / EAGLE_VIEW_SHARE_URL trong
 * `.env` ở các thư mục cha của plugin (workspace workspace có sẵn ở root);
 * EAGLE_VIEW_SHARE_STORE_URL (tuỳ chọn) đổi địa chỉ kho.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const DEFAULT_BASE = "https://eagle-view-share.<subdomain>.workers.dev";
// <ssh-host> qua Tailscale (cùng LAN thì Tailscale đi thẳng ~300 Mbit/s).
const DEFAULT_STORE = "http://<server-tailscale-ip>:8791";
const DEFAULTS = {
  subfolders: true,
  originals: true,
  maxOriginalMB: 200, // 0 = không giới hạn
  previews: true,
  liveSync: true,
};

const configDir = () => {
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "eagle-view-share");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "eagle-view-share");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "eagle-view-share");
};

const settingsFile = () => path.join(configDir(), "settings.json");

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
};

const parseEnv = (text) => {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
};

/** Tìm .env có EAGLE_VIEW_SHARE_TOKEN ở thư mục cha (tối đa 6 cấp). */
const findEnv = (startDir) => {
  let dir = startDir;
  for (let i = 0; i < 7 && dir; i++) {
    const p = path.join(dir, ".env");
    try {
      const env = parseEnv(fs.readFileSync(p, "utf8"));
      if (env.EAGLE_VIEW_SHARE_TOKEN) {
        return { path: p, token: env.EAGLE_VIEW_SHARE_TOKEN, baseUrl: env.EAGLE_VIEW_SHARE_URL, storeUrl: env.EAGLE_VIEW_SHARE_STORE_URL };
      }
    } catch {
      /* không có .env ở cấp này */
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
};

const loadSettings = (pluginPath) => {
  const file = settingsFile();
  const saved = readJson(file);
  let { baseUrl, storeUrl, token } = saved;
  let tokenSource = token ? "settings" : null;
  const env = pluginPath ? findEnv(pluginPath) : null;
  if (env) {
    if (!token) {
      token = env.token;
      tokenSource = env.path;
    }
    baseUrl = baseUrl || env.baseUrl;
    storeUrl = storeUrl || env.storeUrl;
  }
  return {
    baseUrl: baseUrl || DEFAULT_BASE,
    storeUrl: storeUrl || DEFAULT_STORE,
    token: token || "",
    tokenSource,
    defaults: { ...DEFAULTS, ...(saved.defaults || {}) },
    file,
  };
};

const saveSettings = (patch) => {
  const file = settingsFile();
  const cur = readJson(file);
  const next = { ...cur, ...patch, defaults: { ...DEFAULTS, ...(cur.defaults || {}), ...(patch.defaults || {}) } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), "utf8");
  return next;
};

/** Tuỳ chọn publish từ defaults (+ ghi đè), dùng chung cho mọi đường publish. */
const publishOptions = (defaults, overrides = {}) => {
  const d = { ...defaults, ...overrides };
  return {
    subfolders: d.subfolders !== false,
    originals: d.originals !== false,
    maxOriginalBytes: Math.max(0, Number(d.maxOriginalMB) || 0) * 1024 * 1024,
    wantPreviews: d.previews !== false,
    liveSync: d.liveSync !== false,
  };
};

module.exports = { loadSettings, saveSettings, publishOptions, findEnv, settingsFile, DEFAULT_BASE, DEFAULT_STORE, DEFAULTS };
