import type { Theme } from "@mariozechner/pi-coding-agent";
import { matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@mariozechner/pi-tui";
import { copySelection, parseCopyDocument, type CopyDocument, type CopyResponse } from "./chunks.ts";

type OverlayTui = { requestRender(): void; terminal: { rows: number } };
const names = { paragraph: "문단", list: "목록 항목", code: "코드", table: "표", quote: "인용", other: "구획" };
// Keep display sanitization independent of newer host-only helpers. Copy still uses the raw source.
const safe = (text: string) => stripTerminalSequences(text).replace(/\t/g, "    ").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

/** Full-width overlay: content starts at column zero; selection chrome is on separate rows. */
export class CopyBlocksOverlay implements Component {
	private tui: OverlayTui;
	private theme: Theme;
	private done: (value: string | undefined) => void;
	private responses: CopyResponse[];
	private documents = new Map<number, CopyDocument>();
	private responseIndex: number;
	private focused = 0;
	private selected = new Set<number>();
	private scroll = 0;
	private followFocus = true;
	private rowChunks: number[] = [];
	private viewportRows = 1;
	private totalRows = 0;
	private footerRow = 0;
	private finished = false;

	constructor(tui: OverlayTui, theme: Theme, responses: CopyResponse[], done: (value: string | undefined) => void, codeNumber?: number) {
		this.tui = tui;
		this.theme = theme;
		this.responses = responses;
		this.responseIndex = responses.length - 1;
		this.done = done;
		if (codeNumber) this.chooseCode(codeNumber);
	}

	private get document(): CopyDocument {
		let document = this.documents.get(this.responseIndex);
		if (!document) {
			document = parseCopyDocument(this.responses[this.responseIndex]?.text ?? "");
			this.documents.set(this.responseIndex, document);
		}
		return document;
	}

	private toggle(index: number) {
		if (!this.document.chunks[index]) return;
		this.focused = index;
		if (this.selected.has(index)) this.selected.delete(index);
		else this.selected.add(index);
	}

	private chooseCode(number: number) {
		const index = this.document.chunks.findIndex((chunk) => chunk.codeNumber === number);
		if (index >= 0) this.toggle(index);
	}

	private finish(copy: boolean) {
		if (this.finished) return;
		this.finished = true;
		this.done(copy ? copySelection(this.document, this.selected, this.focused) : undefined);
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) return this.finish(false);
		if (matchesKey(data, "enter") || matchesKey(data, "ctrl+c")) return this.finish(true);
		if (matchesKey(data, "up") || matchesKey(data, "down")) {
			this.focused = Math.max(0, Math.min(this.document.chunks.length - 1, this.focused + (matchesKey(data, "up") ? -1 : 1)));
			this.followFocus = true;
		} else if (matchesKey(data, "left") || matchesKey(data, "right")) {
			const next = Math.max(0, Math.min(this.responses.length - 1, this.responseIndex + (matchesKey(data, "left") ? -1 : 1)));
			if (next === this.responseIndex) return;
			this.responseIndex = next;
			this.focused = 0;
			this.selected.clear();
			this.scroll = 0;
			this.followFocus = true;
		} else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
			this.scroll += (matchesKey(data, "pageUp") ? -1 : 1) * this.viewportRows;
			this.followFocus = false;
		} else if (data === " " || matchesKey(data, "space")) {
			this.toggle(this.focused);
		} else if (/^[1-9]$/.test(data)) {
			this.chooseCode(Number(data));
			this.followFocus = true;
		} else if (data === "a") {
			this.selected = this.selected.size === this.document.chunks.length ? new Set() : new Set(this.document.chunks.map((_, i) => i));
		} else return;
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			this.scroll = Math.max(0, Math.min(Math.max(0, this.totalRows - this.viewportRows), this.scroll + (event.wheelDelta ?? 0) * 3));
			this.followFocus = false;
			return { handled: true, render: true };
		}
		if (event.button !== "left") return { handled: true };
		if (event.type === "press") return { handled: true, capture: true };
		if (event.type === "click") {
			if (event.y === this.footerRow) this.finish(event.x < 10);
			else {
				const index = this.rowChunks[event.y];
				if (index >= 0) this.toggle(index);
			}
			return { handled: true, render: true };
		}
		return { handled: true };
	}

	render(width: number): string[] {
		width = Math.max(1, width);
		const height = Math.max(4, this.tui.terminal.rows);
		const chunks = this.document.chunks;
		const body: { text: string; chunk: number }[] = [];
		const starts: number[] = [];
		for (const [index, chunk] of chunks.entries()) {
			starts.push(body.length);
			const label = `${index === this.focused ? "▸" : " "} [${this.selected.has(index) ? "✓" : " "}] ${chunk.codeNumber ? `[${chunk.codeNumber}] ` : ""}${names[chunk.kind]}`;
			body.push({ text: this.theme.fg(index === this.focused ? "accent" : "muted", label), chunk: index });
			for (const line of safe(chunk.text).split("\n")) {
				for (const wrapped of wrapTextWithAnsi(line, width)) body.push({ text: wrapped, chunk: index });
			}
			body.push({ text: "", chunk: index });
		}
		this.viewportRows = Math.max(1, height - 4);
		this.totalRows = body.length;
		if (this.followFocus) {
			const start = starts[this.focused] ?? 0;
			if (start < this.scroll || start >= this.scroll + this.viewportRows) this.scroll = start;
			this.followFocus = false;
		}
		this.scroll = Math.max(0, Math.min(Math.max(0, body.length - this.viewportRows), this.scroll));
		const title = `복사 · 응답 ${this.responseIndex + 1}/${this.responses.length} · ${this.selected.size}개 선택 · 덩어리 ${this.focused + 1}/${chunks.length}`;
		const lines = [this.theme.bold(this.theme.fg("accent", title)), this.theme.fg("dim", "←→ 응답 · ↑↓ 덩어리 · Space/클릭 선택 · 1~9 코드 · a 전체")];
		this.rowChunks = [-1, -1];
		for (const row of body.slice(this.scroll, this.scroll + this.viewportRows)) {
			let line = truncateToWidth(row.text, width);
			if (this.selected.has(row.chunk)) line = this.theme.bg("selectedBg", line + " ".repeat(Math.max(0, width - visibleWidth(line))));
			lines.push(line);
			this.rowChunks.push(row.chunk);
		}
		while (lines.length < height - 2) { lines.push(""); this.rowChunks.push(-1); }
		this.footerRow = lines.length;
		lines.push(this.theme.fg("accent", "[복사 ↵]  [취소 Esc]"));
		lines.push(this.theme.fg("dim", `Enter/Ctrl+C: 선택 또는 현재 덩어리 · PgUp/PgDn/휠 스크롤 · ${this.scroll + 1}/${Math.max(1, body.length)}`));
		return lines.map((line) => truncateToWidth(line, width));
	}

	invalidate(): void { this.followFocus = true; }
}
