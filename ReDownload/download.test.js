// Run with node --test ReDownload/download.test.js on a machine with Video Downloader and FFmpeg.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { replaceVideo, sourceOf, findDownloader, updateMetadata } = require("./js/download");

test("only save changed, non-empty metadata", async () => {
  let saves = 0;
  const item = { name: "Old", annotation: "Notes", async save() { saves++; } };
  await updateMetadata(item, { title: "New", description: " " });
  assert.equal(item.name, "New");
  assert.equal(item.annotation, "Notes");
  await updateMetadata(item, { description: "A\nB" });
  assert.equal(item.annotation, "A\nB");
  await updateMetadata(item, { title: "New", description: "A\r\nB" });
  assert.equal(saves, 2);
});

test("item menu and toolbar open the panel without replacing files, skip repeated clicks", async () => {
  const { main } = require("./manifest.json");
  assert.ok(main.url && !main.serviceMode);
  const events = {};
  const messages = [];
  let downloads = 0;
  let shown = false, start;
  const history = [];
  const item = { id: "a", filePath: "test.mp4", name: "Old", url: "https://example.org", save() {} };
  const eagle = {
    item: { getSelected: async () => [item, { id: "b" }], getById: async () => item },
    app: { theme: "DARK" },
    window: { show() { shown = true; } },
    extraModule: { ffmpeg: { paths: { ffmpeg: "mock" } } },
    notification: { show({ body }) { messages.push(body); } },
  };
  for (const event of ["PluginCreate", "PluginShow", "PluginRun", "PluginBeforeExit", "LibraryChanged"]) {
    eagle["on" + event] = callback => { events[event] = callback; };
  }
  const core = {
    ...require("./js/download"),
    findDownloader: () => "mock",
    async replaceVideo({ onProgress }) {
      downloads++;
      onProgress("Đang tải video 10%");
      now += 4100;
      onProgress("Đang tải video 56%");
      return { title: "New", description: "Notes" };
    },
  };
  let now = 10000;
  require("node:vm").runInNewContext(fs.readFileSync(path.join(__dirname, "js/plugin.js"), "utf8"), {
    Date: { now: () => now },
    eagle, AbortController, console, document: {}, localStorage: {},
    require(name) {
      if (name === "node:path") return path;
      if (name.endsWith("panel.js")) return (_, storage, cb) => {
        start = cb;
        return { busy() {}, progress() {}, summary() {}, theme() {}, error() {}, record(name) { history.push(name); } };
      };
      return core;
    },
  });
  events.PluginCreate({ path: __dirname });
  await events.PluginRun();
  assert.equal(shown, true);
  assert.equal(downloads, 0);
  await Promise.all([start(), start()]);
  assert.equal(downloads, 1);
  assert.ok(messages.some(body => body.includes("1/1 · Đang tải video 56% — Old")));
  assert.ok(!messages.some(body => body.includes("10%")));
  assert.equal(item.name, "New");
  assert.equal(item.annotation, "Notes");
  assert.match(messages.at(-1), /1\/2/);
  await events.PluginRun();
  assert.deepEqual(history, ["New"]);
});

test("bookmark fallback and attached URL precedence", t => {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "redownload-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const item = { ext: "URL", filePath: path.join(dir, "test.url") };
  assert.equal(sourceOf(item), "");
  for (const encoding of ["utf8", "utf16le"]) {
    fs.writeFileSync(item.filePath, "\uFEFF[InternetShortcut]\r\nURL=https://example.org/a?b=2&c=3\r\n", encoding);
    assert.equal(sourceOf(item), "https://example.org/a?b=2&c=3");
  }
  item.url = " https://example.org/b ";
  assert.equal(sourceOf(item), "https://example.org/b");
});

test("download locally and replace only after validation", async t => {
  const ffmpeg = process.env.FFMPEG || "ffmpeg";
  const downloader = findDownloader();
  const data = execFileSync(ffmpeg, [
    "-loglevel", "error", "-f", "lavfi", "-i", "color=size=64x64:duration=1",
    "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
  ]);
  const server = http.createServer((req, res) => {
    const body = req.url === "/ok.mp4" ? data : Buffer.from("broken");
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": body.length });
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const calls = [];
  const item = {
    url: base + "/ok.mp4",
    async replaceFile(file) {
      calls.push(file);
      assert.deepEqual(fs.readFileSync(file), data);
      // Eagle 4 resolves with undefined after refreshing the thumbnail.
    },
  };
  const progress = [];
  const options = { item, downloader, ffmpeg, signal: new AbortController().signal, onProgress: value => progress.push(value) };
  const metadata = await replaceVideo({ ...options, url: sourceOf(item) });
  assert.ok(metadata.title);
  assert.ok(progress.some(value => /100(?:\.0)?%/.test(value)), progress.join(", "));
  assert.deepEqual(progress.slice(-2), ["Đang kiểm tra video", "Đang thay file"]);
  assert.equal(calls.length, 1);
  assert.equal(fs.existsSync(path.dirname(calls[0])), false);
  for (const [replaceFile, expected] of [
    [async () => false, /Eagle không thể thay file/],
    [async () => { throw new Error("File locked"); }, /File locked/],
  ]) {
    await assert.rejects(replaceVideo({ ...options, item: { replaceFile }, url: item.url }), expected);
  }
  await assert.rejects(replaceVideo({ ...options, url: base + "/broken.mp4" }));
  await assert.rejects(replaceVideo({ ...options, url: "file:///example" }));
  await assert.rejects(replaceVideo({ ...options, url: item.url, signal: AbortSignal.abort() }));
  assert.equal(calls.length, 1);
});
