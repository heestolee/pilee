import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { truncateToWidth } from "@mariozechner/pi-tui";

const WIDGET_ID = "queued-messages";

const SLOW_HINTS: Array<{ test: (tool: string, args: string) => boolean; hint: string }> = [
	{ test: (t, a) => t === "bash" && /^find\s+(\/|~|\$HOME)/.test(a), hint: "루트/홈 디렉토리 전체 탐색 중일 수 있음" },
	{ test: (t, a) => t === "bash" && /^sleep\b/.test(a), hint: "의도적 대기 중" },
	{ test: (t, a) => t === "bash" && /npm install|pnpm install|yarn install|pnpm i\b/.test(a), hint: "패키지 설치 중" },
	{ test: (t, a) => t === "bash" && /git clone\b/.test(a), hint: "레포 클론 중" },
	{ test: (t, a) => t === "bash" && /docker build\b/.test(a), hint: "도커 빌드 중" },
	{ test: (t, a) => t === "bash" && /npm run build|pnpm build|yarn build|tsc\b/.test(a), hint: "빌드/컴파일 중" },
	{ test: (t, a) => t === "bash" && /npm test|pnpm test|yarn test|jest|vitest/.test(a), hint: "테스트 실행 중" },
	{ test: (t, a) => t === "bash" && /curl|wget/.test(a), hint: "네트워크 요청 대기 중" },
	{ test: (t, a) => t === "bash" && /migration:run|migrate\b/.test(a), hint: "DB 마이그레이션 실행 중" },
	{ test: (t, a) => t === "bash" && /grep -r|rg\b/.test(a) && /\/(\s|$)|~/.test(a), hint: "넓은 범위 검색 중" },
	{ test: (t) => t === "Agent", hint: "서브에이전트 실행 중 — 완료까지 시간이 걸릴 수 있음" },
	{ test: (t) => t === "web_search" || t === "fetch_content", hint: "웹 검색/콘텐츠 가져오는 중" },
];

function getSlowCommandHint(tool: string, args: string): string | null {
	const normalized = tool.toLowerCase();
	for (const { test, hint } of SLOW_HINTS) {
		if (test(normalized, args)) return hint;
	}
	return null;
}

const TOOL_ACTIVITY: Record<string, string> = {
	bash: "명령 실행 중",
	subagent: "서브에이전트 작업 중",
	interactive_shell: "터미널 세션 실행 중",
	web_search: "웹 검색 중",
	fetch_content: "웹 페이지 가져오는 중",
	mcp: "외부 도구(MCP) 호출 중",
};

interface ActiveTool {
	name: string;
	args: Record<string, unknown>;
	startedAt: number;
	lastOutputAt?: number;
	lastOutputLine?: string;
}

function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function lastNonEmptyLine(text: string): string {
	return text.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
}

function textOf(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");
}

function elapsedText(ms: number): string {
	const minutes = Math.floor(ms / 60000);
	return minutes >= 1 ? `${minutes}분` : `${Math.max(1, Math.floor(ms / 1000))}초`;
}

function toolSubject(args: Record<string, unknown>): string {
	for (const key of ["title", "command", "path", "query", "url", "tool", "action"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return oneLine(value, 100);
	}
	return "";
}

function pollingHint(command: string): string | null {
	const seq = command.match(/\bfor\s+\w+\s+in\s+\$\(seq\s+(?:\d+\s+)?(\d+)\)/);
	if (seq) return `반복 확인 루프(최대 ${seq[1]}회) — 조건이 맞을 때까지 기다리는 중일 수 있음`;
	if (/\b(while|until)\b/.test(command) && /\bsleep\b/.test(command)) return "반복 확인 루프 — 조건이 맞을 때까지 기다리는 중일 수 있음";
	return null;
}

function describeTool(tool: ActiveTool, now: number): { headline: string; details: string[] } {
	const command = typeof tool.args.command === "string" ? tool.args.command : "";
	const subject = toolSubject(tool.args);
	const activity = TOOL_ACTIVITY[tool.name] ?? `${tool.name} 도구 실행 중`;
	const details: string[] = [];
	const hint = pollingHint(command) ?? getSlowCommandHint(tool.name, command);
	if (hint) details.push(`💡 ${hint}`);
	if (tool.lastOutputLine && tool.lastOutputAt) {
		details.push(`📤 마지막 출력(${elapsedText(now - tool.lastOutputAt)} 전): ${oneLine(tool.lastOutputLine, 100)}`);
	} else if (tool.name === "bash") {
		details.push("📤 아직 명령 출력 없음");
	}
	return { headline: `${elapsedText(now - tool.startedAt)}째 ${activity}${subject ? ` — ${subject}` : ""}`, details };
}

// Idle watchdog config
const IDLE_THRESHOLD_MS = 5 * 60 * 1000;     // 5분 무응답 시 알림
const ALERT_REPEAT_MS = 5 * 60 * 1000;        // 알림 후 5분마다 반복
const IDLE_CHECK_INTERVAL_MS = 30 * 1000;     // 30초마다 체크

interface QueuedMessage {
	text: string;
	queuedAt: number;
}

export default function (pi: ExtensionAPI) {
	const queue: QueuedMessage[] = [];
	let currentCtx: ExtensionContext | undefined;
	let syncInterval: ReturnType<typeof setInterval> | undefined;
	let idleInterval: ReturnType<typeof setInterval> | undefined;
	let delayedSync: ReturnType<typeof setTimeout> | undefined;
	let generation = 0;

	// Idle watchdog state
	let lastOutputAt = 0;
	let lastAlertAt = 0;
	let agentRunning = false;
	const activeTools = new Map<string, ActiveTool>();
	let lastFinishedTool = "";
	let lastNarration = "";

	function clearWidget(ctx: ExtensionContext) {
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_ID, undefined);
	}

	function updateWidget(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		if (queue.length === 0) {
			ctx.ui.setWidget(WIDGET_ID, undefined);
			return;
		}

		const items = [...queue];
		ctx.ui.setWidget(WIDGET_ID, (_tui, theme) => ({
			invalidate() {},
			render(width: number) {
				const lines: string[] = [];
				const header = `${theme.fg("accent", "📋")} ${theme.fg("accent", theme.bold(`메시지 큐 ${items.length}개`))} ${theme.fg("dim", "(스티어/팔로업)")}`;
				lines.push(truncateToWidth(header, width));
				for (const [i, m] of items.entries()) {
					const num = theme.fg("dim", `${i + 1}.`);
					const preview = m.text.replace(/\n/g, " ").trim();
					lines.push(truncateToWidth(`  ${num} ${theme.fg("muted", preview)}`, width));
				}
				return lines;
			},
			handleInput() {},
		}));
	}

	// Track user input — if agent is busy, the message is queued
	pi.on("input", async (event, ctx) => {
		currentCtx = ctx;
		if (!ctx.isIdle()) {
			queue.push({ text: event.text, queuedAt: Date.now() });
			updateWidget(ctx);
		}
	});

	// Track agent activity for idle watchdog
	pi.on("agent_start", async (_e, ctx) => {
		currentCtx = ctx;
		agentRunning = true;
		lastOutputAt = Date.now();
		lastAlertAt = 0;
		activeTools.clear();
		lastFinishedTool = "";
		lastNarration = "";
	});

	pi.on("message_update", async (_e, ctx) => {
		currentCtx = ctx;
		lastOutputAt = Date.now();
	});

	pi.on("message_end", async (event, ctx) => {
		currentCtx = ctx;
		if (event.message?.role !== "assistant") return;
		const narration = lastNonEmptyLine(textOf(event.message.content));
		if (narration) lastNarration = narration;
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		currentCtx = ctx;
		const args = event.args && typeof event.args === "object" ? event.args : {};
		activeTools.set(event.toolCallId, { name: event.toolName, args, startedAt: Date.now() });
		lastOutputAt = Date.now();
	});

	pi.on("tool_execution_update", async (event, ctx) => {
		currentCtx = ctx;
		const tool = activeTools.get(event.toolCallId);
		const line = lastNonEmptyLine(textOf(event.partialResult?.content));
		if (!tool || !line) return;
		tool.lastOutputLine = line;
		tool.lastOutputAt = Date.now();
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		currentCtx = ctx;
		const tool = activeTools.get(event.toolCallId);
		if (tool) {
			const subject = toolSubject(tool.args);
			lastFinishedTool = `${tool.name}${subject ? `(${oneLine(subject, 60)})` : ""}`;
			activeTools.delete(event.toolCallId);
		}
		lastOutputAt = Date.now();
	});

	// When agent picks up a steering message (between turns)
	pi.on("turn_start", async (_e, ctx) => {
		currentCtx = ctx;
		lastOutputAt = Date.now();
		syncWithReality(ctx);
	});

	// Sync after a low-level run; final settlement is tracked separately.
	pi.on("agent_end", async (_e, ctx) => {
		currentCtx = ctx;
		// agent_end can still be followed by retry/recovery or queued work.
		clearTimeout(delayedSync);
		const owner = generation;
		delayedSync = setTimeout(() => {
			if (owner === generation && currentCtx === ctx) syncWithReality(ctx);
		}, 100);
	});
	pi.on("agent_settled", async () => {
		agentRunning = false;
		activeTools.clear();
	});

	const isStaleCtxError = (err: unknown) => String((err as Error)?.message ?? err).includes("ctx is stale");

	const stopUsingStaleCtx = () => {
		currentCtx = undefined;
		queue.length = 0;
		agentRunning = false;
	};

	// Periodic sync — best-effort cleanup if our tracking gets out of sync
	function startTimers() {
		syncInterval = setInterval(() => {
			if (!currentCtx) return;
			syncWithReality(currentCtx);
		}, 1500);

		// Idle watchdog
		idleInterval = setInterval(() => {
			try {
				if (!currentCtx?.hasUI || !agentRunning) return;
				const now = Date.now();
				const idleFor = now - lastOutputAt;
				if (idleFor < IDLE_THRESHOLD_MS) return;
				if (lastAlertAt > 0 && now - lastAlertAt < ALERT_REPEAT_MS) return;

				lastAlertAt = now;
				const tools = [...activeTools.values()];
				const lines: string[] = [];
				if (tools.length === 1) {
					const { headline, details } = describeTool(tools[0], now);
					lines.push(`⏳ ${headline}`, ...details);
				} else if (tools.length > 1) {
					lines.push(`⏳ 도구 ${tools.length}개 실행 중`);
					for (const tool of tools) {
						const { headline, details } = describeTool(tool, now);
						lines.push(`• ${headline}`, ...details.map((detail) => `  ${detail}`));
					}
				} else {
					lines.push(`⚠️ ${elapsedText(idleFor)}째 모델 응답 대기 중${lastFinishedTool ? ` — ${lastFinishedTool} 결과를 넘긴 뒤 다음 응답이 없음` : ""}`);
					lines.push("💡 모델이 오래 생각 중이거나 API 응답이 늦어지고 있을 수 있음");
				}
				if (lastNarration) lines.push(`💬 직전 안내: ${oneLine(lastNarration, 120)}`);
				if (queue.length > 0) {
					lines.push("");
					lines.push(`큐잉된 메시지 (${queue.length}개):`);
					for (const [i, m] of queue.entries()) {
						const preview = m.text.replace(/\n/g, " ").slice(0, 80);
						lines.push(`  ${i + 1}. ${preview}${m.text.length > 80 ? "…" : ""}`);
					}
				}
				lines.push("", "필요 시 Esc로 abort 가능");
				currentCtx.ui.notify(lines.join("\n"), "warning");
			} catch (err) {
				if (!isStaleCtxError(err)) throw err;
				stopUsingStaleCtx();
			}
		}, IDLE_CHECK_INTERVAL_MS);
		syncInterval.unref?.();
		idleInterval.unref?.();
	}

	function stopTimers() {
		generation += 1;
		clearInterval(syncInterval);
		clearInterval(idleInterval);
		clearTimeout(delayedSync);
		syncInterval = undefined;
		idleInterval = undefined;
		delayedSync = undefined;
		activeTools.clear();
		lastFinishedTool = "";
		lastNarration = "";
		stopUsingStaleCtx();
	}

	function syncWithReality(ctx: ExtensionContext) {
		try {
			if (!ctx.hasPendingMessages() && queue.length > 0) {
				// Real queue empty but we still have items — clear
				queue.length = 0;
				updateWidget(ctx);
				return;
			}
			// Otherwise just re-render in case nothing changed
			if (queue.length > 0) updateWidget(ctx);
		} catch (err) {
			if (!isStaleCtxError(err)) throw err;
			stopUsingStaleCtx();
		}
	}

	pi.on("session_start", async (_e, ctx) => {
		stopTimers();
		currentCtx = ctx;
		queue.length = 0;
		agentRunning = false;
		lastOutputAt = 0;
		lastAlertAt = 0;
		clearWidget(ctx);
		startTimers();
	});

	pi.on("session_shutdown", async (_e, ctx) => {
		stopTimers();
		try { clearWidget(ctx); } catch (error) { if (!isStaleCtxError(error)) throw error; }
	});
}
