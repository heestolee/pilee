import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext, ThemeColor } from "@mariozechner/pi-coding-agent";
import { DynamicBorder } from "@mariozechner/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@mariozechner/pi-tui";
import { Type } from "typebox";

// ─── Storage ───────────────────────────────────────────────────────────────

const MEMORY_ROOT = join(homedir(), ".pi", "memory");

type Scope = "user" | "project";
// rule은 매 호출 시스템 프롬프트에 들어가고, record는 저장만 하고 recall로 찾는다. kind가 없는 예전 항목은 rule로 본다.
type MemoryKind = "rule" | "record";

interface Memory {
	id: string;
	scope: Scope;
	kind?: MemoryKind;
	topic: string;
	content: string;
	createdAt: number;
	updatedAt: number;
}

interface MemoryIndex {
	memories: Memory[];
}

function userDir(): string { return join(MEMORY_ROOT, "user"); }
function projectDir(projectId: string): string { return join(MEMORY_ROOT, "projects", projectId); }

function ensureDir(dir: string) {
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function indexPath(dir: string): string { return join(dir, "MEMORY.json"); }

function loadIndex(dir: string): MemoryIndex {
	const p = indexPath(dir);
	if (!existsSync(p)) return { memories: [] };
	try { return JSON.parse(readFileSync(p, "utf8")); } catch { return { memories: [] }; }
}

function saveIndex(dir: string, index: MemoryIndex) {
	ensureDir(dir);
	writeFileSync(indexPath(dir), JSON.stringify(index, null, 2));
}

function generateId(): string {
	return `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

// ─── Project ID resolution ─────────────────────────────────────────────────

async function resolveProjectId(pi: ExtensionAPI, cwd: string): Promise<string> {
	// Try git remote origin
	const remoteR = await pi.exec("git", ["remote", "get-url", "origin"], { cwd });
	if (remoteR.code === 0 && remoteR.stdout?.trim()) {
		const url = remoteR.stdout.trim();
		return url
			.replace(/^(https?:\/\/|git@|ssh:\/\/)/, "")
			.replace(/\.git$/, "")
			.replace(/:/g, "/")
			.replace(/[^a-zA-Z0-9\-\/]/g, "-")
			.replace(/\/+/g, "--");
	}

	// Try root commit hash
	const commitR = await pi.exec("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd });
	if (commitR.code === 0 && commitR.stdout?.trim()) {
		return `commit-${commitR.stdout.trim().slice(0, 8)}`;
	}

	// Fallback: cwd hash
	const hash = cwd.split("").reduce((a, c) => ((a << 5) - a + c.charCodeAt(0)) | 0, 0);
	return `local-${Math.abs(hash).toString(16).slice(0, 8)}`;
}

// ─── CRUD operations ───────────────────────────────────────────────────────

function getAllMemories(projectId: string): Memory[] {
	const userMems = loadIndex(userDir()).memories;
	const projectMems = loadIndex(projectDir(projectId)).memories;
	return [...userMems, ...projectMems];
}

function isRecord(m: Memory): boolean {
	return m.kind === "record";
}

function addMemory(scope: Scope, projectId: string, topic: string, content: string, kind: MemoryKind): Memory {
	const dir = scope === "user" ? userDir() : projectDir(projectId);
	const index = loadIndex(dir);
	const mem: Memory = {
		id: generateId(),
		scope,
		kind,
		topic: topic || "general",
		content,
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};
	index.memories.push(mem);
	saveIndex(dir, index);
	return mem;
}

function deleteMemory(id: string, projectId: string): boolean {
	for (const dir of [userDir(), projectDir(projectId)]) {
		const index = loadIndex(dir);
		const before = index.memories.length;
		index.memories = index.memories.filter((m) => m.id !== id);
		if (index.memories.length < before) {
			saveIndex(dir, index);
			return true;
		}
	}
	return false;
}

function toggleMemoryKind(id: string, projectId: string): void {
	for (const dir of [userDir(), projectDir(projectId)]) {
		const index = loadIndex(dir);
		const mem = index.memories.find((m) => m.id === id);
		if (!mem) continue;
		mem.kind = isRecord(mem) ? "rule" : "record";
		mem.updatedAt = Date.now();
		saveIndex(dir, index);
		return;
	}
}

// 단어를 모두 포함한 항목을 먼저 돌려주고, 없으면 많이 맞는 순서로 일부만 돌려준다.
function searchMemories(query: string, projectId: string): Memory[] {
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return [];
	const scored = getAllMemories(projectId).map((m) => {
		const haystack = `${m.topic} ${m.content} ${m.id}`.toLowerCase();
		return { m, hits: terms.filter((term) => haystack.includes(term)).length };
	});
	const all = scored.filter((s) => s.hits === terms.length).map((s) => s.m);
	if (all.length) return all;
	return scored.filter((s) => s.hits > 0).sort((a, b) => b.hits - a.hits).slice(0, 20).map((s) => s.m);
}

// ─── System prompt injection ───────────────────────────────────────────────

function buildMemorySnippet(memories: Memory[]): string {
	if (memories.length === 0) return "";
	const lines = ["<memories>", "The following memories are stored from previous sessions (recall shows their ids for forget):"];
	const byTopic = new Map<string, Memory[]>();
	const recordTopics = new Map<string, number>();
	for (const m of memories) {
		if (isRecord(m)) {
			recordTopics.set(m.topic, (recordTopics.get(m.topic) ?? 0) + 1);
			continue;
		}
		const key = `[${m.scope}] ${m.topic}`;
		if (!byTopic.has(key)) byTopic.set(key, []);
		byTopic.get(key)!.push(m);
	}
	for (const [topic, mems] of byTopic) {
		lines.push(`\n### ${topic}`);
		for (const m of mems) {
			lines.push(`- ${m.content}`);
		}
	}
	if (recordTopics.size) {
		const counts = [...recordTopics].sort((a, b) => b[1] - a[1]).map(([topic, count]) => `${topic} ${count}`).join(", ");
		lines.push(`\nWork records are stored but not loaded (deploys, commits, versions, backup/receipt paths, investigation results): ${counts}. Search them with the recall tool before relying on past work details.`);
	}
	lines.push("</memories>");
	return lines.join("\n");
}

// ─── Tools ─────────────────────────────────────────────────────────────────

function text(msg: string) {
	return { content: [{ type: "text" as const, text: msg }], details: {} };
}

function label(m: Memory): string {
	return `[${m.scope}/${m.topic}${isRecord(m) ? " · record" : ""}]`;
}

// ─── Overlay ───────────────────────────────────────────────────────────────

async function showMemoryOverlay(ctx: ExtensionCommandContext, projectId: string) {
	const allMems = () => getAllMemories(projectId);
	let selectedIdx = 0;
	let showHelp = false;
	let viewingId: string | null = null;
	let searchQuery = "";
	let searchMode = false;
	let scopeFilter: "all" | "user" | "project" = "all";

	const getFiltered = () => {
		let mems = allMems();
		if (scopeFilter !== "all") mems = mems.filter((m) => m.scope === scopeFilter);
		if (searchQuery) {
			const q = searchQuery.toLowerCase();
			mems = mems.filter((m) => m.content.toLowerCase().includes(q) || m.topic.toLowerCase().includes(q));
		}
		return mems;
	};

	await ctx.ui.custom<void>(
		(tui, theme, _kb, done) => {
			const renderHelp = (w: number): string[] => {
				const lines: string[] = [];
				lines.push(...new DynamicBorder((s: string) => theme.fg("accent", s)).render(w));
				lines.push(`  ${theme.bold("KEYBINDINGS")}`);
				lines.push("");
				lines.push(`  ${theme.fg("warning", "↑/↓, k/j")}  ${theme.fg("border", "항목 이동")}`);
				lines.push(`  ${theme.fg("warning", "Enter")}     ${theme.fg("border", "상세 보기")}`);
				lines.push(`  ${theme.fg("warning", "d")}         ${theme.fg("border", "삭제")}`);
				lines.push(`  ${theme.fg("warning", "t")}         ${theme.fg("border", "규칙(매 호출 포함) ↔ 기록(recall 검색) 전환")}`);
				lines.push(`  ${theme.fg("warning", "s")}         ${theme.fg("border", "scope 변경 (All→Global→Project)")}`);
				lines.push(`  ${theme.fg("warning", "/")}         ${theme.fg("border", "검색")}`);
				lines.push(`  ${theme.fg("warning", ",")}         ${theme.fg("border", "이 도움말")}`);
				lines.push(`  ${theme.fg("warning", "q/Esc")}     ${theme.fg("border", "닫기")}`);
				lines.push("");
				lines.push(`  ${theme.fg("border", "아무 키나 누르면 닫힘")}`);
				lines.push(...new DynamicBorder((s: string) => theme.fg("accent", s)).render(w));
				return lines;
			};

			return {
				render: (w: number) => {
					if (showHelp) return renderHelp(w);
					const mems = getFiltered();
					const lines: string[] = [];
					lines.push(theme.fg("accent", "─".repeat(w)));

					const scopeLabel = scopeFilter === "all" ? "All" : scopeFilter === "user" ? "Global" : "Project";
					lines.push(`  ${theme.bold("Memories")} (${mems.length})  Scope: ${theme.fg("accent", scopeLabel)} [s]  ${searchMode ? theme.fg("warning", `Search: ${searchQuery}│`) : theme.fg("border", "/ to search")}`);
					lines.push(theme.fg("accent", "─".repeat(w)));

					if (viewingId) {
						const mem = mems.find((m) => m.id === viewingId);
						if (mem) {
							lines.push(`  ${theme.fg("accent", `#${mem.id}`)} ${theme.fg("borderAccent", `[${mem.scope}]`)} ${mem.topic} ${theme.fg("border", isRecord(mem) ? "기록" : "규칙")}`);
							lines.push(`  ${theme.fg("borderAccent", `Created: ${new Date(mem.createdAt).toLocaleDateString()}`)}`);
							lines.push("");
							for (const line of mem.content.split("\n")) {
								lines.push(`  ${line}`);
							}
							lines.push("");
							lines.push(`  ${theme.fg("border", "Esc 돌아가기 · d 삭제 · t 규칙/기록 전환")}`);
						}
					} else if (mems.length === 0) {
						lines.push(searchQuery ? `  ${theme.fg("border", `"${searchQuery}" 검색 결과 없음`)}` : `  ${theme.fg("border", "메모리 없음. /remember로 추가하세요.")}`);
					} else {
						const visibleHeight = Math.max(5, ((tui as any).terminal?.rows ?? 24) - 8);
						let scrollOffset = 0;
						if (selectedIdx >= scrollOffset + visibleHeight) scrollOffset = selectedIdx - visibleHeight + 1;
						if (selectedIdx < scrollOffset) scrollOffset = selectedIdx;

						for (let i = scrollOffset; i < Math.min(mems.length, scrollOffset + visibleHeight); i++) {
							const m = mems[i];
							const sel = i === selectedIdx;
							const cursor = sel ? theme.fg("accent", "▶") : " ";
							const scope = `${m.scope === "user" ? theme.fg("borderAccent", "G") : theme.fg("accent", "P")}${isRecord(m) ? theme.fg("border", "r") : " "}`;
							const topic = m.topic.padEnd(15);
							const preview = m.content.split("\n")[0].slice(0, 60);
							const content = sel ? theme.fg("accent", preview) : preview;
							lines.push(truncateToWidth(`${cursor} ${scope} ${topic} ${content}`, w, ""));
						}
					}

					lines.push(theme.fg("accent", "─".repeat(w)));
					lines.push(`  ${theme.fg("border", "↑↓ 이동 · Enter 상세 · d 삭제 · t 규칙/기록 · s scope · / 검색 · q 닫기")}`);
					return lines;
				},
				handleInput: (data: string) => {
					if (showHelp) {
						showHelp = false;
						(tui as any).requestRender?.();
						return;
					}

					if (matchesKey(data, ",")) {
						showHelp = true;
						(tui as any).requestRender?.();
						return;
					}

					const mems = getFiltered();

					if (searchMode) {
						if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
							searchMode = false;
						} else if (matchesKey(data, Key.backspace)) {
							searchQuery = searchQuery.slice(0, -1);
							selectedIdx = 0;
						} else if (data.length === 1 && data >= " ") {
							searchQuery += data;
							selectedIdx = 0;
						}
						(tui as any).requestRender?.();
						return;
					}

					if (viewingId) {
						if (matchesKey(data, Key.escape)) {
							viewingId = null;
						} else if (data === "t") {
							toggleMemoryKind(viewingId, projectId);
						} else if (data === "d") {
							deleteMemory(viewingId, projectId);
							viewingId = null;
							if (selectedIdx >= getFiltered().length) selectedIdx = Math.max(0, getFiltered().length - 1);
						}
						(tui as any).requestRender?.();
						return;
					}

					if (data === "q" || matchesKey(data, Key.escape)) { done(undefined); return; }
					if (matchesKey(data, Key.up) || data === "k") selectedIdx = Math.max(0, selectedIdx - 1);
					else if (matchesKey(data, Key.down) || data === "j") selectedIdx = Math.min(mems.length - 1, selectedIdx + 1);
					else if (matchesKey(data, Key.enter)) {
						const m = mems[selectedIdx];
						if (m) viewingId = m.id;
					} else if (data === "d") {
						const m = mems[selectedIdx];
						if (m) {
							deleteMemory(m.id, projectId);
							if (selectedIdx >= getFiltered().length) selectedIdx = Math.max(0, getFiltered().length - 1);
						}
					} else if (data === "t") {
						const m = mems[selectedIdx];
						if (m) toggleMemoryKind(m.id, projectId);
					} else if (data === "s") {
						scopeFilter = scopeFilter === "all" ? "user" : scopeFilter === "user" ? "project" : "all";
						selectedIdx = 0;
					} else if (data === "/") {
						searchMode = true;
						searchQuery = "";
					}
					(tui as any).requestRender?.();
				},
				invalidate: () => {},
			};
		},
		{ overlay: true, overlayOptions: { width: "90%", maxHeight: "80%", anchor: "center" } },
	);
}

// ─── Extension ─────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	let projectId = "unknown";
	// 세션 안에서는 처음 읽은 목록을 유지한다. 다른 패널의 remember가 이 세션의 시스템 프롬프트 캐시를 깨지 않게 하고, 압축 때만 새로 읽는다.
	let snapshot: { projectId: string; snippet: string } | undefined;

	pi.on("session_start", async (_e, ctx) => {
		projectId = await resolveProjectId(pi, ctx.cwd);
		snapshot = undefined;
	});

	pi.on("session_compact", () => {
		snapshot = undefined;
	});

	pi.on("before_agent_start", async (event) => {
		if (snapshot?.projectId !== projectId) {
			const all = getAllMemories(projectId);
			snapshot = { projectId, snippet: all.length ? buildMemorySnippet(all) : "" };
		}
		if (!snapshot.snippet) return;
		return { systemPrompt: `${event.systemPrompt}\n\n${snapshot.snippet}` };
	});

	// Tool: remember
	pi.registerTool({
		name: "remember",
		label: "Remember",
		description: "Save to long-term memory. Survives across sessions. Rules are loaded into every system prompt, so keep them short; records are only found through recall.",
		parameters: Type.Object({
			content: Type.String({ description: "What to remember" }),
			kind: Type.Union([Type.Literal("rule"), Type.Literal("record")], { description: "rule = preference, rule, lesson or runbook that should guide future work. record = what happened: deploys, commits, versions, backup/receipt paths, investigation results, status snapshots." }),
			scope: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("project")], { description: "user = global, project = this repo only. Default: project" })),
			topic: Type.Optional(Type.String({ description: "Category (e.g. 'coding-rules', 'project-setup', 'debugging'). Default: 'general'" })),
		}),
		async execute(_id, params) {
			const scope = params.scope ?? "project";
			const mem = addMemory(scope, projectId, params.topic ?? "general", params.content, params.kind);
			return text(`Remembered ${params.kind} [${scope}/${mem.topic}]: ${mem.content.slice(0, 80)}… (id: ${mem.id})`);
		},
	});

	// Tool: recall
	pi.registerTool({
		name: "recall",
		label: "Recall",
		description: "Search long-term memories (rules and work records) by keywords, or retrieve by ID.",
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "Space-separated keywords; memories containing all of them come first" })),
			id: Type.Optional(Type.String({ description: "Memory ID to retrieve" })),
		}),
		async execute(_id, params) {
			if (params.id) {
				const all = getAllMemories(projectId);
				const mem = all.find((m) => m.id === params.id);
				return mem ? text(`${label(mem)} ${mem.content}`) : text(`Memory not found: ${params.id}`);
			}
			if (params.query) {
				const results = searchMemories(params.query, projectId);
				if (results.length === 0) return text(`No memories matching "${params.query}".`);
				return text(results.map((m) => `${label(m)} ${m.content} (id: ${m.id})`).join("\n"));
			}
			// List all
			const all = getAllMemories(projectId);
			if (all.length === 0) return text("No memories stored.");
			return text(all.map((m) => `${label(m)} ${m.content.slice(0, 80)} (id: ${m.id})`).join("\n"));
		},
	});

	// Tool: forget
	pi.registerTool({
		name: "forget",
		label: "Forget",
		description: "Permanently delete a memory by ID.",
		parameters: Type.Object({
			id: Type.String({ description: "Memory ID to delete" }),
		}),
		async execute(_id, params) {
			const ok = deleteMemory(params.id, projectId);
			return text(ok ? `Deleted memory ${params.id}` : `Memory not found: ${params.id}`);
		},
	});

	// Command: /memory — overlay browser
	pi.registerCommand("memory", {
		description: "Browse, search, and manage memories",
		handler: async (_args, ctx) => showMemoryOverlay(ctx, projectId),
	});

	// Command: /remember — quick save
	pi.registerCommand("remember", {
		description: "Quick save a memory. Usage: /remember <content>",
		handler: async (args, ctx) => {
			const content = args.trim();
			if (!content) {
				ctx.ui.notify("Usage: /remember <content>", "error");
				return;
			}
			const mem = addMemory("project", projectId, "general", content, "rule");
			ctx.ui.notify(`Remembered: ${content.slice(0, 60)}… (id: ${mem.id})`, "info");
		},
	});
}
