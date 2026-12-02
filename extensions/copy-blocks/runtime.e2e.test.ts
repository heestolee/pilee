import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import pty from "node-pty";
import xterm from "@xterm/headless";

// Opt-in: an independent PTY, never a user's Ghostty/Terminal window or panel.
// The system clipboard is restored only if it still contains our synthetic fixture.
test("real Pi fullscreen command, mouse routing, native clipboard and shortcut", {
	skip: process.env.PILEE_COPY_BLOCKS_PTY_E2E !== "1" || process.platform !== "darwin",
	timeout: 30_000,
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "pilee-copy-blocks-"));
	const cli = process.env.PILEE_TEST_HOST_ROOT!;
	const payload = "https://example.test/copy?q=" + "a".repeat(240);
	const source = `테스트 문단\n\n\`\`\`text\n${payload}\n\`\`\``;
	const sessionDir = join(root, "fixture-sessions");
	const manager = SessionManager.create(root, sessionDir);
	manager.appendMessage({ role: "assistant", content: [{ type: "text", text: source }], api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5", stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.now() });
	const sessionFile = manager.getSessionFile()!;
	const original = readFileSync(sessionFile, "utf8");
	writeFileSync(join(root, "settings.json"), JSON.stringify({ packages: [], theme: "dark", tuiMode: "fullscreen" }));
	const previousClipboard = spawnSync("/usr/bin/pbpaste", [], { maxBuffer: 10_000_000 });
	assert.equal(previousClipboard.status, 0);
	const terminal = new xterm.Terminal({ cols: 72, rows: 50, allowProposedApi: true });
	const child = pty.spawn(process.execPath, [join(cli, "dist/cli.js"), "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--tui-mode", "fullscreen", "-e", fileURLToPath(new URL("./index.ts", import.meta.url)), "--session", sessionFile, "--session-dir", sessionDir], {
		cwd: root, cols: 72, rows: 50, name: "xterm-256color", env: { ...process.env, PI_CODING_AGENT_DIR: root, ANTHROPIC_API_KEY: "synthetic-never-sent" },
	});
	let raw = "";
	const subscription = child.onData((data) => { raw += data; terminal.write(data); });
	const screen = () => Array.from({ length: terminal.rows }, (_, i) => terminal.buffer.active.getLine(i)?.translateToString(true) ?? "").join("\n");
	const until = async (predicate: () => boolean, label: string) => {
		const deadline = Date.now() + 12_000;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error(`${label}\n${screen()}`);
			await new Promise((resolve) => setTimeout(resolve, 80));
		}
	};
	try {
		await until(() => screen().includes("[1]") && screen().includes("테스트 문단"), "numbered restored response");
		child.resize(72, 24);
		terminal.resize(72, 24);
		child.write("/copy-blocks\r");
		await until(() => screen().includes("복사 · 응답"), "copy modal opened");
		assert.ok(screen().split("\n").some((line) => line.startsWith("https://example.test/")), "content starts at column zero");
		const codeHeader = screen().split("\n").findIndex((line) => line.includes("[1] 코드"));
		assert.ok(codeHeader >= 0);
		// SGR mouse coordinates are one-based; press + release generate the click.
		child.write(`\x1b[<0;1;${codeHeader + 1}M\x1b[<0;1;${codeHeader + 1}m`);
		await until(() => screen().includes("1개 선택"), "mouse selected a whole code chunk");
		child.write("\r");
		await until(() => raw.includes("원문 그대로 복사"), "copy success");
		assert.equal(spawnSync("/usr/bin/pbpaste", [], { encoding: "utf8" }).stdout, payload);
		child.write("\x1bc"); // Alt+C
		await until(() => screen().includes("복사 · 응답"), "shortcut reopened modal");
		child.write("\x1b");
		await until(() => !screen().includes("복사 · 응답"), "Escape closed modal");
		const afterMessages = readFileSync(sessionFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.type === "message");
		const beforeMessages = original.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.type === "message");
		assert.deepEqual(afterMessages, beforeMessages, "no copy markup persisted into messages");
	} finally {
		child.kill();
		subscription.dispose();
		terminal.dispose();
		if (spawnSync("/usr/bin/pbpaste", [], { encoding: "utf8" }).stdout === payload) {
			spawnSync("/usr/bin/pbcopy", [], { input: previousClipboard.stdout });
		}
	}
});
