import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import type { ExtensionAPI, ExtensionCommandContext, ToolDefinition } from "@mariozechner/pi-coding-agent";
import { __resetCompanionWindowStateForTesting } from "../utils/companion-window.ts";
import { setGlimpseOpenForTests } from "../utils/glimpse.ts";
import archive from "./index.ts";

function harness(t: TestContext, exitCode = 0) {
	const cwd = mkdtempSync(join(tmpdir(), "pilee-artifact-test-"));
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const tools = new Map<string, ToolDefinition>();
	const shutdowns: Array<() => void> = [];
	const opened: string[] = [];
	const notifications: Array<{ text: string; level: string }> = [];
	const pi = {
		registerCommand(name, command) { commands.set(name, command); },
		registerTool(tool) { tools.set(tool.name, tool); },
		on(event: string, handler: () => void) { if (event === "session_shutdown") shutdowns.push(handler); },
		async exec(_command: string, args: string[]) {
			opened.push(args[0]);
			return { code: exitCode, stdout: "", stderr: exitCode ? "opener unavailable" : "", killed: false };
		},
	} as ExtensionAPI;
	const ctx = {
		cwd, hasUI: true,
		sessionManager: { getSessionFile: () => join(cwd, "session.jsonl") },
		ui: { notify(text: string, level: string) { notifications.push({ text, level }); } },
	} as ExtensionCommandContext;
	setGlimpseOpenForTests(null);
	archive(pi);
	t.after(() => {
		for (const close of shutdowns) close();
		__resetCompanionWindowStateForTesting();
		setGlimpseOpenForTests(undefined);
		rmSync(cwd, { recursive: true, force: true });
	});
	return {
		cwd, ctx, opened, notifications,
		command: (name: string, args: string) => commands.get(name)!.handler(args, ctx),
		tool: (path: string, browser = false, signal = new AbortController().signal) => tools.get("open_artifact")!.execute("open-test", { path, browser }, signal, undefined, ctx),
	};
}

async function preview(url: string) {
	const response = await fetch(url);
	assert.equal(response.status, 200);
	const shell = parseHTML(await response.text()).document;
	const frame = shell.querySelector("iframe");
	assert.ok(frame, "artifact content must be shown inside the viewer");
	return { shell, frame, document: parseHTML(frame.getAttribute("srcdoc")!).document };
}

test("/archive는 공백이 있는 상대 MD 경로를 표·제목·코드블록으로 렌더링한다", async (t) => {
	// given
	const h = harness(t);
	const content = "# 검토 문서\n\n| 항목 | 결과 |\n| --- | --- |\n| **표** | a\\|b |\n\n```ts\nconst value = '<tag>';\n```\n\n<script>alert('no')</script>\n";
	const file = join(h.cwd, "검토 문서.md");
	writeFileSync(file, content);
	// when
	await h.command("archive", '--browser "검토 문서.md"');
	const { frame, document } = await preview(h.opened[0]);
	// then
	assert.match(h.opened[0], /^http:\/\/127\.0\.0\.1:\d+\/$/, "not an OS file association");
	assert.equal(document.querySelector("h1")?.textContent, "검토 문서");
	assert.deepEqual([...document.querySelectorAll("th")].map((cell) => cell.textContent), ["항목", "결과"]);
	assert.deepEqual([...document.querySelectorAll("td")].map((cell) => cell.textContent), ["표", "a|b"]);
	assert.equal(document.querySelector("pre code")?.textContent, "const value = '<tag>';");
	assert.equal(document.querySelectorAll("script").length, 0);
	assert.equal(frame.getAttribute("sandbox"), "");
	assert.equal(readFileSync(file, "utf8"), content, "source is read-only");
	assert.equal(h.notifications.at(-1)?.level, "info");
});

test("open_artifact는 HTML을 활성 콘텐츠가 격리된 창으로 요청한다", async (t) => {
	// given
	const h = harness(t);
	h.ctx.hasUI = false;
	writeFileSync(join(h.cwd, "page.html"), '<html><head><title>HTML 검토</title></head><body><h1>HTML 본문</h1><script>parent.document.body.textContent="unsafe"</script></body></html>');
	// when
	const result = await h.tool("@page.html");
	const { shell, frame, document } = await preview(h.opened[0]);
	// then
	assert.equal(document.querySelector("h1")?.textContent, "HTML 본문");
	assert.equal(frame.getAttribute("sandbox"), "");
	assert.match(document.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute("content")!, /default-src 'none'/);
	assert.match(shell.body.textContent!, /읽기 전용 미리보기/);
	assert.equal(result.details.status, "open-requested", "opening is not evidence of user review");
	assert.equal(result.details.mode, "browser");
});

test("HTML 이미지는 문서 디렉터리 안의 이미지 파일만 포함한다", async (t) => {
	// given
	const h = harness(t);
	const dir = join(h.cwd, "document");
	mkdirSync(dir);
	writeFileSync(join(dir, "local.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><text>local</text></svg>');
	writeFileSync(join(h.cwd, "outside.svg"), "private-outside-image");
	symlinkSync(join(h.cwd, "outside.svg"), join(dir, "linked.svg"));
	writeFileSync(join(dir, "secret.txt"), "private-text");
	writeFileSync(join(dir, "page.html"), '<img src="local.svg"><img src="../outside.svg"><img src="linked.svg"><img src="secret.txt">');
	// when
	await h.tool("document/page.html", true);
	const { document } = await preview(h.opened[0]);
	const sources = [...document.querySelectorAll("img")].map((image) => image.getAttribute("src"));
	// then
	assert.match(sources[0]!, /^data:image\/svg\+xml;base64,/);
	assert.deepEqual(sources.slice(1), ["../outside.svg", "linked.svg", "secret.txt"]);
	assert.doesNotMatch(document.toString(), /cHJpdmF0ZQ/);
});

test("브라우저 버튼은 같은 격리 미리보기를 다시 연다", async (t) => {
	// given
	const h = harness(t);
	writeFileSync(join(h.cwd, "note.md"), "# browser button");
	await h.tool("note.md", true);
	const { shell } = await preview(h.opened[0]);
	const filePath = shell.querySelector("button[data-path]")!.getAttribute("data-path")!;
	// when
	const response = await fetch(`${h.opened[0]}open?target=browser&path=${encodeURIComponent(filePath)}`, { method: "POST" });
	// then
	assert.equal(response.status, 200);
	assert.equal((await preview(h.opened[1])).document.querySelector("h1")?.textContent, "browser button");
	assert.match(h.opened[1], /^http:\/\/127\.0\.0\.1:/);
});

test("크기 제한을 넘긴 파일은 불완전한 미리보기를 열지 않는다", async (t) => {
	// given
	const h = harness(t);
	const file = join(h.cwd, "large.md");
	writeFileSync(file, "# large");
	truncateSync(file, 3 * 1024 * 1024);
	// when / then
	await assert.rejects(h.tool(file), /크기 제한/);
	assert.deepEqual(h.opened, []);
});

test("/show-report alias는 이미지를 HTML 미리보기 안에 표시한다", async (t) => {
	// given
	const h = harness(t);
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
	writeFileSync(join(h.cwd, "image.png"), Buffer.from(png, "base64"));
	// when
	await h.command("show-report", "--browser image.png");
	const { document } = await preview(h.opened[0]);
	// then
	assert.equal(document.querySelector("img")?.getAttribute("src"), `data:image/png;base64,${png}`);
});

test("명시적 파일 서버는 허용하지 않은 파일과 교체된 symlink를 거부한다", async (t) => {
	// given
	const h = harness(t);
	const file = join(h.cwd, "allowed.md");
	const other = join(h.cwd, "private.md");
	writeFileSync(file, "# allowed");
	writeFileSync(other, "# private");
	await h.tool(file, true);
	const url = h.opened[0];
	// when
	const privatePreview = await fetch(`${url}preview?path=${encodeURIComponent(other)}`);
	const privateOpen = await fetch(`${url}open?target=browser&path=${encodeURIComponent(other)}`, { method: "POST" });
	unlinkSync(file);
	symlinkSync(other, file);
	const swapped = await fetch(`${url}preview?path=${encodeURIComponent(file)}`);
	// then
	assert.equal(privatePreview.status, 403);
	assert.equal(privateOpen.status, 403);
	assert.equal(swapped.status, 403);
	assert.equal(h.opened.length, 1);
	assert.doesNotMatch(await (await fetch(url)).text(), /# private/);
});

test("명시적 파일 서버는 외부 origin과 archive 쓰기 경로를 허용하지 않는다", async (t) => {
	// given
	const h = harness(t);
	writeFileSync(join(h.cwd, "note.md"), "# note");
	await h.tool("note.md", true);
	const url = h.opened[0];
	// when
	const crossOrigin = await fetch(url, { headers: { origin: "https://example.com" } });
	const spoofedHostStatus = await new Promise<number | undefined>((resolve, reject) => {
		get(url, { headers: { host: "example.com" } }, (response) => {
			response.resume();
			resolve(response.statusCode);
		}).on("error", reject);
	});
	const classification = await fetch(`${url}classification`, { method: "POST" });
	// then
	assert.equal(crossOrigin.status, 403);
	assert.equal(spoofedHostStatus, 403);
	assert.equal(classification.status, 404);
});

test("없는 파일·디렉터리·지원하지 않는 형식·취소된 요청은 창을 열지 않는다", async (t) => {
	// given
	const h = harness(t);
	writeFileSync(join(h.cwd, "unknown.bin"), "binary");
	const signal = AbortSignal.abort();
	// when / then
	await assert.rejects(h.tool("missing.md"), /ENOENT/);
	await assert.rejects(h.tool(h.cwd), /일반 파일/);
	await assert.rejects(h.tool("unknown.bin"), /지원하지 않는/);
	await assert.rejects(h.tool("missing.md", false, signal), { name: "AbortError" });
	assert.deepEqual(h.opened, []);
});

test("시스템 opener 실패는 도구 오류와 command 오류 알림으로 전파한다", async (t) => {
	// given
	const h = harness(t, 1);
	writeFileSync(join(h.cwd, "note.md"), "# note");
	// when / then
	await assert.rejects(h.tool("note.md", true), /opener unavailable/);
	await h.command("archive", "--browser note.md");
	assert.equal(h.notifications.at(-1)?.level, "error");
	assert.match(h.notifications.at(-1)!.text, /opener unavailable/);
});

test("Glimpse 시작이 실패하면 같은 미리보기 URL을 브라우저로 요청한다", async (t) => {
	// given
	const h = harness(t);
	writeFileSync(join(h.cwd, "note.md"), "# fallback");
	setGlimpseOpenForTests(() => { throw new Error("native host unavailable"); });
	// when
	const result = await h.tool("note.md");
	const browserUrl = h.opened.find((url) => url.startsWith("http://"))!;
	// then
	assert.equal(result.details.mode, "browser");
	assert.equal((await preview(browserUrl)).document.querySelector("h1")?.textContent, "fallback");
	assert.equal(result.details.path, realpathSync(join(h.cwd, "note.md")));
});
