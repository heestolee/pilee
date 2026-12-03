import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile, readFile, stat, rm, appendFile, access } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import extension from "./index.ts";
import { buildConcatList } from "./recorder.ts";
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

test("변화 없는 구간은 maxHoldSeconds로 줄이고 마지막 프레임을 붙인다", () => {
  const list = buildConcatList([{ file: "00001.png", at: 0, observedAt: "" }, { file: "00002.png", at: 10_000, observedAt: "" }, { file: "00003.png", at: 10_400, observedAt: "" }], 11_000, 2.5);
  assert.equal(list, "ffconcat version 1.0\nfile 'frames/00001.png'\nduration 2.500\nfile 'frames/00002.png'\nduration 0.400\nfile 'frames/00003.png'\nduration 1.000\nfile 'frames/00003.png'\n");
  assert.match(buildConcatList([{ file: "a.png", at: 0, observedAt: "" }, { file: "b.png", at: 10_000, observedAt: "" }], 10_100, 0), /duration 10\.000/);
});

test("record_start → 화면·로그 변화 → record_stop이 실제 ffmpeg로 MP4·GIF를 만들고 프레임을 정리한다", async (t) => {
  try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); } catch { t.skip("ffmpeg 없음"); return; }
  const dir = await mkdtemp(join(tmpdir(), "live-record-test-"));
  const frame = join(dir, "frame.png");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x334455:s=320x200", "-frames:v", "1", frame]);
  const framePng = await readFile(frame);
  let tool: any;
  const events = new Map<string, () => Promise<void>>();
  extension({ registerTool: (value: unknown) => { tool = value; }, on: (name: string, callback: () => Promise<void>) => events.set(name, callback) } as any);
  const written: string[] = [];
  setGlimpseOpenForTests(() => {
    const window = new EventEmitter() as any;
    const ready = () => queueMicrotask(() => window.emit("message", { type: "tft-visual-ready", width: 320, height: 200 }));
    window.close = () => window.emit("closed");
    let loaded = false;
    // 실제 Glimpse처럼 초기 페이지 로드 전에 쓴 HTML은 초기 HTML로 덮여 준비 신호가 오지 않는다.
    setTimeout(() => { loaded = true; window.emit("message", { type: "snapshotter-ready" }); }, 20);
    window.setHTML = (html: string) => { if (!loaded) return; written.push(html); ready(); };
    window._write = (message: any) => {
      if (message.type === "resize") ready();
      if (message.type === "snapshot") queueMicrotask(() => window.emit("message", { type: "snapshot", requestId: message.requestId, dataUrl: `data:image/png;base64,${framePng.toString("base64")}` }));
    };
    return window;
  });
  const ctx = { cwd: dir, hasUI: false, sessionManager: { getSessionFile: () => "record-session" } };
  const call = async (params: Record<string, unknown>) => (await tool.execute("test", params, new AbortController().signal, undefined, ctx)).details;
  try {
    await writeFile(join(dir, "screen.png"), PNG);
    await writeFile(join(dir, "events.log"), JSON.stringify({ time: "10:00:00", label: "screen_view", text: "→ home", tone: "highlight" }) + "\n");
    await call({ action: "start", imagePath: "screen.png", logPath: "events.log", title: "녹화 fixture", source: "fixture 파일", filter: "모든 줄" });
    const started = await call({ action: "record_start", maxHoldSeconds: 1 });
    await assert.rejects(call({ action: "record_start" }), /이미 녹화 중/);
    await new Promise((resolve) => setTimeout(resolve, 800));
    await appendFile(join(dir, "events.log"), JSON.stringify({ time: "10:00:01", label: "screen_view", text: "→ detail", tone: "highlight" }) + "\n");
    await new Promise((resolve) => setTimeout(resolve, 800));
    const stopped = await call({ action: "record_stop" });
    assert.equal(stopped.frames, 2);
    assert.deepEqual(stopped.gaps, []);
    assert.equal(stopped.framesKept, false);
    for (const file of [stopped.mp4, stopped.gif]) assert.ok((await stat(file)).size > 0);
    await assert.rejects(access(join(started.directory, "frames")));
    const timeline = JSON.parse(await readFile(join(started.directory, "timeline.json"), "utf8"));
    assert.equal(timeline.frames.length, 2);
    const manifest = JSON.parse(await readFile(join(started.directory, "manifest.json"), "utf8"));
    assert.equal(manifest.header.source, "fixture 파일");
    assert.ok(written.every((html) => html.includes("● 녹화")));
    assert.match(written[1], /detail/);
    const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", stopped.mp4], { encoding: "utf8" });
    assert.ok(Number(probe) > 0.5 && Number(probe) < 3, probe);
    await assert.rejects(call({ action: "record_stop" }), /진행 중인 녹화가 없습니다/);
    await call({ action: "record_start" });
    const closed = await call({ action: "stop" });
    assert.equal(closed.status, "stopped");
    assert.ok(closed.recording);
  } finally {
    await events.get("session_shutdown")!();
    setGlimpseOpenForTests(undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
