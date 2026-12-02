import { copyToClipboard, type ExtensionAPI, type ExtensionContext } from "@mariozechner/pi-coding-agent";
import { collectCopyResponses, parseCopyDocument } from "./chunks.ts";
import { CopyBlocksOverlay } from "./overlay.ts";

export default function copyBlocks(pi: ExtensionAPI, copy = copyToClipboard) {
	// Official display-only hook: no session mutation or prototype patching.
	// Older hosts still get the copy modal, but cannot decorate the transcript.
	if (typeof pi.registerMarkdownTransformer === "function") {
		let previousSource = "";
		let previousDisplay = "";
		pi.registerMarkdownTransformer((markdown, context) => {
			if (context.messageType !== "assistant" || context.isStreaming) return markdown;
			if (markdown !== previousSource) {
				previousDisplay = parseCopyDocument(markdown).numberedMarkdown;
				previousSource = markdown;
			}
			return previousDisplay;
		}, { messageTypes: ["assistant"] });
	}

	let open = false;
	const show = async (ctx: ExtensionContext, args = "") => {
		if (!ctx.hasUI) return;
		if (open) return;
		const input = args.trim();
		if (input && !/^[1-9]\d*$/.test(input)) {
			ctx.ui.notify("사용법: /copy-blocks [코드 번호] · Alt+C로 열기", "warning");
			return;
		}
		const responses = collectCopyResponses(ctx.sessionManager.getBranch());
		if (!responses.length) {
			ctx.ui.notify("복사할 응답이 아직 없습니다.", "info");
			return;
		}
		const number = input ? Number(input) : undefined;
		if (number && !parseCopyDocument(responses.at(-1)!.text).chunks.some((chunk) => chunk.codeNumber === number)) {
			ctx.ui.notify(`마지막 응답에 코드 [${number}]가 없습니다.`, "warning");
			return;
		}
		open = true;
		try {
			const text = await ctx.ui.custom<string | undefined>(
				(tui, theme, _keys, done) => new CopyBlocksOverlay(tui, theme, responses, done, number),
				{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", row: 0, col: 0, margin: 0 } },
			);
			if (text === undefined) return;
			if (!text) { ctx.ui.notify("선택한 덩어리가 비어 있습니다.", "info"); return; }
			await copy(text);
			ctx.ui.notify("선택한 덩어리를 원문 그대로 복사했습니다.", "info");
		} catch (error) {
			// A reload/session switch can revoke the context while its modal is open.
			try { ctx.ui.notify(`복사하지 못했습니다: ${String(error)}`, "error"); } catch { /* stale UI */ }
		} finally {
			open = false;
		}
	};
	pi.registerCommand("copy-blocks", {
		description: "응답의 문단·목록·코드·표를 덩어리로 골라 원문 복사",
		handler: (args, ctx) => show(ctx, args),
	});
	pi.registerShortcut("alt+c", {
		description: "응답 덩어리 복사 모달 열기",
		handler: (ctx) => show(ctx),
	});
}
