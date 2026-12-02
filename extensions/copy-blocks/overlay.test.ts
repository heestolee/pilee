import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@mariozechner/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@mariozechner/pi-tui";
import { CopyBlocksOverlay } from "./overlay.ts";

const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
function fixture(text = "문단\n\n```sh\necho hello\n```\n\n마지막") {
	let result: string | undefined;
	let closed = false;
	const tui = { terminal: { rows: 18 }, requestRender() {} };
	const overlay = new CopyBlocksOverlay(tui, theme, [{ id: "a", text }], (value) => { result = value; closed = true; });
	return { overlay, tui, get result() { return result; }, get closed() { return closed; } };
}
const mouse = (y: number, extra: Partial<TuiMouseEvent> = {}): TuiMouseEvent => ({
	type: "click", button: "left", x: 0, y, screenX: 0, screenY: y, width: 60, height: 18, shift: false, alt: false, ctrl: false, ...extra,
});

test("keyboard selects nonadjacent semantic chunks, not individual lines", () => {
	const f = fixture("첫 문단\n두 번째 줄\n\n중간\n\n끝");
	f.overlay.render(30);
	f.overlay.handleInput(" ");
	f.overlay.handleInput("\x1b[B");
	f.overlay.handleInput("\x1b[B");
	f.overlay.handleInput(" ");
	f.overlay.handleInput("\r");
	assert.equal(f.result, "첫 문단\n두 번째 줄\n\n끝");
});

test("number shortcut toggles the matching code; all selects without rendering metadata", () => {
	const f = fixture();
	f.overlay.handleInput("1");
	f.overlay.handleInput("\r");
	assert.equal(f.result, "echo hello");
	const all = fixture();
	all.overlay.handleInput("a");
	all.overlay.handleInput("\r");
	assert.equal(all.result, "문단\n\necho hello\n\n마지막");
});

test("clicking any wrapped row selects its complete original paragraph, without added left padding", () => {
	const url = "https://example.test/?q=" + "한글👩‍💻".repeat(35);
	const f = fixture(url);
	const lines = f.overlay.render(40).map(stripTerminalSequences);
	assert.ok(lines[3].startsWith("https://"));
	assert.ok(lines.every((line) => visibleWidth(line) <= 40));
	f.overlay.handleMouse(mouse(4)); // continuation line, not the paragraph header
	f.overlay.handleInput("\r");
	assert.equal(f.result, url);
});

test("wheel and page scroll reveal the tail of a very large chunk without changing its copy payload", () => {
	const text = Array.from({ length: 90 }, (_, i) => `line-${i}`).join("\n");
	const f = fixture(`\`\`\`text\n${text}\n\`\`\``);
	f.tui.terminal.rows = 9;
	f.overlay.render(32);
	for (let n = 0; n < 40; n++) f.overlay.handleMouse(mouse(4, { type: "wheel", wheelDelta: 1 }));
	assert.match(f.overlay.render(32).join("\n"), /line-89/);
	f.overlay.handleInput("\r");
	assert.equal(f.result, text);
});

test("resize and narrow terminals keep row bounds valid; control sequences are display-only sanitized", () => {
	const f = fixture("```\n\x1b[31m가나다라\x1b[0m\n```\n\n두 번째");
	for (const width of [70, 13, 1, 95]) {
		f.tui.terminal.rows = 7;
		const lines = f.overlay.render(width);
		assert.equal(lines.length, 7);
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
	}
	f.overlay.handleInput("1");
	f.overlay.handleInput("\r");
	assert.equal(f.result, "\x1b[31m가나다라\x1b[0m");
});

test("previous/next responses do not leak selections; Escape does not write a copy payload", () => {
	let result: string | undefined;
	const overlay = new CopyBlocksOverlay({ terminal: { rows: 12 }, requestRender() {} }, theme,
		[{ id: "a", text: "이전 응답" }, { id: "b", text: "최신 응답" }], (value) => { result = value; });
	overlay.handleInput(" ");
	overlay.handleInput("\x1b[D");
	assert.match(overlay.render(60).join("\n"), /응답 1\/2 · 0개 선택/);
	overlay.handleInput("\r");
	assert.equal(result, "이전 응답");
	const cancelled = fixture();
	cancelled.overlay.handleInput("\x1b");
	assert.equal(cancelled.closed, true);
	assert.equal(cancelled.result, undefined);
});

test("mouse press captures without toggling twice; copy footer finishes exactly once", () => {
	const f = fixture();
	f.overlay.render(60);
	assert.equal(f.overlay.handleMouse(mouse(3, { type: "press" }))?.capture, true);
	f.overlay.handleMouse(mouse(3));
	f.overlay.handleMouse(mouse(16));
	f.overlay.handleInput("\r");
	assert.equal(f.result, "문단");
});
