import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

function setup(t, id, fetch) {
  const before = globalThis.caches;
  globalThis.caches = { default: { async match() {}, async put() {} } };
  t.after(() => {
    if (before) globalThis.caches = before;
    else delete globalThis.caches;
  });
  return async () => {
    const req = new Request("https://example.org/api/view/" + id);
    const response = await worker.fetch(req, { STORE: { fetch } });
    return { status: response.status, data: await response.json() };
  };
}

test("a stalled request cannot block a later viewer or restore a deleted share", { timeout: 3000 }, async t => {
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  let reads = 0;
  const view = setup(t, "cancel01", () => {
    if (++reads > 1) return new Response(null, { status: 404 });
    started.resolve();
    return first.promise;
  });
  const stalled = view();
  await started.promise;
  assert.equal((await view()).status, 404);
  first.resolve(Response.json({ title: "old" }));
  assert.equal((await stalled).status, 404);
  assert.equal((await view()).status, 404);
  assert.equal(reads, 2);
});

test("concurrent viewers reuse completed data during a normal store read", async t => {
  let reads = 0;
  const view = setup(t, "normal01", async () => {
    reads++;
    await new Promise(resolve => setTimeout(resolve, 40));
    return Response.json({ title: "Album" });
  });
  const results = await Promise.all(Array.from({ length: 20 }, view));
  assert.ok(results.every(r => r.status === 200 && r.data.title === "Album"));
  assert.equal(reads, 1);
});
