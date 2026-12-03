import { open } from "node:fs/promises";

const LOG_BYTES = 64 * 1024;
const PNG_BYTES = 20 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

export interface SourceInfo {
  path: string;
  modifiedAt?: string;
  bytes?: number;
  error?: string;
}

export type LogTone = "normal" | "highlight" | "muted" | "error";

// provider가 쓰는 표시 줄. JSON 줄({time,label,text,tone})이 아니면 text만 있는 일반 줄로 본다.
export interface LogLine {
  time?: string;
  label?: string;
  text: string;
  tone?: LogTone;
}

export interface EvidenceFrame {
  observedAt: string;
  image: SourceInfo & { dataUrl?: string };
  log: SourceInfo & { text: string; lines: LogLine[]; truncated: boolean; pendingLine: boolean; redacted: boolean };
}

const TONES = new Set(["normal", "highlight", "muted", "error"]);

function parseLine(line: string): LogLine {
  if (line.startsWith("{")) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value.text === "string") {
        return {
          time: typeof value.time === "string" ? value.time : undefined,
          label: typeof value.label === "string" ? value.label : undefined,
          text: value.text,
          tone: TONES.has(value.tone) ? value.tone : undefined,
        };
      }
    } catch {}
  }
  return { text: line };
}

export function formatLogLine(line: LogLine): string {
  return [line.time, line.label, line.text].filter(Boolean).join("  ");
}

// 원본 파일은 그대로 두고, 알려진 자격증명 형태만 표시·보존 전에 마스킹한다.
// 자유 형식 로그의 이름·본문 등 모든 개인정보 제거를 보장하지는 않는다.
export function redactLog(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[마스킹]@")
    .replace(/(^|\n)(\s*(?:authorization|cookie|set-cookie)\s*:\s*)[^\n]*/gi, "$1$2[마스킹]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, "[마스킹]")
    .replace(/(\b(?:password|passwd|(?:client[_-]?)?secret|api[_-]?key|(?:access[_-]?|refresh[_-]?|id[_-]?)?token|authorization|cookie|set-cookie)\b["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, "$1[마스킹]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[마스킹]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[이메일 마스킹]");
}

async function readSource(path: string, limit: number, tail: boolean) {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("일반 파일이 아닙니다.");
    if (!tail && info.size > limit) throw new Error("화면 PNG가 20MB를 넘습니다.");
    const offset = tail ? Math.max(0, info.size - limit) : 0;
    const buffer = Buffer.alloc(Math.min(limit, info.size));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    return {
      buffer: buffer.subarray(0, bytesRead),
      offset,
      path,
      modifiedAt: info.mtime.toISOString(),
      bytes: info.size,
    };
  } finally {
    await file.close();
  }
}

export async function readEvidence(imagePath: string, logPath: string): Promise<EvidenceFrame> {
  const frame: EvidenceFrame = {
    observedAt: new Date().toISOString(),
    image: { path: imagePath },
    log: { path: logPath, text: "", lines: [], truncated: false, pendingLine: false, redacted: false },
  };
  await Promise.all([
    (async () => {
      try {
        const source = await readSource(imagePath, PNG_BYTES, false);
        const png = source.buffer;
        if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE) || png.subarray(-8, -4).toString() !== "IEND") {
          throw new Error("완성된 PNG가 아닙니다. 화면 producer의 다음 갱신을 기다립니다.");
        }
        frame.image = { path: imagePath, modifiedAt: source.modifiedAt, bytes: source.bytes, dataUrl: `data:image/png;base64,${png.toString("base64")}` };
      } catch (error) {
        frame.image.error = error instanceof Error ? error.message : String(error);
      }
    })(),
    (async () => {
      try {
        const source = await readSource(logPath, LOG_BYTES, true);
        let text = source.buffer.toString("utf8");
        // 경계에 걸린 첫 줄과 쓰는 중인 마지막 줄은 공개하지 않는다. 쪼개진 비밀 값이 마스킹을 빠져나가지 않게 한다.
        if (source.offset > 0) text = text.slice(text.indexOf("\n") + 1);
        const lastNewline = text.lastIndexOf("\n");
        const pendingLine = text.length > 0 && lastNewline !== text.length - 1;
        const complete = lastNewline < 0 ? "" : text.slice(0, lastNewline);
        const all = complete ? complete.split("\n") : [];
        let redacted = false;
        // JSON을 먼저 풀고 필드별로 가린다. 줄 전체를 가리면 JSON이 깨져 원문이 그대로 보일 수 있다.
        const mask = (value: string | undefined) => {
          if (value === undefined) return undefined;
          const masked = redactLog(value);
          if (masked !== value) redacted = true;
          return masked;
        };
        const lines = all.slice(-200).map(parseLine).map((line) => ({ ...line, time: mask(line.time), label: mask(line.label), text: mask(line.text)! }));
        frame.log = {
          path: logPath, modifiedAt: source.modifiedAt, bytes: source.bytes,
          text: lines.map(formatLogLine).join("\n"),
          lines,
          truncated: source.offset > 0 || all.length > 200,
          pendingLine, redacted,
        };
      } catch (error) {
        frame.log.error = error instanceof Error ? error.message : String(error);
      }
    })(),
  ]);
  return frame;
}
