import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { AGENT_HISTORY_DIR, archiveFiles, findAttachedFiles, findMentionedTempFiles, resolveArchiveDirectory } from "./archive.ts";

/**
 * PR·Issue에 첨부한 파일과 답변에 경로를 적은 임시 파일을 보관 폴더에 복사한다.
 * 임시 폴더는 재부팅하면 비워져, 사용자에게 보여 준 캡처와 영상의 원본이 사라진다.
 */
export default function artifactArchive(pi: ExtensionAPI, historyDirectory = AGENT_HISTORY_DIR) {
	// 병렬 도구 호출이 같은 목록 파일을 동시에 고치지 않게 차례로 저장한다.
	let queue: Promise<unknown> = Promise.resolve();
	const archive = (paths: string[], reason: string, ctx: ExtensionContext) => {
		const task = queue.then(async () => {
			const now = new Date();
			const directory = await resolveArchiveDirectory(ctx.cwd, now, historyDirectory);
			return { directory, added: await archiveFiles(paths, { directory, reason, now, historyDirectory }) };
		});
		queue = task.catch(() => {});
		return task;
	};

	pi.on("tool_result", async (event, ctx) => {
		const command = event.input?.command;
		if (event.toolName.toLowerCase() !== "bash" || typeof command !== "string") return;
		const lines: string[] = [];
		try {
			const { files, unresolved } = findAttachedFiles(command, ctx.cwd);
			if (unresolved.length > 0) {
				lines.push(`경로를 알 수 없어 보관하지 못한 첨부가 있습니다: ${unresolved.join(", ")}. ${historyDirectory}/capture-reports 아래에 직접 복사하세요.`);
			}
			const { directory, added } = await archive(files, command.match(/\bgh\s+(?:pr|issue)\s+(?:create|edit|comment)(?:\s+\d+)?/)?.[0] ?? "gh", ctx);
			if (added.length > 0) lines.push(`첨부 파일 ${added.length}개를 보관했습니다: ${directory}`);
		} catch (error) {
			lines.push(`첨부 파일을 보관하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (lines.length === 0) return;
		return { content: [...event.content, { type: "text" as const, text: lines.map((line) => `[artifact-archive] ${line}`).join("\n") }] };
	});

	pi.on("message_end", async (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const text = event.message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		const files = findMentionedTempFiles(text);
		if (files.length === 0) return;
		try {
			const { directory, added } = await archive(files, "답변에 적은 파일", ctx);
			if (added.length > 0 && ctx.hasUI) ctx.ui.notify(`임시 파일 ${added.length}개를 보관했습니다: ${directory}`, "info");
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`임시 파일을 보관하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	});
}
