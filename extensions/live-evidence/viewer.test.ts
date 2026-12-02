import assert from "node:assert/strict";
import { mkdtemp, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { get } from "node:http";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { test } from "node:test";
import { buildEvidencePage, startEvidenceViewer } from "./viewer.ts";
import { readEvidence } from "./evidence.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOZkAAAAASUVORK5CYII=", "base64");

test("loopback viewer가 실제 파일 갱신을 읽고 선택하지 않은 경로는 제공하지 않는다", async () => {
  const dir = await mkdtemp(join(tmpdir(), "live-viewer-test-"));
  const image = join(dir, "screen.png"), log = join(dir, "events.log");
  await writeFile(image, PNG);
  await writeFile(log, "first\n");
  const viewer = await startEvidenceViewer(image, log, "독립 fixture");
  try {
    const stateUrl = `${viewer.url}state`;
    const first = await (await fetch(stateUrl)).json();
    assert.equal(first.log.text, "first");
    await appendFile(log, "second person@example.test\n");
    const updated = await (await fetch(stateUrl)).json();
    assert.match(updated.log.text, /second \[이메일 마스킹\]/);
    assert.ok(updated.observedAt >= first.observedAt);
    const base = new URL(viewer.url).origin;
    assert.equal((await fetch(`${base}/`)).status, 404);
    assert.equal((await fetch(`${viewer.url}../../etc/passwd`)).status, 404);
    assert.equal((await fetch(stateUrl, { method: "POST" })).status, 405);
    const foreignHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      get(stateUrl, { headers: { Host: "external.example" } }, (response) => { response.resume(); resolve(response.statusCode); }).on("error", reject);
    });
    assert.equal(foreignHostStatus, 403);
    const response = await fetch(viewer.url);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(await response.text(), /같은 시각 생성이나 인과관계는 자동 보장하지 않습니다/);
  } finally { await viewer.close(); await viewer.close(); await rm(dir, { recursive: true, force: true }); }
  await assert.rejects(fetch(viewer.url));
});

test("고정 HTML은 자체 완결이며 로그·제목의 HTML/JS 삽입과 외부 로딩을 막는다", async () => {
  const dir = await mkdtemp(join(tmpdir(), "live-page-test-"));
  try {
    const image = join(dir, "screen.png"), log = join(dir, "events.log");
    await writeFile(image, PNG);
    await writeFile(log, '</script><script>steal()</script> person@example.test\n');
    const frame = await readEvidence(image, log);
    const html = buildEvidencePage('<img src=x onerror="steal()">', frame);
    assert.equal(html.match(/<script>/g)?.length, 1);
    assert.equal(html.match(/<\/script>/g)?.length, 1);
    assert.ok(!html.includes("person@example.test"));
    assert.ok(!html.includes('<img src=x onerror="steal()">'));
    assert.match(html, /const live=false/);
    assert.match(html, /data:image\/png;base64,/);
    const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
    assert.doesNotThrow(() => new Function(script));
    assert.match(html, /표시 전/);
    assert.match(html, /자유 형식 개인정보는 자동 제거하지/);
    const messages: unknown[] = [];
    const nodes = new Map<string, any>();
    const node = (id: string) => {
      if (!nodes.has(id)) nodes.set(id, { textContent: "", style: {}, classList: { toggle() {} }, scrollTop: 0, clientHeight: 100, scrollHeight: 100, removeAttribute() {}, decode: async () => {} });
      return nodes.get(id);
    };
    // 실제 숨김 WebView처럼 animation frame을 제공하지 않아도 PNG 준비 신호가 와야 한다.
    await runInNewContext(script.replace("render(initial);prepared();", "render(initial);") + ";prepared()", {
      document: { getElementById: node, fonts: { ready: Promise.resolve() }, documentElement: { scrollWidth: 1100, scrollHeight: 800 } },
      window: { glimpse: { send: (message: unknown) => messages.push(message) }, addEventListener() {} },
      setTimeout: (callback: () => void) => queueMicrotask(callback),
    });
    assert.equal((messages[0] as { type: string }).type, "tft-visual-ready");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
