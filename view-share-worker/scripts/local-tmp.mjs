#!/usr/bin/env node
/**
 * Run a command with TMP/TEMP pointed at ./.temp/tmp.
 * On this Windows host workerd cannot create directories inside the system
 * %TEMP% ("CreateDirectory: Access is denied; path = miniflare-CacheObject"),
 * which breaks `wrangler types`, `wrangler dev` and `vite dev`.
 * Usage: node scripts/local-tmp.mjs <command> [...args]
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = join(root, ".temp", "tmp");
mkdirSync(tmp, { recursive: true });
const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error("usage: node scripts/local-tmp.mjs <command> [...args]");
  process.exit(2);
}
const child = spawn(cmd, args, { stdio: "inherit", shell: process.platform === "win32", env: { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp } });
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
