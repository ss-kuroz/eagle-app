import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker from "../src/index.js";

test("catalog exposes thumbnails only for authorized shares", async () => {
  const thumb = "i/a/t1-2/thumb.png";
  const row = { id: "public1", title: "Album", itemCount: 5, updatedAt: 123, thumbs: [thumb] };
  const env = {
    ADMIN_TOKEN: "mock",
    STORE: { async fetch(url, { headers }) {
      assert.equal(new URL(url).pathname, "/internal/catalog");
      assert.equal(headers.get("authorization"), "Bearer mock");
      return Response.json([
        { ...row, source: "private", thumbs: [thumb, "i/a/t1-2/file.png", "../file.png"] },
        { ...row, id: "locked1", passwordHash: "secret", options: {} },
      ]);
    } },
  };
  const get = cookie => worker.fetch(new Request("https://example.org/api/catalog", { headers: { cookie } }), env);
  const response = await get("vs_locked1=wrong");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { shares: [row, { id: "locked1", title: "Album", locked: true }] });
  const mac = createHmac("sha256", "mock").update("locked1:secret").digest("hex");
  assert.deepEqual(await (await get("vs_locked1=" + mac)).json(), { shares: [row, { ...row, id: "locked1" }] });
});
