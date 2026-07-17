import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, watchFile, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatLastInteractionLine, nextRelativeTimeRefreshDelayMs, resolveLastInteractionAt } from "./last-interaction.ts";
import { createScreensaverDismissController, renderScreensaver, type ScreensaverRenderData, type ScreensaverTheme } from "./render.ts";
import { POKEMON_KO_TO_ID, renderSprite } from "./sprite.ts";
import { loadScreensaverTaskLines } from "./task-source.ts";

// ─── Config ────────────────────────────────────────────────────────────────

interface ScreensaverConfig {
	idleMinutes: number;
	showWorktreeMeta: boolean;
	showSprite: boolean;
	spriteSize: number;
	enabled: boolean;
}

const DEFAULT_CONFIG: ScreensaverConfig = {
	idleMinutes: 5,
	showWorktreeMeta: true,
	showSprite: true,
	spriteSize: 32,
	enabled: true,
};

const CONFIG_PATH = join(homedir(), ".pi", "agent", "idle-screensaver.json");

function loadConfig(): ScreensaverConfig {
	if (!existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG };
	try {
		const data = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
		return { ...DEFAULT_CONFIG, ...data };
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

// ─── Worktree meta ─────────────────────────────────────────────────────────

interface WorktreeMeta {
	name?: string;
	branch?: string;
	ticket?: string;
	note?: string;
}

function readWorktreeMeta(cwd: string): WorktreeMeta | null {
	const p = join(cwd, ".pi", "worktree-meta.json");
	if (!existsSync(p)) return null;
	try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}

// ─── State ─────────────────────────────────────────────────────────────────

const config = loadConfig();
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let agentRunning = false;
let overlayActive = false;
let askUserQuestionActive = false;
let latestCtx: ExtensionContext | null = null;
let piRef: ExtensionAPI | null = null;
let lastInteractionAtMs = 0;

type ScreensaverTui = { terminal?: { rows?: number }; requestRender?: () => void };

function isStaleExtensionContextError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error ?? "");
	return message.includes("This extension ctx is stale")
		|| message.includes("stale after session replacement")
		|| message.includes("Do not use a captured pi or command ctx");
}

function forgetStaleContext(error: unknown): boolean {
	if (!isStaleExtensionContextError(error)) return false;
	latestCtx = null;
	clearIdleTimer();
	return true;
}

function reportScreensaverError(error: unknown): void {
	if (forgetStaleContext(error)) return;
	console.error("[idle-screensaver] failed to show screensaver", error);
}

async function runScheduledScreensaver(): Promise<void> {
	try {
		await showScreensaver();
	} catch (error) {
		reportScreensaverError(error);
	}
}

// ─── Timer helpers ─────────────────────────────────────────────────────────

function applyConfig(next: ScreensaverConfig): void {
	Object.assign(config, next);
}

function reloadConfig(): void {
	applyConfig(loadConfig());
}

function saveConfig(next: ScreensaverConfig): void {
	mkdirSync(dirname(CONFIG_PATH), { recursive: true });
	writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	applyConfig(next);
}

function saveEnabledConfig(enabled: boolean): void {
	saveConfig({ ...loadConfig(), enabled });
}

function saveSpriteConfig(showSprite: boolean): void {
	saveConfig({ ...loadConfig(), showSprite });
}

function syncConfigFromDisk(): void {
	reloadConfig();
	if (!config.enabled) {
		clearIdleTimer();
		return;
	}
	scheduleIdleTimer();
}

function clearIdleTimer(): void {
	if (idleTimer) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
}

function scheduleIdleTimer(): void {
	clearIdleTimer();
	reloadConfig();
	if (!config.enabled) return;
	if (agentRunning || overlayActive || askUserQuestionActive) return;
	idleTimer = setTimeout(() => void runScheduledScreensaver(), config.idleMinutes * 60 * 1000);
}

watchFile(CONFIG_PATH, { interval: 1000, persistent: false }, syncConfigFromDisk);

function noteInteraction(ts = Date.now()): void {
	lastInteractionAtMs = ts;
}

function inferLastInteractionAt(ctx: ExtensionContext): number | null {
	let entries: unknown[] | undefined;
	try { entries = ctx.sessionManager.getEntries(); } catch {}
	let sessionFile: string | null | undefined;
	try { sessionFile = ctx.sessionManager.getSessionFile?.(); } catch {}
	return resolveLastInteractionAt({ entries, sessionFile, fallbackMs: lastInteractionAtMs });
}

// ─── Show screensaver ──────────────────────────────────────────────────────

async function showScreensaver({ force = false }: { force?: boolean } = {}): Promise<void> {
	reloadConfig();
	if (!force && !config.enabled) return;
	const ctx = latestCtx;
	try {
		if (!ctx?.hasUI) return;
	} catch (error) {
		if (!forgetStaleContext(error)) throw error;
		return;
	}

	let staleContext = false;
	let overlayStarted = false;
	let unsubscribeTerminalInput: (() => void) | undefined;
	let refreshTimer: ReturnType<typeof setTimeout> | null = null;
	const clearRefreshTimer = () => {
		if (!refreshTimer) return;
		clearTimeout(refreshTimer);
		refreshTimer = null;
	};

	try {
		overlayActive = true;
		overlayStarted = true;
		clearIdleTimer();

		const sessionName = piRef?.getSessionName() ?? "";
		const folder = ctx.sessionManager.getCwd();
		const folderName = folder.split("/").pop() ?? "";

		let branch = "";
		try {
			branch = execSync("git branch --show-current", { cwd: folder, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
		} catch {}

		const meta = config.showWorktreeMeta ? readWorktreeMeta(folder) : null;

		// Build display lines
		const title = sessionName || folderName || "Pi";
		const subtitleParts: string[] = [];
		if (meta?.name && meta.name !== folderName) subtitleParts.push(meta.name);
		if (branch) subtitleParts.push(branch);
		const subtitle = subtitleParts.join(" · ");

		const metaLines: string[] = [];
		if (meta?.ticket) metaLines.push(meta.ticket);
		if (meta?.note) metaLines.push(meta.note);
		const lastInteractionAt = inferLastInteractionAt(ctx);

		let assistantText: string | null = null;
		try {
			const entries = ctx.sessionManager.getEntries();
			for (let i = entries.length - 1; i >= 0; i--) {
				const e = entries[i] as any;
				if (e?.type === "message" && e.message?.role === "assistant") {
					const text = Array.isArray(e.message.content)
						? e.message.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim()
						: "";
					if (text) {
						assistantText = text.trim().slice(0, 1200);
						break;
					}
				}
			}
		} catch {}

		const taskLines = loadScreensaverTaskLines(ctx, 5);
		if (taskLines.length > 0) {
			metaLines.push("");
			metaLines.push(...taskLines);
		}

		// Try to load sprite — match by folderName (workspace name) or meta.name
		let spriteLines: string[] | null = null;
		let spritePokemonName: string | null = null;
		if (config.showSprite) {
			// First try exact match
			const candidates = [folderName, meta?.name].filter(Boolean) as string[];
			for (const candidate of candidates) {
				if (POKEMON_KO_TO_ID[candidate]) {
					spriteLines = await renderSprite(candidate, config.spriteSize, config.spriteSize);
					if (spriteLines) {
						spritePokemonName = candidate;
						break;
					}
				}
			}

			// Fallback: random pokemon
			if (!spriteLines) {
				const allNames = Object.keys(POKEMON_KO_TO_ID);
				const randomName = allNames[Math.floor(Math.random() * allNames.length)];
				spriteLines = await renderSprite(randomName, config.spriteSize, config.spriteSize);
				if (spriteLines) spritePokemonName = randomName;
			}
		}

		const buildRenderData = (): ScreensaverRenderData => {
			const dynamicMetaLines = [...metaLines];
			const lastInteractionLine = formatLastInteractionLine(lastInteractionAt, Date.now());
			if (lastInteractionLine) dynamicMetaLines.push(lastInteractionLine);
			return { title, subtitle, metaLines: dynamicMetaLines, assistantText, spriteLines, spritePokemonName };
		};
		await ctx.ui.custom(
			(tui: ScreensaverTui, theme: ScreensaverTheme, _kb: unknown, done: (v: undefined) => void) => {
				const scheduleRelativeTimeRefresh = () => {
					clearRefreshTimer();
					if (!lastInteractionAt || !tui.requestRender) return;
					refreshTimer = setTimeout(() => {
						refreshTimer = null;
						tui.requestRender?.();
						scheduleRelativeTimeRefresh();
					}, nextRelativeTimeRefreshDelayMs(lastInteractionAt));
					refreshTimer.unref?.();
				};
				const stopOverlayRefresh = () => {
					clearRefreshTimer();
					unsubscribeTerminalInput?.();
					unsubscribeTerminalInput = undefined;
				};
				const dismissController = createScreensaverDismissController(
					() => done(undefined),
					stopOverlayRefresh,
				);
				unsubscribeTerminalInput = ctx.ui.onTerminalInput((data: string) => {
					if (!dismissController.dismiss(data)) return undefined;
					return { consume: true };
				});
				scheduleRelativeTimeRefresh();
				return {
					render: (w: number) => renderScreensaver(w, tui.terminal?.rows ?? 40, buildRenderData(), theme),
					handleInput: (data: string) => { dismissController.dismiss(data); },
					invalidate: () => {},
				};
			},
			{
				overlay: true,
				overlayOptions: { width: "100%", maxHeight: "100%", anchor: "center", nonCapturing: false },
				onHandle: (handle) => handle.focus?.(),
			},
		);
	} catch (error) {
		staleContext = forgetStaleContext(error);
		if (!staleContext) throw error;
	} finally {
		clearRefreshTimer();
		unsubscribeTerminalInput?.();
		if (overlayStarted) overlayActive = false;
		if (overlayStarted && !staleContext) scheduleIdleTimer();
	}
}

export function __resetIdleScreensaverStateForTesting(): void {
	clearIdleTimer();
	agentRunning = false;
	overlayActive = false;
	askUserQuestionActive = false;
	latestCtx = null;
	piRef = null;
	lastInteractionAtMs = 0;
	applyConfig({ ...DEFAULT_CONFIG });
}

export function __setIdleScreensaverRefsForTesting(ctx: ExtensionContext | null, pi: ExtensionAPI | null = null): void {
	latestCtx = ctx;
	piRef = pi;
}

export function __setIdleScreensaverConfigForTesting(next: Partial<ScreensaverConfig>): void {
	applyConfig({ ...config, ...next });
}

export async function __runScheduledScreensaverForTesting(): Promise<void> {
	await runScheduledScreensaver();
}

export function __hasLatestScreensaverContextForTesting(): boolean {
	return latestCtx !== null;
}

export function __isStaleExtensionContextErrorForTesting(error: unknown): boolean {
	return isStaleExtensionContextError(error);
}

// ─── Entry ─────────────────────────────────────────────────────────────────



export default function (pi: ExtensionAPI): void {
	piRef = pi;

	pi.on("input", (event, ctx) => {
		latestCtx = ctx;
		if (event.source !== "extension") {
			noteInteraction();
			scheduleIdleTimer();
		}
	});

	pi.on("agent_start", (_e, ctx) => {
		latestCtx = ctx;
		agentRunning = true;
		clearIdleTimer();
	});

	pi.on("agent_end", (_e, ctx) => {
		latestCtx = ctx;
		agentRunning = false;
		noteInteraction();
		scheduleIdleTimer();
	});

	pi.on("tool_execution_start", (event, ctx) => {
		latestCtx = ctx;
		if (event.toolName === "AskUserQuestion") {
			askUserQuestionActive = true;
			clearIdleTimer();
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		latestCtx = ctx;
		if (event.toolName === "AskUserQuestion") {
			askUserQuestionActive = false;
			scheduleIdleTimer();
		}
	});

	pi.on("session_start", (_e, ctx) => {
		latestCtx = ctx;
		lastInteractionAtMs = inferLastInteractionAt(ctx) ?? 0;
		clearIdleTimer();
		overlayActive = false;
		scheduleIdleTimer();
	});

	pi.on("session_shutdown", () => clearIdleTimer());

	// /screensaver command
	pi.registerCommand("screensaver", {
		description: "전역 idle screensaver 제어 (/screensaver show|on|off|image on|image off|config)",
		async handler(args, ctx) {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = parts[0] ?? "";
			const value = parts[1] ?? "";
			const usage = "사용법: /screensaver show|on|off|config|image on|image off";
			if (sub === "show") {
				await showScreensaver({ force: true });
				return;
			}
			if (sub === "off" || sub === "disable") {
				saveEnabledConfig(false);
				clearIdleTimer();
				ctx.ui.notify("Screensaver 기능을 전역으로 껐습니다", "info");
				return;
			}
			if (sub === "on" || sub === "enable") {
				saveEnabledConfig(true);
				scheduleIdleTimer();
				ctx.ui.notify("Screensaver 기능을 전역으로 켰습니다", "info");
				return;
			}
			if (sub === "image" || sub === "sprite" || sub === "character") {
				if (value === "on" || value === "enable") {
					saveSpriteConfig(true);
					ctx.ui.notify("Screensaver 캐릭터 이미지를 켰습니다", "info");
					return;
				}
				if (value === "off" || value === "disable") {
					saveSpriteConfig(false);
					ctx.ui.notify("Screensaver 캐릭터 이미지를 껐습니다", "info");
					return;
				}
				ctx.ui.notify("사용법: /screensaver image on|off", "info");
				return;
			}
			if (sub === "config") {
				reloadConfig();
				const visibleInfo = ["세션/폴더명", "branch", "마지막 인터랙션", "마지막 assistant 요약", "TODO"];
				const hiddenInfo: string[] = [];
				if (config.showWorktreeMeta) visibleInfo.splice(1, 0, "worktree 이름", "ticket/note");
				else hiddenInfo.push("worktree 이름/ticket/note");
				if (config.showSprite) visibleInfo.push("캐릭터 이미지");
				else hiddenInfo.push("캐릭터 이미지");
				const lines = [
					`Idle: ${config.idleMinutes}min`,
					`기능: ${config.enabled ? "on" : "off"}`,
					`캐릭터 이미지: ${config.showSprite ? "on" : "off"}`,
					`worktree meta: ${config.showWorktreeMeta ? "on" : "off"}`,
					`표시 정보: ${visibleInfo.join(", ")}`,
				];
				if (hiddenInfo.length > 0) lines.push(`미표시: ${hiddenInfo.join(", ")}`);
				lines.push(`전역 config: ${CONFIG_PATH}`);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			ctx.ui.notify(usage, "info");
		},
	});
}
