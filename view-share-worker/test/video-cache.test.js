import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

test("bytes=0- streams one video to both the player and the full-file cache", async t => {
  const key = "i/B/v1/preview.mp4";
  const url = "https://example.org/f/video01/" + key;
  const writes = new Map();
  const pending = [];
  const before = globalThis.caches;
  globalThis.caches = { default: {
    async match() { return undefined; },
    async put(request, response) { writes.set(request.url, response); },
  } };
  t.after(() => { if (before) globalThis.caches = before; else delete globalThis.caches; });
  let reads = 0;
  const env = { STORE: { async fetch(input) {
    if (input.endsWith("/manifest/video01")) return Response.json({ items: { B: { preview: key } } });
    reads++;
    return new Response("abcd", {
      status: 206,
      headers: { "content-length": "4", "content-range": "bytes 0-3/4", "content-type": "video/mp4" },
    });
  } } };
  const req = new Request(url, { headers: { range: "bytes=0-" } });
  const player = await worker.fetch(req, env, { waitUntil: p => pending.push(p) });
  await Promise.all(pending);
  assert.equal(reads, 1);
  assert.equal(player.status, 206);
  assert.equal(player.headers.get("content-range"), "bytes 0-3/4");
  assert.equal(await player.text(), "abcd");
  const cached = writes.get(url);
  assert.equal(cached.status, 200);
  assert.equal(cached.headers.get("content-range"), null);
  assert.equal(await cached.text(), "abcd");
});
