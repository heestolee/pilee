import { Lexer, type Token } from "marked";

export interface CopyChunk {
	kind: "paragraph" | "list" | "code" | "table" | "quote" | "other";
	text: string;
	codeNumber?: number;
}

export interface CopyDocument {
	source: string;
	chunks: CopyChunk[];
	numberedMarkdown: string;
}

const withoutFinalNewlines = (text: string) => text.replace(/\n+$/, "");
const hasCode = (tokens: Token[]): boolean => tokens.some((token) =>
	token.type === "code" ||
	(token.type === "list" && token.items.some((item) => hasCode(item.tokens))) ||
	(token.type === "blockquote" && hasCode(token.tokens)),
);

/** The lexer, not screen rows, defines both the copy payloads and display numbers. */
export function parseCopyDocument(source: string): CopyDocument {
	const chunks: CopyChunk[] = [];
	let codeNumber = 0;
	const push = (kind: CopyChunk["kind"], text: string, number?: number) => {
		if (kind === "code" || text.trim()) chunks.push({ kind, text: kind === "code" ? text : withoutFinalNewlines(text), ...(number ? { codeNumber: number } : {}) });
	};
	const visit = (tokens: Token[], itemPrefix = ""): string => {
		let first = true;
		let copyPrefix = itemPrefix;
		return tokens.map((token) => {
			if (token.type === "space") return token.raw;
			if (token.type === "checkbox") {
				copyPrefix += token.raw;
				return token.raw;
			}
			const prefix = first ? copyPrefix : "";
			first = false;
			if (token.type === "code") {
				const number = ++codeNumber;
				push("code", token.text, number);
				// Indented code needs a blank line after the label, just like fences.
				return `[${number}]\n\n${token.raw}`;
			}
			if (token.type === "list") {
				return token.items.map((item) => {
					if (!hasCode(item.tokens)) {
						push("list", item.raw);
						return item.raw;
					}
					// Keep nested code separately selectable, while preserving list syntax in display.
					// The checkbox is a separate lexer token, not part of the list indentation.
					const marker = item.raw.match(/^(\s*(?:[-+*]|\d+[.)])[ \t]+)/)?.[1] ?? "- ";
					const body = withoutFinalNewlines(visit(item.tokens, marker));
					const ending = item.raw.match(/\n+$/)?.[0] ?? "";
					return body.split("\n").map((line, i) => `${i ? " ".repeat(marker.length) : marker}${line}`).join("\n") + ending;
				}).join("");
			}
			if (token.type === "blockquote" && hasCode(token.tokens)) {
				return visit(token.tokens).split("\n").map((line) => `> ${line}`).join("\n");
			}
			const kind = token.type === "table" ? "table" : token.type === "blockquote" ? "quote" :
				token.type === "paragraph" || token.type === "text" ? (itemPrefix ? "list" : "paragraph") : "other";
			push(kind, prefix + token.raw);
			return token.raw;
		}).join("");
	};
	const tokens = Lexer.lex(source);
	const numberedMarkdown = visit(tokens);
	return { source, chunks, numberedMarkdown: hasCode(tokens) ? numberedMarkdown : source };
}

export function copySelection(document: CopyDocument, selected: ReadonlySet<number>, focused: number): string {
	const indexes = selected.size ? [...selected].sort((a, b) => a - b) : [focused];
	return indexes.map((index) => document.chunks[index]?.text ?? "").filter(Boolean).join("\n\n");
}

export interface CopyResponse { id: string; text: string }

/** Read only the active branch. Ignore tool results, thinking, custom/status entries and empty text. */
export function collectCopyResponses(entries: readonly unknown[]): CopyResponse[] {
	const responses: CopyResponse[] = [];
	for (const entry of entries) {
		const e = entry as { type?: string; id?: string; message?: { role?: string; content?: unknown } };
		if (e.type !== "message" || e.message?.role !== "assistant" || !Array.isArray(e.message.content)) continue;
		// Pi renders each text content block as its own Markdown surface. Keep that boundary
		// so display numbers and modal numbers match, even with thinking/tools between texts.
		for (const part of e.message.content) {
			if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
				responses.push({ id: `${e.id ?? "message"}:${responses.length}`, text: part.text });
			}
		}
	}
	return responses;
}
