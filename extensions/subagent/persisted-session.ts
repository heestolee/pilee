/** biome-ignore-all lint/suspicious/noExplicitAny: persisted JSONL entries are dynamic runtime data. */
import * as fs from "node:fs";
import type { Message } from "@mariozechner/pi-ai";

export interface CompletionMarker {
	exitCode: number;
	stopReason?: string;
	runtime?: string;
	timestamp?: number;
	/** 이 시도가 실패해 같은 세션 파일에서 다음 fallback 모델 시도가 이어진다 */
	fallbackPending?: boolean;
}

export interface PersistedSessionReadOptions {
	startOffset?: number;
}

export interface PersistedSessionSnapshot {
	messages: Message[];
	latestActivityAt?: number;
	finalOutput: string;
	terminalStopReason?: string;
	terminalErrorMessage?: string;
	completionMarker?: CompletionMarker;
	isTerminal: boolean;
}

export interface DisplayTaskUpdateEntry {
	runId: number;
	task: string;
	displayTask: string;
	startedAt: number;
	updatedAt?: number;
}

function parseTimestamp(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	if (typeof raw === "string") {
		const parsed = Date.parse(raw);
		if (!Number.isNaN(parsed)) return parsed;
	}
	return undefined;
}

function extractFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		for (const part of msg.content) {
			if (part.type === "text" && part.text) return part.text;
		}
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		for (const part of msg.content) {
			if (part.type === "thinking" && part.thinking) return part.thinking;
		}
	}
	return "";
}

export function getSessionFileMtimeMs(sessionFile?: string): number | undefined {
	if (!sessionFile) return undefined;
	try {
		return fs.statSync(sessionFile).mtimeMs;
	} catch {
		return undefined;
	}
}

export function getSessionFileSize(sessionFile?: string): number {
	if (!sessionFile) return 0;
	try {
		return fs.statSync(sessionFile).size;
	} catch {
		return 0;
	}
}

export function appendCompletionMarker(sessionFile: string | undefined, marker: CompletionMarker): void {
	if (!sessionFile) return;
	const entry = {
		type: "subagent_done",
		timestamp: marker.timestamp ?? Date.now(),
		exitCode: marker.exitCode,
		stopReason: marker.stopReason,
		runtime: marker.runtime,
		...(marker.fallbackPending && { fallbackPending: true }),
	};
	try {
		fs.appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`, "utf8");
	} catch {
		// best effort only
	}
}

export function appendDisplayTaskUpdate(sessionFile: string | undefined, update: DisplayTaskUpdateEntry): void {
	if (!sessionFile) return;
	const timestamp = new Date(update.updatedAt ?? Date.now()).toISOString();
	const entry = {
		type: "custom",
		customType: "subagent-display-task",
		data: {
			runId: update.runId,
			task: update.task,
			displayTask: update.displayTask,
			startedAt: update.startedAt,
			updatedAt: update.updatedAt ?? Date.now(),
		},
		id: `subagent-display-task-${update.runId}-${Math.random().toString(16).slice(2, 10)}`,
		timestamp,
	};
	try {
		fs.appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`, "utf8");
	} catch {
		// best effort only
	}
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: persisted-session parsing handles mixed legacy/new JSONL entries in one pass.
export function readPersistedSessionSnapshot(
	sessionFile?: string,
	options: PersistedSessionReadOptions = {},
): PersistedSessionSnapshot {
	if (!sessionFile || !fs.existsSync(sessionFile)) {
		return { messages: [], finalOutput: "", isTerminal: false };
	}

	let raw = "";
	try {
		const buffer = fs.readFileSync(sessionFile);
		const startOffset = Math.max(0, Math.min(options.startOffset ?? 0, buffer.length));
		raw = buffer.subarray(startOffset).toString("utf8");
	} catch {
		return { messages: [], finalOutput: "", isTerminal: false };
	}

	const messages: Message[] = [];
	let latestActivityAt: number | undefined;
	let terminalStopReason: string | undefined;
	let terminalErrorMessage: string | undefined;
	let completionMarker: CompletionMarker | undefined;

	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;

		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}

		if (entry?.type === "subagent_done") {
			const markerTs = parseTimestamp(entry.timestamp);
			if (markerTs && (latestActivityAt == null || markerTs > latestActivityAt)) latestActivityAt = markerTs;
			completionMarker = {
				exitCode: typeof entry.exitCode === "number" ? entry.exitCode : 0,
				stopReason: typeof entry.stopReason === "string" ? entry.stopReason : undefined,
				runtime: typeof entry.runtime === "string" ? entry.runtime : undefined,
				timestamp: markerTs,
				fallbackPending: entry.fallbackPending === true || undefined,
			};
			continue;
		}

		if (entry?.type !== "message" || !entry.message) continue;
		const message = entry.message as Message & { stopReason?: string; timestamp?: string | number };
		const role = (message as any).role;
		if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
		// fallback 시도와 이어서 하기는 같은 세션 파일에 새 user 메시지로 시작한다. 앞 시도의 종료 상태는 지금 시도의 상태가 아니다
		if (role === "user" && (completionMarker || terminalStopReason)) {
			completionMarker = undefined;
			terminalStopReason = undefined;
			terminalErrorMessage = undefined;
		}
		messages.push(message);

		const ts = parseTimestamp((message as any).timestamp ?? entry.timestamp);
		if (ts && (latestActivityAt == null || ts > latestActivityAt)) latestActivityAt = ts;

		if (role === "assistant") {
			const stopReason = typeof (message as any).stopReason === "string" ? (message as any).stopReason : undefined;
			if (stopReason && stopReason !== "toolUse") {
				terminalStopReason = stopReason;
				const errorMessage = typeof (message as any).errorMessage === "string" ? (message as any).errorMessage.trim() : "";
				if (errorMessage) terminalErrorMessage = errorMessage;
			}
		}
	}

	const finalOutput = extractFinalOutput(messages);
	return {
		messages,
		latestActivityAt,
		finalOutput,
		terminalStopReason,
		terminalErrorMessage,
		completionMarker,
		isTerminal: !!completionMarker || !!terminalStopReason,
	};
}

/**
 * 저장된 세션만으로 정한 실행 종료 코드. 아직 끝나지 않았거나 다음 fallback 시도가 남아 있으면 undefined 다.
 * live 는 이 프로세스의 runner 가 실행을 맡고 있는지다. 그러면 시도가 오류로 끝난 뒤 runner 가 완료 표식을 남기고 fallback 여부를 정할 때까지 실패로 단정하지 않는다
 */
export function resolvePersistedRunExitCode(
	snapshot: PersistedSessionSnapshot,
	{ live }: { live: boolean },
): number | undefined {
	if (!snapshot.isTerminal) return undefined;
	const marker = snapshot.completionMarker;
	if (marker) return marker.fallbackPending ? undefined : marker.exitCode;
	const failed = snapshot.terminalStopReason === "error" || snapshot.terminalStopReason === "aborted";
	if (failed && live) return undefined;
	return failed ? 1 : 0;
}
