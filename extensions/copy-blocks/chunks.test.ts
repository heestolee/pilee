import assert from "node:assert/strict";
import test from "node:test";
import { collectCopyResponses, copySelection, parseCopyDocument } from "./chunks.ts";

test("paragraphs, each list item, tables and code are semantic chunks, not screen rows", () => {
	const source = "첫 문단\n이어지는 문장\n\n- 항목 A\n- 항목 B\n\n| 값 |\n| --- |\n| 1 |\n\n```sh\necho hi\n```\n";
	const doc = parseCopyDocument(source);
	assert.deepEqual(doc.chunks.map((chunk) => chunk.kind), ["paragraph", "list", "list", "table", "code"]);
	assert.equal(doc.chunks[0].text, "첫 문단\n이어지는 문장");
	assert.equal(doc.chunks[4].text, "echo hi");
	assert.equal(doc.chunks[4].codeNumber, 1);
	assert.match(doc.numberedMarkdown, /\[1\]\n\n```sh/);
	assert.equal(doc.source, source);
});

test("long URL, code indentation and trailing spaces are not screen-wrapped or padded", () => {
	const url = "https://example.test/login?state=" + "a".repeat(400);
	const doc = parseCopyDocument(`URL: ${url}\n\n~~~js\n  const x = 1;  \n\n  x++;\n~~~`);
	assert.equal(copySelection(doc, new Set([0]), 1), `URL: ${url}`);
	assert.equal(copySelection(doc, new Set([1]), 0), "  const x = 1;  \n\n  x++;");
});

test("nonadjacent chunks are copied in source order and never include display numbers or fences", () => {
	const doc = parseCopyDocument("앞\n\n중간\n\n```\n뒤\n```");
	assert.equal(copySelection(doc, new Set([2, 0]), 1), "앞\n\n뒤");
	assert.equal(copySelection(doc, new Set(), 1), "중간");
});

test("nested fenced code and literal triple fences inside four-backtick examples keep numbering aligned", () => {
	const doc = parseCopyDocument("- 설명\n\n  ```js\n  let x = 1;\n  ```\n\n> 인용\n>\n> ~~~sh\n> echo ok\n> ~~~\n\n````md\n```sh\necho sample\n```\n````");
	assert.deepEqual(doc.chunks.filter((chunk) => chunk.codeNumber).map((chunk) => chunk.text), ["let x = 1;", "echo ok", "```sh\necho sample\n```"]);
	for (const n of [1, 2, 3]) assert.ok(doc.numberedMarkdown.includes(`[${n}]`));
	const reparsed = parseCopyDocument(doc.numberedMarkdown);
	assert.deepEqual(reparsed.chunks.filter((chunk) => chunk.codeNumber).map((chunk) => chunk.text), doc.chunks.filter((chunk) => chunk.codeNumber).map((chunk) => chunk.text));
});

test("a sibling list item after nested code never becomes part of the displayed code", () => {
	for (const ending of ["", "\n"]) {
		const doc = parseCopyDocument("- a\n\n  ~~~sh\n  echo hi\n  ~~~\n- b" + ending);
		const displayed = parseCopyDocument(doc.numberedMarkdown);
		assert.deepEqual(displayed.chunks.filter((chunk) => chunk.kind === "code").map((chunk) => chunk.text), ["echo hi"]);
		assert.equal(doc.chunks.at(-1)?.text, "- b");
		assert.equal(displayed.chunks.at(-1)?.text, "- b");
		assert.match(doc.numberedMarkdown, /~~~\n- b/);
	}
});

test("task-list checkboxes are displayed and copied once without turning labels into indented code", () => {
	for (const checked of [" ", "x"]) {
		const source = `- [${checked}] run\n\n  ~~~sh\n  echo hi\n  ~~~\n- next`;
		const doc = parseCopyDocument(source);
		const displayed = parseCopyDocument(doc.numberedMarkdown);
		assert.deepEqual(doc.chunks.map((chunk) => chunk.text), [`- [${checked}] run`, "echo hi", "- next"]);
		assert.deepEqual(displayed.chunks.filter((chunk) => chunk.kind === "code").map((chunk) => chunk.text), ["echo hi"]);
		assert.equal((doc.numberedMarkdown.match(/\[[ x]\] run/g) ?? []).length, 1);
		assert.equal(copySelection(doc, new Set([0, 1, 2]), 0), `- [${checked}] run\n\necho hi\n\n- next`);
	}
});

test("unfinished stream fence still exposes the actual code without manufacturing a closing fence", () => {
	const doc = parseCopyDocument("```sh\necho partial");
	assert.equal(doc.chunks[0].text, "echo partial");
	assert.equal(doc.numberedMarkdown, "[1]\n\n```sh\necho partial");
});

test("empty code, meaningful trailing blank code lines, and multiline content boundaries preserve numbers", () => {
	const empty = parseCopyDocument("```\n```\n\n~~~\nx\n\n~~~");
	assert.deepEqual(empty.chunks.map((chunk) => [chunk.codeNumber, chunk.text]), [[1, ""], [2, "x\n"]]);
	const entries = [{ type: "message", id: "a", message: { role: "assistant", content: [{ type: "text", text: "```\na\n```" }, { type: "text", text: "```\nb\n```" }] } }];
	const responses = collectCopyResponses(entries);
	assert.equal(responses.length, 2);
	assert.ok(responses.every((response) => parseCopyDocument(response.text).chunks[0].codeNumber === 1));
});

test("branch source excludes thinking, tool output and custom status; restored text stays unchanged", () => {
	const entries = [
		{ type: "message", id: "a", message: { role: "assistant", content: [{ type: "thinking", thinking: "비공개" }, { type: "text", text: "답변" }] } },
		{ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "도구" }] } },
		{ type: "custom_message", message: { role: "assistant", content: [{ type: "text", text: "상태" }] } },
		{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "read" }] } },
	];
	const before = JSON.stringify(entries);
	assert.deepEqual(collectCopyResponses(entries), [{ id: "a:0", text: "답변" }]);
	assert.equal(JSON.stringify(entries), before);
});
