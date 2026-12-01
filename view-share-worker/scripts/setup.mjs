#!/usr/bin/env node
/**
 * setup.mjs — đưa Worker eagle-view-share lên Cloudflare:
 *   1. sinh wrangler.deploy.jsonc (gitignored) = wrangler.jsonc + binding STORE tới Workers
 *      VPC service có id EAGLE_VIEW_SHARE_VPC_SERVICE_ID (.env) — id không nằm trong repo
 *   2. wrangler deploy -c wrangler.deploy.jsonc
 *   3. secret ADMIN_TOKEN = EAGLE_VIEW_SHARE_TOKEN từ .env (qua stdin, không vào argv)
 * Kho trên server deploy riêng: node ../view-share-store/scripts/deploy.mjs
 * Chạy: npm run setup   (cần `wrangler login`)
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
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

const vpc = readEnv("EAGLE_VIEW_SHARE_VPC_SERVICE_ID");
if (!/^[0-9a-f-]{36}$/i.test(vpc)) {
  console.error("Thiếu EAGLE_VIEW_SHARE_VPC_SERVICE_ID (id Workers VPC service tới kho) trong .env");
  process.exit(1);
}
const base = JSON.parse(
  readFileSync(join(root, "wrangler.jsonc"), "utf8")
    .split(String.fromCharCode(10))
    .filter((l) => !l.trim().startsWith("//"))
    .join(String.fromCharCode(10)),
);
base.vpc_services = [{ binding: "STORE", service_id: vpc }];
writeFileSync(join(root, "wrangler.deploy.jsonc"), JSON.stringify(base, null, 2));
const dep = wrangler(["deploy", "-c", "wrangler.deploy.jsonc"]);
console.error(dep.out);
if (dep.code !== 0) process.exit(1);

const sec = wrangler(["secret", "put", "ADMIN_TOKEN"], token);
if (sec.code !== 0) {
  console.error(sec.out);
  process.exit(1);
}
const url = (dep.out.match(/https:\/\/[^\s]+\.workers\.dev/) || [])[0] || null;
console.log(JSON.stringify({ ok: true, url }, null, 2));
