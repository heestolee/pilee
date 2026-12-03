import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readEvidence, redactLog } from "./evidence.ts";

export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOZkAAAAASUVORK5CYII=", "base64");

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "live-evidence-test-"));
  const image = join(dir, "screen.png");
  const log = join(dir, "events.log");
  await writeFile(image, PNG);
  await writeFile(log, "12:00 screen_view=home\n");
  return { dir, image, log };
}

test("실제 두 파일의 현재 내용·mtime을 읽으며 원본을 바꾸지 않는다", async () => {
  const f = await fixture();
  try {
    const before = await readEvidence(f.image, f.log);
    assert.match(before.image.dataUrl!, /^data:image\/png;base64,/);
    assert.match(before.log.text, /screen_view=home/);
    assert.ok(before.image.modifiedAt);
    await appendFile(f.log, "12:01 screen_view=detail\n");
    const after = await readEvidence(f.image, f.log);
    assert.match(after.log.text, /screen_view=detail/);
    assert.ok(after.log.bytes! > before.log.bytes!);
    assert.equal(await readFile(f.log, "utf8"), "12:00 screen_view=home\n12:01 screen_view=detail\n");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("이메일·인증 header·URL credential·JWT·JSON 비밀번호는 마스킹한다", () => {
  const text = 'email=person@example.test Authorization: Bearer fake_access_token\n' +
    'Cookie: session=fake_cookie; other=fake_second_cookie\n' +
    'https://user:fake_url_password@example.test/path\n' +
    '{"password": "fake password with spaces", "client_secret":"fake_client_secret", "token":"fake_token"}\n' +
    'eyJhbGciOiJub25lIn0.eyJ1c2VyIjoidGVzdCJ9.ZmFrZXNpZ25hdHVyZQ\n';
  const masked = redactLog(text);
  for (const value of ["person@example.test", "fake_access_token", "fake_cookie", "fake_second_cookie", "fake_url_password", "fake password with spaces", "fake_client_secret", "fake_token", "eyJhbGci"]) assert.ok(!masked.includes(value), value);
  assert.match(masked, /마스킹/);
  assert.equal(redactLog("screen_view=home user_id=123 partner_level=partner"), "screen_view=home user_id=123 partner_level=partner");
});

test("쓰는 중인 로그 줄은 숨기고 개행 후에 마스킹하여 공개한다", async () => {
  const f = await fixture();
  try {
    await appendFile(f.log, "password=split_");
    const pending = await readEvidence(f.image, f.log);
    assert.equal(pending.log.pendingLine, true);
    assert.ok(!pending.log.text.includes("split_"));
    await appendFile(f.log, "secret\n");
    const complete = await readEvidence(f.image, f.log);
    assert.ok(!complete.log.text.includes("split_secret"));
    assert.equal(complete.log.redacted, true);
    assert.equal(complete.log.pendingLine, false);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("JSON 표시 줄은 시각·라벨·강조를 유지하고 필드별로 마스킹한다", async () => {
  const f = await fixture();
  try {
    await writeFile(f.log, [
      JSON.stringify({ time: "21:19:28", label: "사용자 속성 설정", text: "user_id = 1375987" }),
      JSON.stringify({ time: "21:19:28", label: "screen_view", text: "→ home", tone: "highlight" }),
      JSON.stringify({ time: "21:19:29", text: "Authorization: Bearer fake_access_token", tone: "unknown" }),
      '{"broken json',
      "plain person@example.test",
    ].join("\n") + "\n");
    const frame = await readEvidence(f.image, f.log);
    assert.deepEqual(frame.log.lines[0], { time: "21:19:28", label: "사용자 속성 설정", text: "user_id = 1375987", tone: undefined });
    assert.equal(frame.log.lines[1].tone, "highlight");
    assert.equal(frame.log.lines[2].tone, undefined);
    assert.ok(!JSON.stringify(frame.log).includes("fake_access_token"));
    assert.ok(!JSON.stringify(frame.log).includes("person@example.test"));
    assert.equal(frame.log.lines[3].text, '{"broken json');
    assert.equal(frame.log.redacted, true);
    assert.match(frame.log.text.split("\n")[1], /^21:19:28  screen_view  → home$/);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("64KB·200줄 범위와 파일 교체·삭제를 정직하게 드러낸다", async () => {
  const f = await fixture();
  try {
    await writeFile(f.log, "prefix\n" + "x".repeat(70_000) + "\n" + Array.from({ length: 230 }, (_, i) => `event ${i}`).join("\n") + "\n");
    const tail = await readEvidence(f.image, f.log);
    assert.equal(tail.log.truncated, true);
    assert.equal(tail.log.text.split("\n").length, 200);
    assert.match(tail.log.text, /event 229$/);
    await writeFile(f.log, "rotated\n");
    assert.equal((await readEvidence(f.image, f.log)).log.text, "rotated");
    await writeFile(f.image, "not a PNG");
    const invalid = await readEvidence(f.image, f.log);
    assert.ok(invalid.image.error);
    assert.equal(invalid.image.dataUrl, undefined);
    await rm(f.log);
    assert.ok((await readEvidence(f.image, f.log)).log.error);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});
