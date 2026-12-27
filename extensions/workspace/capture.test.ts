import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bindCapturedWindow, parseGhosttySnapshotOutput } from "./capture.ts";
import { readProcessStarts, writeRegistration } from "./registry.ts";

const processStartedAt = readProcessStarts([process.pid]).get(process.pid)!;

test("same title, cwd and header ID in distinct files map only to exact terminal IDs, including idle sessions", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-capture-")));
	try {
		const files = ["first", "second"].map((name) => {
			const file = join(root, `${name}.jsonl`);
			writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "shared-id", cwd: root }) + "\n");
			return file;
		});
		for (const [index, file] of files.entries()) writeRegistration(root, {
			version: 1, pid: process.pid, processStartedAt, processToken: index ? "bbb" : "aaa", generation: "one", updatedAt: 1,
			sessionFile: file, cwd: root, title: "same", panelLabel: `P${index}`,
			binding: { windowId: "window", terminalId: `terminal-${index}` },
		});
		const window = parseGhosttySnapshotOutput(`WINDOW\twindow\tsame\nTAB\ttab\t1\ttrue\tsame\nTERM\tterminal-1\t1\tsame\t${root}\nTERM\tterminal-0\t2\tsame\t${root}`);
		const { tabs, excluded } = bindCapturedWindow(window, root);
		assert.deepEqual(tabs[0].terminals.map((term) => term.sessionFile), files.toReversed());
		assert.deepEqual(tabs[0].terminals.map((term) => term.panelLabel), ["P1", "P0"]);
		assert.deepEqual(excluded, []);
		window.tabs[0].terminals[0].id = "unregistered";
		const partial = bindCapturedWindow(window, root);
		assert.deepEqual(partial.tabs[0].terminals.map((term) => term.id), ["terminal-0"]);
		assert.equal(partial.excluded?.length, 1);
		assert.match(partial.excluded![0], /panel 1.*정확한 live binding 없음/s);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("a tab whose only panel is unbound is dropped while the other tabs are kept", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-capture-partial-")));
	try {
		const file = join(root, "kept.jsonl");
		writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "kept", cwd: root }) + "\n");
		writeRegistration(root, {
			version: 1, pid: process.pid, processStartedAt, processToken: "aaa", generation: "one", updatedAt: 1,
			sessionFile: file, cwd: root, title: "kept", panelLabel: "P0", binding: { windowId: "w", terminalId: "bound" },
		});
		writeRegistration(root, {
			version: 1, pid: process.pid, processStartedAt, processToken: "bbb", generation: "one", updatedAt: 1,
			sessionFile: file, cwd: root, title: "broken", panelLabel: "P0", error: "Ghostty 패널 등록 시간 초과",
		});
		const window = parseGhosttySnapshotOutput(`WINDOW\tw\tw\nTAB\tt1\t1\ttrue\tone\nTERM\tbound\t1\tkept\t${root}\nTAB\tt2\t2\tfalse\ttwo\nTERM\tbroken\t1\tbroken\t${root}`);
		const { tabs, excluded } = bindCapturedWindow(window, root);
		assert.deepEqual(tabs.map((tab) => tab.id), ["t1"]);
		assert.equal(excluded?.length, 1);
		assert.match(excluded![0], /tab 2 \/ panel 1 \(broken\) broken: 정확한 live binding 없음/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("malformed capture and ambiguous/dead registrations never produce a complete capture", () => {
	const root = mkdtempSync(join(tmpdir(), "workspace-capture-invalid-"));
	try {
		assert.throws(() => parseGhosttySnapshotOutput("WINDOW\tw\tw\nTERM\tx\t1\tname\t/tmp"), /불완전/);
		const window = parseGhosttySnapshotOutput(`WINDOW\tw\tw\nTAB\tt\t1\ttrue\tt\nTERM\tx\t1\tname\t${root}`);
		for (const token of ["aaa", "bbb"]) writeRegistration(root, {
			version: 1, pid: process.pid, processStartedAt, processToken: token, generation: "one", updatedAt: 1,
			sessionFile: "/missing.jsonl", cwd: root, title: "name", panelLabel: "P0", binding: { windowId: "w", terminalId: "x" },
		});
		assert.throws(() => bindCapturedWindow(window, root), /저장할 수 있는 패널이 없습니다.*중복 binding/s);
		for (const token of ["aaa", "bbb"]) writeRegistration(root, {
			version: 1, pid: process.pid, processStartedAt, processToken: token, generation: "one", updatedAt: 1,
			sessionFile: "/missing.jsonl", cwd: root, title: "name", panelLabel: "P0", error: "registration failed",
		});
		assert.throws(() => bindCapturedWindow(window, root), /저장할 수 있는 패널이 없습니다/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});
