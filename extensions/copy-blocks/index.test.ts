import assert from "node:assert/strict";
import test from "node:test";
import copyBlocks from "./index.ts";

function fixture(options: { hasUI?: boolean; legacy?: boolean; args?: string; cancel?: boolean; failCopy?: boolean; empty?: boolean } = {}) {
	const commands = new Map<string, any>(), shortcuts = new Map<string, any>();
	let transform: any, surfaces: any, uiOptions: any;
	const writes: string[] = [], notices: string[] = [];
	const pi: any = {
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerShortcut: (name: string, shortcut: any) => shortcuts.set(name, shortcut),
		...(!options.legacy ? { registerMarkdownTransformer: (fn: any, settings: any) => { transform = fn; surfaces = settings; } } : {}),
	};
	copyBlocks(pi, async (text) => { if (options.failCopy) throw new Error("clipboard failed"); writes.push(text); });
	const entries = options.empty ? [] : [{ type: "message", id: "a", message: { role: "assistant", content: [{ type: "text", text: "설명\n\n```sh\necho test\n```" }] } }];
	const ctx: any = {
		hasUI: options.hasUI ?? true,
		sessionManager: { getBranch: () => entries },
		ui: {
			notify: (text: string) => notices.push(text),
			custom: (factory: any, settings: any) => {
				uiOptions = settings;
				return new Promise((done) => {
					const overlay = factory({ terminal: { rows: 18 }, requestRender() {} }, { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t }, {}, done);
					overlay.render(60);
					if (!options.args) overlay.handleInput("1");
					overlay.handleInput(options.cancel ? "\x1b" : "\r");
				});
			},
		},
	};
	return { commands, shortcuts, get transform() { return transform; }, get surfaces() { return surfaces; }, ctx, entries, writes, notices, get uiOptions() { return uiOptions; } };
}

test("actual command and shortcut open a zero-margin full-width modal and copy the original code", async () => {
	const f = fixture();
	const before = JSON.stringify(f.entries);
	await f.commands.get("copy-blocks").handler("", f.ctx);
	await f.shortcuts.get("alt+c").handler(f.ctx);
	assert.deepEqual(f.writes, ["echo test", "echo test"]);
	assert.deepEqual(f.uiOptions.overlayOptions, { width: "100%", maxHeight: "100%", row: 0, col: 0, margin: 0 });
	assert.equal(JSON.stringify(f.entries), before);
	assert.ok(f.notices.every((text) => text.includes("원문 그대로 복사")));
});

test("display hook adds numbers only to completed assistant text; source/context are unchanged", () => {
	const f = fixture();
	const markdown = "```sh\necho test\n```";
	assert.equal(f.transform(markdown, { messageType: "assistant", isStreaming: false }), `[1]\n\n${markdown}`);
	assert.equal(f.transform(markdown, { messageType: "assistant", isStreaming: true }), markdown);
	assert.equal(f.transform(markdown, { messageType: "assistant-thinking", isStreaming: false }), markdown);
	assert.deepEqual(f.surfaces, { messageTypes: ["assistant"] });
});

test("code-number argument selects the corresponding block; invalid inputs never change the clipboard", async () => {
	const valid = fixture({ args: "1" });
	await valid.commands.get("copy-blocks").handler("1", valid.ctx);
	assert.deepEqual(valid.writes, ["echo test"]);
	for (const args of ["0", "abc", "999", "1 2"]) {
		const f = fixture();
		await f.commands.get("copy-blocks").handler(args, f.ctx);
		assert.deepEqual(f.writes, []);
		assert.equal(f.uiOptions, undefined);
		assert.equal(f.notices.length, 1);
	}
});

test("cancel, no UI, empty branch and legacy host are safe; failed clipboard writes never report success", async () => {
	for (const options of [{ cancel: true }, { hasUI: false }, { empty: true }, { failCopy: true }]) {
		const f = fixture(options);
		await f.commands.get("copy-blocks").handler("", f.ctx);
		assert.deepEqual(f.writes, []);
		assert.ok(f.notices.every((text) => !text.includes("복사했습니다")));
	}
	const legacy = fixture({ legacy: true });
	await legacy.commands.get("copy-blocks").handler("", legacy.ctx);
	assert.deepEqual(legacy.writes, ["echo test"]);
});
