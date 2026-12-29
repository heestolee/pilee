import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import artifactArchive from "./index.ts";

let root = "";
let workspace = "";
let shots = "";
let history = "";

beforeEach(() => {
	root = realpathSync(mkdtempSync("/tmp/artifact-archive-test-"));
	workspace = join(root, "calm-river");
	shots = join(root, "shots");
	history = join(root, "agent-history");
	for (const directory of [workspace, shots]) mkdirSync(directory);
	execFileSync("git", ["init", "-q", "-b", "feature/ABC-12/calm-river"], { cwd: workspace });
	for (const name of ["a.png", "b.png", "flow.mp4"]) writeFileSync(join(shots, name), name);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function createHarness() {
	const handlers = new Map<string, (event: any, ctx: any) => Promise<any>>();
	artifactArchive({ on: (name: string, handler: any) => { handlers.set(name, handler); } } as any, history);
	const notices: string[] = [];
	const ctx = { cwd: workspace, hasUI: true, ui: { notify: (message: string) => notices.push(message) } };
	return {
		notices,
		runBash: async (command: string) => {
			const result = await handlers.get("tool_result")?.({ toolName: "bash", input: { command }, content: [{ type: "text", text: "ok" }] }, ctx);
			return (result?.content ?? []).map((part: { text: string }) => part.text).join("\n");
		},
		answer: (text: string) => handlers.get("message_end")?.({ message: { role: "assistant", content: [{ type: "text", text }] } }, ctx),
	};
}

function archived(): string[] {
	const reports = join(history, "capture-reports");
	if (!existsSync(reports)) return [];
	return readdirSync(reports).flatMap((directory) => readdirSync(join(reports, directory)).filter((name) => name !== "sources.json")).sort();
}

test("keeps every file attached to a PR in a folder named after the workspace and ticket", async () => {
	const { runBash } = createHarness();
	const output = await runBash(`cd ${shots} && gh pr edit 12 --body-file body.md --attach a.png --attach './flow.mp4#흐름'`);

	assert.deepEqual(archived(), ["a.png", "flow.mp4"]);
	const [directory] = readdirSync(join(history, "capture-reports"));
	assert.match(directory, /^\d{4}-\d{2}-\d{2}_calm-river_ABC-12_자동-보관$/);
	assert.equal(readFileSync(join(history, "capture-reports", directory, "flow.mp4"), "utf8"), "flow.mp4");
	assert.match(output, /첨부 파일 2개를 보관했습니다/);
});

test("follows variables, loops, and globs in the attach arguments", async () => {
	const { runBash } = createHarness();
	await runBash(`B=${root}; D="$B/shots"; ARGS=""; for n in a b; do ARGS="$ARGS --attach $D/$n.png"; done; gh pr comment 12 $ARGS; gh issue edit 3 --attach $D/*.mp4`);

	assert.deepEqual(archived(), ["a.png", "b.png", "flow.mp4"]);
});

test("reports attachments it could not find instead of dropping them silently", async () => {
	const { runBash } = createHarness();
	const output = await runBash(`gh pr edit 12 --attach "$(cat latest)" --attach ${shots}/a.png`);

	assert.deepEqual(archived(), ["a.png"]);
	assert.match(output, /보관하지 못한 첨부가 있습니다: \$\(cat latest\)/);
});

test("keeps temp files named in an answer but not files that stay in the workspace", async () => {
	const { answer, notices } = createHarness();
	writeFileSync(join(workspace, "logo.png"), "logo");
	await answer(`비교 이미지는 \`${shots}/a.png\`이고 영상은 ${shots}/flow.mp4에 있습니다. 로고는 calm-river/logo.png, 없는 파일은 /tmp/none.png입니다.`);

	assert.deepEqual(archived(), ["a.png", "flow.mp4"]);
	assert.equal(notices.length, 1);
});

test("keeps both versions of a re-recorded file and skips content it already has", async () => {
	const { runBash, answer } = createHarness();
	await runBash(`gh pr edit 12 --attach ${shots}/a.png`);
	await answer(`\`${shots}/a.png\``);
	assert.deepEqual(archived(), ["a.png"]);

	writeFileSync(join(shots, "a.png"), "다시 찍음");
	await runBash(`gh pr edit 12 --attach ${shots}/a.png`);
	assert.deepEqual(archived(), ["a-2.png", "a.png"]);
});

test("does not copy a file that is already in the archive", async () => {
	const { runBash } = createHarness();
	const report = join(history, "capture-reports", "2026-01-01_report");
	mkdirSync(report, { recursive: true });
	writeFileSync(join(report, "kept.png"), "kept");
	const output = await runBash(`gh pr edit 12 --attach ${report}/kept.png`);

	assert.deepEqual(archived(), ["kept.png"]);
	assert.equal(output, "");
});
