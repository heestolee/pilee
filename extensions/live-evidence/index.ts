import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { Type } from "typebox";
import { openCompanionUrl } from "../utils/companion-window.ts";
import { captureGlimpseHtmlPng, type GlimpseWindow } from "../utils/glimpse.ts";
import { startRecording } from "./recorder.ts";
import { buildEvidencePage, startEvidenceViewer, type EvidenceHeader } from "./viewer.ts";

export default function liveEvidenceExtension(pi: ExtensionAPI) {
  type Recording = Awaited<ReturnType<typeof startRecording>> & { directory: string };
  type Run = {
    id: string; owner: string; cwd: string; header: EvidenceHeader;
    viewer: Awaited<ReturnType<typeof startEvidenceViewer>>;
    window?: GlimpseWindow;
    recording?: Recording;
  };
  const runs = new Map<string, Run>();
  async function stop(run: Run) {
    runs.delete(run.id);
    try { run.window?.close(); } catch {}
    await run.recording?.abort();
    await run.viewer.close();
  }
  async function cleanup() { await Promise.all([...runs.values()].map(stop)); }
  pi.on("session_shutdown", cleanup);
  pi.on("session_start", cleanup);

  pi.registerTool({
    name: "live_evidence",
    label: "화면·로그 함께 보기",
    executionMode: "sequential",
    description: "실제 producer가 갱신하는 화면 PNG(왼쪽)와 선별된 로그 파일(오른쪽 터미널 창)을 함께 표시한다. capture는 한 장(PNG·HTML·출처 manifest), record_start→record_stop은 화면·로그가 바뀐 프레임을 모아 MP4와 GIF를 만든다. start/capture/record_start/record_stop/stop. 기기·Metro·producer는 조작하지 않는다.",
    promptGuidelines: [
      "네이티브 화면과 Analytics/네트워크/오류 로그의 대응을 보여줄 때 사용한다. 프로젝트별 provider가 승인된 기기에서 PNG를 임시 파일로 찍은 뒤 mv로 교체하고, 실제 프로세스의 필요한 로그만 줄 단위로 선별해 파일에 쓰도록 한다.",
      "iOS Simulator는 같은 패키지의 extensions/live-evidence/producers/ios-log.mjs ios --udid <UDID> --out <폴더>를 백그라운드로 띄운다. --process <앱 프로세스>만 주면 Firebase Analytics를 화면 이름·사용자 속성·업로드 응답으로 정리하고, GA가 아닌 로그(네트워크·콘솔·오류)는 --predicate '<log predicate>'로 걸러 원본 줄을 시각·분류·내용으로 보여 준다(--format firebase|raw로 바꿀 수 있음). 처음 출력한 liveEvidence 값(imagePath·logPath·title·heading·source·filter)을 start에 그대로 넘기고, 끝나면 그 프로세스에 SIGTERM을 보낸다.",
      "로그 파일의 각 줄은 일반 텍스트이거나 {\"time\":\"21:19:28\",\"label\":\"screen_view\",\"text\":\"→ home\",\"tone\":\"highlight\"} 형식의 JSON이다. tone은 normal|highlight|muted|error. heading·source·filter로 터미널 머리말에 원본 명령과 표시 기준을 적는다.",
      "이미 있는 정적 PNG나 과거 로그를 실시간 수집이라고 소개하지 않는다. 상태줄의 화면·로그 갱신 시각을 확인하고 멈춰 있으면 producer부터 확인한다.",
      "녹화는 화면 PNG 내용이나 표시 줄이 바뀔 때만 프레임을 남기고, 같은 화면이 오래 유지된 구간은 maxHoldSeconds(기본 2.5초)로 줄인다. 실제 경과는 각 프레임 상태줄의 관찰 시각으로 확인한다.",
      "마스킹은 보조 처리이며 화면과 자유 형식 개인정보는 제거하지 않는다. 공유 전 확인한다. 종료는 live_evidence stop 후 해당 provider에서 자신이 시작한 수집기만 종료한다.",
    ],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("capture"), Type.Literal("record_start"), Type.Literal("record_stop"), Type.Literal("stop")]),
      runId: Type.Optional(Type.String()),
      imagePath: Type.Optional(Type.String({ description: "provider가 갱신하는 실제 PNG 파일. start에 필수." })),
      logPath: Type.Optional(Type.String({ description: "실제 프로세스에서 선별한 로그 파일(텍스트 또는 JSON 줄). start에 필수." })),
      title: Type.Optional(Type.String({ description: "터미널 창 제목줄" })),
      heading: Type.Optional(Type.String({ description: "터미널 첫 줄(굵게). 예: 앱 · 기기 · 번들 ID" })),
      source: Type.Optional(Type.String({ description: "원본: 줄. 실제 로그 수집 명령과 조건" })),
      filter: Type.Optional(Type.String({ description: "표시: 줄. 원본에서 골라 보여주는 기준" })),
      maxHoldSeconds: Type.Optional(Type.Number({ description: "record_start: 변화 없는 구간의 최대 표시 시간(초). 0이면 줄이지 않음. 기본 2.5" })),
      keepFrames: Type.Optional(Type.Boolean({ description: "record_stop: 인코딩 후에도 PNG 프레임을 남긴다" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const owner = ctx.sessionManager.getSessionFile() || ctx.cwd;
      const result = (details: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details });
      if (params.action === "start") {
        if (!params.imagePath || !params.logPath) throw new Error("start에는 imagePath와 logPath가 필요합니다.");
        for (const run of runs.values()) if (run.owner === owner) await stop(run);
        const header: EvidenceHeader = { title: params.title || "실제 화면 · 로그", heading: params.heading, source: params.source, filter: params.filter };
        const viewer = await startEvidenceViewer(resolve(ctx.cwd, params.imagePath), resolve(ctx.cwd, params.logPath), header);
        const run: Run = { id: randomUUID(), owner, cwd: ctx.cwd, header, viewer };
        runs.set(run.id, run);
        try {
          const opened = ctx.hasUI ? await openCompanionUrl(pi, ctx, viewer.url, header.title, { key: `live-evidence:${run.id}`, openLinks: false, width: 1460, height: 960 }) : undefined;
          run.window = opened?.window;
          run.window?.on("closed", () => { void stop(run).catch(() => {}); });
          signal?.throwIfAborted();
          return result({ runId: run.id, viewer: opened?.mode || "url", url: viewer.url, note: "파일 변경을 1초마다 관찰합니다. 원본 producer의 실행 여부는 별도로 확인하세요. 창을 닫거나 stop하면 이 viewer와 진행 중인 녹화만 종료합니다." });
        } catch (error) { await stop(run); throw error; }
      }
      const run = params.runId ? runs.get(params.runId) : [...runs.values()].find((r) => r.owner === owner);
      if (!run || run.owner !== owner) throw new Error("현재 세션의 실행을 찾지 못했습니다. start로 시작하세요.");
      if (params.action === "stop") {
        const recording = run.recording;
        run.recording = undefined;
        const recorded = recording ? await recording.stop() : undefined;
        await stop(run);
        return result({ runId: run.id, status: "stopped", recording: recorded, note: "이 viewer의 서버·창만 종료했습니다. 원본 파일과 외부 producer는 유지됩니다." });
      }
      if (params.action === "record_start") {
        if (run.recording) throw new Error("이미 녹화 중입니다. record_stop으로 먼저 끝내세요.");
        const directory = join(run.cwd, ".context", "live-evidence", run.id, `recording-${new Date().toISOString().replace(/[:.]/g, "-")}`);
        const recording = await startRecording({ read: run.viewer.read, header: run.header, directory, maxHoldSeconds: params.maxHoldSeconds });
        run.recording = { ...recording, directory };
        return result({ runId: run.id, status: "recording", directory, note: "화면 PNG나 표시 줄이 바뀔 때마다 프레임을 남깁니다. 조작을 마치면 record_stop으로 MP4·GIF를 만드세요. 최대 15분." });
      }
      if (params.action === "record_stop") {
        const recording = run.recording;
        if (!recording) throw new Error("진행 중인 녹화가 없습니다.");
        run.recording = undefined;
        const recorded = await recording.stop({ keepFrames: params.keepFrames });
        const manifest = {
          version: 1, runId: run.id, header: run.header, ...recorded,
          limits: ["화면·로그가 바뀐 순간만 프레임으로 남기며 변화 없는 구간은 maxHoldSeconds로 줄임", "두 원본의 동시 생성·인과관계는 자동 보장하지 않음", "화면·자유 형식 개인정보는 자동 제거하지 않음"],
        };
        await writeFile(join(recording.directory, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
        return result({ runId: run.id, ...recorded, note: "제품 동작의 PASS 판정이나 외부 업로드는 수행하지 않았습니다. GIF·MP4를 열어 조작과 로그 순서를 직접 확인하세요." });
      }
      // 두 원본을 한 번 읽은 뒤 고정한다. HTML/PNG/로그/manifest가 서로 다른 polling 회차를 사용하지 않는다.
      const frame = await run.viewer.read();
      const html = buildEvidencePage(run.header, frame, "capture");
      const png = await captureGlimpseHtmlPng(html, { title: `${run.header.title} · 고정 캡처` });
      signal?.throwIfAborted();
      const out = join(run.cwd, ".context", "live-evidence", run.id, randomUUID());
      await mkdir(out, { recursive: true, mode: 0o700 });
      const { dataUrl: imageDataUrl, ...image } = frame.image;
      const { text, lines: _lines, ...log } = frame.log;
      const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
      const manifest = {
        version: 1, runId: run.id, header: run.header, observedAt: frame.observedAt,
        capturedAt: new Date().toISOString(),
        image: { ...image, sha256: imageDataUrl ? hash(Buffer.from(imageDataUrl.split(",")[1], "base64")) : undefined },
        log: { ...log, mode: "redacted-tail", maxBytes: 65536, maxLines: 200, displayedSha256: hash(text), includesExistingHistory: true },
        capture: { width: png.pixelWidth, height: png.pixelHeight },
        limits: ["두 원본의 동시 생성·인과관계는 자동 보장하지 않음", "화면·자유 형식 개인정보는 자동 제거하지 않음", "원본 producer 수명은 provider 소유"],
      };
      await Promise.all([
        writeFile(join(out, "screen-and-log.png"), Buffer.from(png.dataUrl.split(",")[1], "base64"), { mode: 0o600 }),
        writeFile(join(out, "index.html"), html, { mode: 0o600 }),
        writeFile(join(out, "displayed.log"), text, { mode: 0o600 }),
        writeFile(join(out, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 }),
      ]);
      return result({ runId: run.id, directory: out, observedAt: frame.observedAt, imageModifiedAt: image.modifiedAt, logModifiedAt: log.modifiedAt, sourceErrors: [image.error, log.error].filter(Boolean), note: "고정된 동일 관찰값의 PNG·자체 완결 HTML·마스킹 로그·출처 manifest를 보존했습니다. 제품 동작의 PASS 판정이나 외부 업로드는 수행하지 않았습니다." });
    },
  });
}
