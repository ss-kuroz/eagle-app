#!/usr/bin/env node
/**
 * deploy.mjs — đưa eagle-view-share-store lên server. Idempotent.
 *
 *   node scripts/deploy.mjs [--host <ssh-host>] [--force-restart]
 *
 * --host mặc định EAGLE_VIEW_SHARE_SSH_HOST trong .env (alias ssh, đăng nhập root).
 *
 * 1. Đọc EAGLE_VIEW_SHARE_TOKEN (không in ra) + EAGLE_VIEW_SHARE_URL (Worker, để kho báo
 *    manifest đổi) từ root .env.
 * 2. Gom server.mjs + lib/ + README.md (app/) và unit + install-server.sh vào .temp/bundle.
 * 3. scp lên /root/.eagle-view-share-store-deploy rồi chạy install-server.sh bằng root; token
 *    đi qua STDIN của ssh, không nằm trong argv ở máy nào.
 * In JSON health ra stdout; lỗi ra stderr, exit ≠ 0.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values: a } = parseArgs({ options: { host: { type: "string" }, "force-restart": { type: "boolean", default: false } } });
const envFile = join(root, "..", "..", "..", ".env");
const REMOTE = "/root/.eagle-view-share-store-deploy";

const die = (msg) => {
  console.error(`deploy: ${msg}`);
  process.exit(1);
};

const envMap = Object.fromEntries(
  readFileSync(envFile, "utf8")
    .split(/\r?\n/)
    .map((l) => /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => [m[1], m[2].trim().replace(/^["']|["']$/g, "")]),
);
const token = envMap.EAGLE_VIEW_SHARE_TOKEN || "";
if (token.length < 24) die(`EAGLE_VIEW_SHARE_TOKEN thiếu/ngắn trong ${envFile}`);
if (!/^[A-Za-z0-9._~+/=-]+$/.test(token)) die("token có ký tự không hỗ trợ");
const notifyUrl = (envMap.EAGLE_VIEW_SHARE_URL || "").replace(/\/+$/, "");
if (notifyUrl && !/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(notifyUrl)) die("EAGLE_VIEW_SHARE_URL phải là https://<host>");
if (!notifyUrl) console.error("deploy: thiếu EAGLE_VIEW_SHARE_URL — kho sẽ không báo realtime khi manifest đổi");
a.host ||= envMap.EAGLE_VIEW_SHARE_SSH_HOST;
if (!a.host) die("thiếu --host hoặc EAGLE_VIEW_SHARE_SSH_HOST trong .env");

const bundle = join(root, ".temp", "bundle");
rmSync(bundle, { recursive: true, force: true });
mkdirSync(join(bundle, "app"), { recursive: true });
for (const f of ["server.mjs", "lib", "README.md", "package.json"]) cpSync(join(root, f), join(bundle, "app", f), { recursive: true });
cpSync(join(root, "eagle-view-share-store.service"), join(bundle, "eagle-view-share-store.service"));
cpSync(join(root, "deploy", "install-server.sh"), join(bundle, "install-server.sh"));

const run = (cmd, args, input) => {
  const r = spawnSync(cmd, args, { input, encoding: "utf8", stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
  if (r.status !== 0) die(`${cmd} ${args.slice(0, 2).join(" ")} lỗi:\n${r.stderr || r.stdout}`);
  return r.stdout;
};

run("ssh", [a.host, `rm -rf ${REMOTE} && mkdir -p ${REMOTE} && chmod 700 ${REMOTE}`]);
run("scp", ["-q", "-r", `${bundle}/app`, `${bundle}/eagle-view-share-store.service`, `${bundle}/install-server.sh`, `${a.host}:${REMOTE}/`]);
const out = run("ssh", [a.host, `${a["force-restart"] ? "FORCE_RESTART=1 " : ""}bash ${REMOTE}/install-server.sh ${REMOTE}`], `${token}\n${notifyUrl}\n`);
rmSync(bundle, { recursive: true, force: true });
process.stdout.write(out);
