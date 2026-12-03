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
  const viewer = await startEvidenceViewer(image, log, { title: "독립 fixture" });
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
    const page = await response.text();
    assert.match(page, /const live=true/);
    assert.match(page, /<span class="key">원본:<\/span><span>events\.log \(파일\)<\/span>/);
  } finally { await viewer.close(); await viewer.close(); await rm(dir, { recursive: true, force: true }); }
  await assert.rejects(fetch(viewer.url));
});

function fakeDom() {
  const nodes = new Map<string, any>();
  const element = (tag = "div"): any => ({
    tag, className: "", textContent: "", style: {}, children: [] as any[], scrollTop: 0, clientHeight: 100, scrollHeight: 400,
    classList: { add(this: any, name: string) {}, toggle() {} },
    append(...items: any[]) { this.children.push(...items); },
    replaceChildren(...items: any[]) { this.children = items; },
    removeAttribute() {}, decode: async () => {},
  });
  const document = {
    getElementById: (id: string) => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); },
    createElement: (tag: string) => { const e = element(tag); e.classList = { add: (name: string) => { e.className += ` ${name}`; }, toggle() {} }; return e; },
    querySelector: () => element(),
    fonts: { ready: Promise.resolve() }, documentElement: { scrollWidth: 1450, scrollHeight: 904 },
  };
  return { document, nodes };
}

test("고정 HTML은 자체 완결이며 로그·머리말의 HTML/JS 삽입을 막고 터미널 줄을 그린다", async () => {
  const dir = await mkdtemp(join(tmpdir(), "live-page-test-"));
  try {
    const image = join(dir, "screen.png"), log = join(dir, "events.log");
    await writeFile(image, PNG);
    await writeFile(log, [
      JSON.stringify({ time: "21:19:28", label: "사용자 속성 설정", text: "user_id = 1375987" }),
      JSON.stringify({ time: "21:19:28", label: "screen_view", text: "→ home", tone: "highlight" }),
      JSON.stringify({ time: "21:19:29", text: "Google Analytics 업로드 완료 (HTTP 204)", tone: "muted" }),
      '</script><script>steal()</script> person@example.test',
    ].join("\n") + "\n");
    const frame = await readEvidence(image, log);
    const html = buildEvidencePage({ title: '<img src=x onerror="steal()">', heading: "앱 iOS 실시간 로그", source: "log stream --predicate <x>", filter: "screen_view만" }, frame, "record");
    assert.equal(html.match(/<script>/g)?.length, 1);
    assert.equal(html.match(/<\/script>/g)?.length, 1);
    assert.ok(!html.includes("person@example.test"));
    assert.ok(!html.includes('<img src=x onerror="steal()">'));
    assert.match(html, /log stream --predicate &lt;x&gt;/);
    assert.match(html, /● 녹화/);
    assert.match(html, /const live=false/);
    assert.match(html, /data:image\/png;base64,/);
    const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
    assert.doesNotThrow(() => new Function(script));
    const messages: unknown[] = [];
    const { document, nodes } = fakeDom();
    // 실제 숨김 WebView처럼 animation frame을 제공하지 않아도 PNG 준비 신호가 와야 한다.
    await runInNewContext(script.replace("render(initial);prepared();", "render(initial);") + ";prepared()", {
      document,
      window: { glimpse: { send: (message: unknown) => messages.push(message) }, addEventListener() {} },
      setTimeout: (callback: () => void) => queueMicrotask(callback),
    });
    assert.equal((messages[0] as { type: string }).type, "tft-visual-ready");
    const rows = nodes.get("rows").children;
    assert.deepEqual(rows.slice(0, 3).map((c: any) => c.textContent), ["21:19:28", "사용자 속성 설정", "user_id = 1375987"]);
    assert.equal(rows[2].className, "text normal");
    assert.equal(rows[4].className, "label highlight");
    assert.equal(rows[5].className, "text highlight");
    // 강조색은 칸 자신의 class로 걸어야 한다(부모 기준 선택자는 적용되지 않았다).
    assert.match(html, /\.label\.highlight,\.text\.highlight\{color:#d8e46c\}/);
    assert.equal(rows[7].className, "text wide muted");
    assert.match(rows[8].className, /plain/);
    assert.equal(rows[8].textContent, "</script><script>steal()</script> [이메일 마스킹]");
    assert.equal(nodes.get("logs").scrollTop, 400);
    const status = nodes.get("status").children.map((c: any) => c.textContent);
    assert.ok(status.some((t: string) => t.startsWith("화면 갱신 ")) && status.some((t: string) => t.startsWith("로그 갱신 ")));
    assert.ok(status.includes("알려진 민감값 가림"));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
