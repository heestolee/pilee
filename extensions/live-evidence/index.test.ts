import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import extension from "./index.ts";
import { setGlimpseOpenForTests } from "../utils/glimpse.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOZkAAAAASUVORK5CYII=", "base64");

test("등록된 도구의 start → 고정 capture → stop과 출처·파일 권한·원본 보존을 검증한다", async () => {
  let tool: any;
  const events = new Map<string, () => Promise<void>>();
  extension({ registerTool: (value: unknown) => { tool = value; }, on: (name: string, callback: () => Promise<void>) => events.set(name, callback) } as any);
  assert.equal(tool.name, "live_evidence");
  assert.equal(tool.executionMode, "sequential");
  let nativeCaptures = 0;
  // 이 테스트는 bridge 계약만 검증한다. 실제 렌더링은 별도 macOS fixture 실행으로 확인한다.
  setGlimpseOpenForTests((_html, _options) => {
    const window = new EventEmitter() as any;
    window.close = () => window.emit("closed");
    window._write = (message: any) => {
      if (message.type === "resize") queueMicrotask(() => window.emit("message", { type: "tft-visual-ready", width: 1100, height: 800 }));
      if (message.type === "snapshot") {
        nativeCaptures++;
        queueMicrotask(() => window.emit("message", { ...message, type: "snapshot", dataUrl: `data:image/png;base64,${PNG.toString("base64")}`, pixelWidth: 1100, pixelHeight: 800 }));
      }
    };
    queueMicrotask(() => window.emit("message", { type: "tft-visual-ready", width: 1100, height: 800 }));
    return window;
  });
  const dir = await mkdtemp(join(tmpdir(), "live-tool-test-"));
  const ctx = { cwd: dir, hasUI: false, sessionManager: { getSessionFile: () => "fixture-session" } };
  const call = async (params: Record<string, unknown>, context = ctx) => (await tool.execute("test", params, new AbortController().signal, undefined, context)).details;
  try {
    await writeFile(join(dir, "screen.png"), PNG);
    const original = "12:00 screen_view=home email=person@example.test\nAuthorization: Bearer fake_access_token\n";
    await writeFile(join(dir, "events.log"), original);
    const started = await call({ action: "start", imagePath: "screen.png", logPath: "events.log", title: "독립 fixture" });
    const other = { ...ctx, sessionManager: { getSessionFile: () => "another-session" } };
    await assert.rejects(call({ action: "capture", runId: started.runId }, other), /현재 세션/);
    const captured = await call({ action: "capture", runId: started.runId });
    assert.equal(nativeCaptures, 1);
    const manifest = JSON.parse(await readFile(join(captured.directory, "manifest.json"), "utf8"));
    const html = await readFile(join(captured.directory, "index.html"), "utf8");
    const displayed = await readFile(join(captured.directory, "displayed.log"), "utf8");
    assert.equal(manifest.observedAt, captured.observedAt);
    assert.equal(manifest.image.path, join(dir, "screen.png"));
    assert.equal(manifest.log.mode, "redacted-tail");
    assert.equal(manifest.log.redacted, true);
    assert.match(manifest.image.sha256, /^[a-f0-9]{64}$/);
    assert.match(manifest.log.displayedSha256, /^[a-f0-9]{64}$/);
    assert.equal(manifest.log.sha256, undefined);
    assert.ok(!html.includes("fake_access_token") && !displayed.includes("person@example.test"));
    assert.ok(!html.includes(started.url));
    assert.equal((await stat(join(captured.directory, "manifest.json"))).mode & 0o777, 0o600);
    assert.equal(await readFile(join(dir, "events.log"), "utf8"), original);
    assert.equal((await call({ action: "stop", runId: started.runId })).status, "stopped");
    await assert.rejects(fetch(started.url));
    await assert.rejects(call({ action: "capture", runId: started.runId }), /현재 세션/);
  } finally {
    await events.get("session_shutdown")!();
    setGlimpseOpenForTests(undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
