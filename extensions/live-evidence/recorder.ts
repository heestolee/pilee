import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getGlimpseOpen } from "../utils/glimpse.ts";
import type { EvidenceFrame } from "./evidence.ts";
import { buildEvidencePage, type EvidenceHeader } from "./viewer.ts";

const MAX_FRAMES = 1500;
const MAX_RECORDING_MS = 15 * 60 * 1000;
const MAX_CONSECUTIVE_ERRORS = 5;

type Message = Record<string, unknown>;
type Win = {
  on(event: string, listener: (value: any) => void): unknown;
  off(event: string, listener: (value: any) => void): unknown;
  setHTML?(html: string): void;
  close(): void;
  _write?(message: Record<string, unknown>): void;
};

// 녹화 동안 숨김 WebView 하나를 재사용한다. 프레임마다 창 프로세스를 새로 띄우면 촬영 간격이 크게 늘어난다.
async function openSnapshotter() {
  const open = await getGlimpseOpen();
  if (!open) throw new Error("Glimpse WebView를 사용할 수 없어 녹화를 시작하지 못했습니다.");
  const win = open("<!doctype html><html><body><script>setTimeout(()=>window.glimpse.send({type:'snapshotter-ready'}),0)</script></body></html>", { title: "live evidence 녹화", width: 1440, height: 920, hidden: true, noDock: true }) as unknown as Win;
  let closed = false;
  let size = { width: 0, height: 0 };
  win.on("closed", () => { closed = true; });
  const waitFor = (match: (message: Message) => boolean, timeoutMs: number) => new Promise<Message>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); win.off("message", onMessage); win.off("closed", onClosed); };
    const onMessage = (message: Message) => { if (message && typeof message === "object" && match(message)) { cleanup(); resolve(message); } };
    const onClosed = () => { cleanup(); reject(new Error("녹화용 WebView가 닫혔습니다.")); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("녹화용 WebView가 응답하지 않습니다.")); }, timeoutMs);
    win.on("message", onMessage);
    win.on("closed", onClosed);
  });
  const ready = (timeoutMs: number) => waitFor((m) => m.type === "tft-visual-ready", timeoutMs);
  // Glimpse는 호스트 준비 시점에 초기 HTML을 다시 쓴다. 그 전에 프레임을 넣으면 초기 페이지에 덮여 응답이 오지 않는다.
  try {
    await waitFor((m) => m.type === "snapshotter-ready", 15_000);
  } catch (error) {
    try { win.close(); } catch {}
    throw new Error("녹화용 WebView가 열리지 않습니다.");
  }
  return {
    async snapshot(html: string): Promise<Buffer> {
      if (closed) throw new Error("녹화용 WebView가 닫혔습니다.");
      const loaded = ready(15_000);
      if (win.setHTML) win.setHTML(html);
      else win._write?.({ type: "html", html: Buffer.from(html).toString("base64") });
      const message = await loaded;
      const width = Math.max(1, Math.min(4_000, Math.ceil(Number(message.width) || 1)));
      const height = Math.max(1, Math.min(4_000, Math.ceil(Number(message.height) || 1)));
      if (width !== size.width || height !== size.height) {
        const resized = ready(600).catch(() => undefined);
        win._write?.({ type: "resize", width, height });
        await resized;
        size = { width, height };
      }
      const requestId = randomUUID();
      const shot = waitFor((m) => m.type === "snapshot" && m.requestId === requestId, 15_000);
      win._write?.({ type: "snapshot", requestId, x: 0, y: 0, width, height, pixelWidth: Math.ceil(width * Math.min(1.5, 2_200 / width)) });
      const result = await shot;
      if (typeof result.error === "string" && result.error) throw new Error(`화면 촬영 실패: ${result.error}`);
      if (typeof result.dataUrl !== "string" || !result.dataUrl.startsWith("data:image/png;base64,")) throw new Error("화면 촬영 결과가 PNG가 아닙니다.");
      return Buffer.from(result.dataUrl.split(",")[1], "base64");
    },
    close() { try { win.close(); } catch {} },
  };
}

type FrameRecord = { file: string; at: number; observedAt: string; imageModifiedAt?: string; logModifiedAt?: string };

function run(command: string, args: string[], cwd: string) {
  return new Promise<void>((resolve, reject) => {
    execFile(command, args, { cwd, timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`${command} 실패: ${String(stderr || error.message).trim().split("\n").slice(-3).join(" ")}`));
      else resolve();
    });
  });
}

// 같은 화면이 오래 유지된 구간은 maxHoldSeconds로 줄인다. 상태줄의 관찰 시각으로 실제 경과는 확인할 수 있다.
export function buildConcatList(frames: FrameRecord[], stoppedAt: number, maxHoldSeconds: number) {
  const hold = (ms: number) => {
    const seconds = Math.max(0.05, ms / 1000);
    return maxHoldSeconds > 0 ? Math.min(seconds, maxHoldSeconds) : seconds;
  };
  const lines = ["ffconcat version 1.0"];
  frames.forEach((frame, index) => {
    const next = index + 1 < frames.length ? frames[index + 1].at : Math.max(stoppedAt, frame.at + 1000);
    lines.push(`file 'frames/${frame.file}'`, `duration ${hold(next - frame.at).toFixed(3)}`);
  });
  lines.push(`file 'frames/${frames[frames.length - 1].file}'`);
  return lines.join("\n") + "\n";
}

export async function startRecording(options: {
  read: () => Promise<EvidenceFrame>;
  header: EvidenceHeader;
  directory: string;
  intervalMs?: number;
  maxHoldSeconds?: number;
}) {
  const intervalMs = Math.max(200, options.intervalMs ?? 500);
  const maxHoldSeconds = options.maxHoldSeconds ?? 2.5;
  const framesDir = join(options.directory, "frames");
  await mkdir(framesDir, { recursive: true, mode: 0o700 });
  const snapshotter = await openSnapshotter();
  const startedAt = Date.now();
  const frames: FrameRecord[] = [];
  const errors: string[] = [];
  let running = true;
  let limitReason: string | undefined;
  let lastSignature = "";
  let consecutiveErrors = 0;
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const loop = (async () => {
    while (running) {
      const tickStarted = Date.now();
      try {
        const frame = await options.read();
        // 상태줄의 관찰 시각은 제외한다. 화면 PNG나 표시 줄이 바뀐 때만 새 프레임으로 남긴다.
        const signature = hash(frame.image.dataUrl || `error:${frame.image.error}`) + hash(JSON.stringify(frame.log.lines) + (frame.log.error || ""));
        if (signature !== lastSignature) {
          const png = await snapshotter.snapshot(buildEvidencePage(options.header, frame, "record"));
          const file = `${String(frames.length + 1).padStart(5, "0")}.png`;
          await writeFile(join(framesDir, file), png, { mode: 0o600 });
          lastSignature = signature;
          frames.push({ file, at: Date.parse(frame.observedAt), observedAt: frame.observedAt, imageModifiedAt: frame.image.modifiedAt, logModifiedAt: frame.log.modifiedAt });
        }
        consecutiveErrors = 0;
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        if (++consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) { limitReason = "연속 촬영 실패로 녹화를 멈췄습니다."; break; }
      }
      if (frames.length >= MAX_FRAMES) { limitReason = `프레임 ${MAX_FRAMES}장에 도달해 녹화를 멈췄습니다.`; break; }
      if (Date.now() - startedAt >= MAX_RECORDING_MS) { limitReason = "15분 제한에 도달해 녹화를 멈췄습니다."; break; }
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, intervalMs - (Date.now() - tickStarted))));
    }
  })();
  let stoppedAt: number | undefined;
  const halt = async () => {
    running = false;
    await loop;
    snapshotter.close();
    stoppedAt ??= Date.now();
  };
  return {
    status: () => ({ frames: frames.length, startedAt: new Date(startedAt).toISOString(), limitReason, errors: errors.slice(-3) }),
    abort: halt,
    async stop(opts: { keepFrames?: boolean } = {}) {
      await halt();
      const base = { directory: options.directory, frames: frames.length, durationSeconds: (stoppedAt! - startedAt) / 1000, maxHoldSeconds, limitReason, errors: errors.slice(-5) };
      const timeline = { version: 1, startedAt: new Date(startedAt).toISOString(), stoppedAt: new Date(stoppedAt!).toISOString(), intervalMs, maxHoldSeconds, frames };
      await writeFile(join(options.directory, "timeline.json"), JSON.stringify(timeline, null, 2), { mode: 0o600 });
      if (frames.length === 0) return { ...base, gaps: ["촬영된 프레임이 없습니다."] };
      await writeFile(join(options.directory, "frames.ffconcat"), buildConcatList(frames, stoppedAt!, maxHoldSeconds), { mode: 0o600 });
      const outputs: { mp4?: string; gif?: string } = {};
      const gaps: string[] = [];
      const input = ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "frames.ffconcat"];
      try {
        await run("ffmpeg", [...input, "-vf", "scale='trunc(min(1920,iw)/2)*2':-2:flags=lanczos,format=yuv420p", "-r", "30", "-c:v", "libx264", "-crf", "20", "-preset", "medium", "-movflags", "+faststart", "recording.mp4"], options.directory);
        outputs.mp4 = join(options.directory, "recording.mp4");
      } catch (error) { gaps.push(error instanceof Error ? error.message : String(error)); }
      try {
        // 기본 256색 팔레트는 화면 글자를 깨뜨리므로 영상에서 팔레트를 만들어 다시 입힌다.
        await run("ffmpeg", [...input, "-vf", "fps=10,scale='min(1400,iw)':-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle", "recording.gif"], options.directory);
        outputs.gif = join(options.directory, "recording.gif");
      } catch (error) { gaps.push(error instanceof Error ? error.message : String(error)); }
      const keepFrames = opts.keepFrames || gaps.length > 0;
      if (!keepFrames) {
        await rm(framesDir, { recursive: true, force: true });
        await rm(join(options.directory, "frames.ffconcat"), { force: true });
      }
      return { ...base, ...outputs, framesKept: keepFrames, gaps };
    },
  };
}
