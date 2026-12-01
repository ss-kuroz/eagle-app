#!/usr/bin/env node
/**
 * setup.mjs — đưa Worker eagle-view-share lên Cloudflare:
 *   1. wrangler deploy (binding STORE = Workers VPC service eagle-view-share-store,
 *      Cloudflare Tunnel → server 127.0.0.1:8791)
 *   2. secret ADMIN_TOKEN = EAGLE_VIEW_SHARE_TOKEN từ root .env (qua stdin, không vào argv)
 * Kho trên server deploy riêng: node ../view-share-store/scripts/deploy.mjs
 * Chạy: npm run setup   (cần `wrangler login`)
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envFile = join(root, "..", "..", "..", ".env");

const readEnv = (name) => {
  if (process.env[name]) return process.env[name];
  const line = readFileSync(envFile, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).trim().replace(/^["']|["']$/g, "") : "";
};

const wrangler = (args, input) => {
  const r = spawnSync("npx", ["wrangler", ...args], {
    cwd: root,
    input,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: [input ? "pipe" : "inherit", "pipe", "pipe"],
  });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
};

const token = readEnv("EAGLE_VIEW_SHARE_TOKEN");
if (token.length < 24) {
  console.error(`Thiếu EAGLE_VIEW_SHARE_TOKEN (≥ 24 ký tự) trong ${envFile}`);
  process.exit(1);
}

const dep = wrangler(["deploy"]);
console.error(dep.out);
if (dep.code !== 0) process.exit(1);

const sec = wrangler(["secret", "put", "ADMIN_TOKEN"], token);
if (sec.code !== 0) {
  console.error(sec.out);
  process.exit(1);
}
const url = (dep.out.match(/https:\/\/[^\s]+\.workers\.dev/) || [])[0] || null;
console.log(JSON.stringify({ ok: true, url }, null, 2));
