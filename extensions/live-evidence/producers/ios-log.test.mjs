import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFirebaseIosFormatter, createRawIosFormatter } from './ios-log.mjs';

const head = (time, code, message) => `2026-01-01 ${time}.100 Db App[1:2] [com.google.firebase.analytics:[FirebaseAnalytics]] 13.1.1 - [FirebaseAnalytics][${code}] ${message}`;
const FIXTURE = [
  head('10:00:00', 'I-ACS023087', 'User property set. Name, value: user_id (_id), 42'),
  head('10:00:00', 'I-ACS023087', 'User property set. Name, value: member_level, gold'),
  head('10:00:00', 'I-ACS023087', 'User property set. Name, value: lifetime_user_engagement (_lte), 999'),
  head('10:00:01', 'I-ACS023051', 'Logging event: origin, name, params: auto, user_engagement (_e), {'),
  '    ga_screen (_sn) = sign_in;',
  '}',
  head('10:00:01', 'I-ACS023051', 'Logging event: origin, name, params: app, screen_view (_vs), {'),
  '    ga_event_origin (_o) = app;',
  '    ga_screen (_sn) = home;',
  '    ga_screen_class (_sc) = home;',
  '}',
  head('10:00:01', 'I-ACS023073', 'Debug mode is enabled. Marking event as debug and real-time. Event name, parameters: screen_view (_vs), {'),
  '    ga_screen (_sn) = home;',
  '}',
  head('10:00:02', 'I-ACS023051', 'Logging event: origin, name, params: app, purchase_click, {'),
  '    item = 1;',
  head('10:00:03', 'I-ACS023044', 'Successful upload. Got network response. Code, size: 204, 0'),
  head('10:00:04', 'I-ACS023078', 'User property removed. Name: user_id (_id)'),
  head('10:00:04', 'I-ACS023078', 'User property removed. Name: last_advertising_id_reset (_lair)'),
  head('10:00:05', 'I-ACS023044', 'Upload failed. Got network response. Code, size: 500, 0'),
];

test('Firebase iOS 원본 줄을 화면 이름·앱 이벤트·사용자 속성·업로드 응답 표시 줄로 바꾸고 SDK 내부 값은 뺀다', () => {
  const formatter = createFirebaseIosFormatter();
  const lines = FIXTURE.flatMap((line) => formatter.push(line)).concat(formatter.flush());
  assert.deepEqual(lines, [
    { time: '10:00:00', label: '사용자 속성 설정', text: 'user_id = 42' },
    { time: '10:00:00', label: '사용자 속성 설정', text: 'member_level = gold' },
    { time: '10:00:01', label: 'screen_view', text: '→ home', tone: 'highlight' },
    { time: '10:00:02', label: '이벤트', text: 'purchase_click', tone: 'highlight' },
    { time: '10:00:03', text: 'Google Analytics 업로드 완료 (HTTP 204)', tone: 'muted' },
    { time: '10:00:04', label: '사용자 속성 삭제', text: 'user_id' },
    { time: '10:00:05', text: 'Google Analytics 업로드 실패 응답 (HTTP 500)', tone: 'error' },
  ]);
});

test('predicate 원본 줄은 시각·분류·내용으로 나누고 오류 줄은 강조하며 여러 줄 메시지는 이어 붙인다', () => {
  const formatter = createRawIosFormatter();
  const lines = [
    'Filtering the log data using "subsystem == \\"com.example.net\\""',
    'Timestamp               Ty Process[PID:TID]',
    '2026-01-01 10:00:00.100 Df App[1:2a] [com.example.net:http] GET /graphql 200 (120ms)',
    '2026-01-01 10:00:01.200 E  App[1:2b] [com.example.net:http] POST /graphql 500',
    '    {"errors": 1}',
    '2026-01-01 10:00:02.300 I  App[1:2c] plain message without subsystem',
    '',
  ].flatMap((line) => formatter.push(line));
  assert.deepEqual(lines, [
    { time: '10:00:00', label: 'http', text: 'GET /graphql 200 (120ms)' },
    { time: '10:00:01', label: 'http', text: 'POST /graphql 500', tone: 'error' },
    { text: '    {"errors": 1}' },
    { time: '10:00:02', label: 'App', text: 'plain message without subsystem' },
  ]);
  const nested = createRawIosFormatter().push(FIXTURE[0]);
  assert.equal(nested[0].label, 'FirebaseAnalytics');
  assert.match(nested[0].text, /^13\.1\.1 - \[FirebaseAnalytics\]\[I-ACS023087\] User property set/);
});

test('가짜 xcrun으로 화면 교체·표시 줄 기록·SIGTERM 정리를 확인하고 잘못된 인자는 거부한다', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ios-log-producer-'));
  const bin = join(dir, 'bin'), out = join(dir, 'out');
  const script = fileURLToPath(new URL('./ios-log.mjs', import.meta.url));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOZkAAAAASUVORK5CYII=', 'base64');
  try {
    await writeFile(join(dir, 'fixture.png'), png);
    await writeFile(join(dir, 'fixture.log'), `${FIXTURE.slice(6, 11).join('\n')}\n`);
    await (await import('node:fs/promises')).mkdir(bin);
    await writeFile(join(bin, 'xcrun'), `#!/bin/bash
echo "$*" >> "${dir}/calls.txt"
if [ "$1 $2" = "simctl io" ]; then cp "${dir}/fixture.png" "\${@: -1}"; exit 0; fi
if [ "$1 $2" = "simctl spawn" ]; then echo $$ > "${dir}/stream.pid"; printf '%s' "\${@: -1}" > "${dir}/predicate.txt"; cat "\${FIXTURE_LOG:-${dir}/fixture.log}"; exec sleep 60; fi
exit 9
`);
    await chmod(join(bin, 'xcrun'), 0o755);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    const bad = spawn(process.execPath, [script, 'ios', '--udid', 'X', '--process', 'App', '--out', out], { env });
    assert.equal(await new Promise((r) => bad.on('exit', r)), 2);
    const injected = spawn(process.execPath, [script, 'ios', '--udid', '00000000-0000-0000-0000-000000000000', '--process', 'App" OR 1', '--out', out], { env });
    assert.equal(await new Promise((r) => injected.on('exit', r)), 2);

    const child = spawn(process.execPath, [script, 'ios', '--udid', '00000000-0000-0000-0000-000000000000', '--process', 'App', '--bundle', 'com.example.app', '--out', out, '--interval', '200'], { env });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    const deadline = Date.now() + 8000;
    let status;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      try { status = JSON.parse(await readFile(join(out, 'status.json'), 'utf8')); } catch { continue; }
      if (status.screenshots >= 2 && status.displayLines >= 2) break;
    }
    assert.ok(status.screenshots >= 2, JSON.stringify(status));
    const ready = JSON.parse(stdout.split('\n')[0]);
    assert.equal(ready.liveEvidence.imagePath, join(out, 'screen.png'));
    assert.match(ready.liveEvidence.source, /process == "App" AND subsystem == "com.google.firebase.analytics"/);
    child.kill('SIGTERM');
    assert.equal(await new Promise((r) => child.on('exit', r)), 0);
    const finalStatus = JSON.parse(await readFile(join(out, 'status.json'), 'utf8'));
    assert.equal(finalStatus.state, 'stopped');
    assert.deepEqual(await readFile(join(out, 'screen.png')), png);
    const display = (await readFile(join(out, 'display.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(display[0].label, '수집 시작');
    assert.deepEqual(display[1], { time: '10:00:01', label: 'screen_view', text: '→ home', tone: 'highlight' });
    assert.ok((await readdir(out)).every((name) => !name.includes('tmp')));
    for (const name of ['display.jsonl', 'raw.log', 'status.json']) assert.equal((await (await import('node:fs/promises')).stat(join(out, name))).mode & 0o777, 0o600);
    const streamPid = Number(await readFile(join(dir, 'stream.pid'), 'utf8'));
    assert.throws(() => process.kill(streamPid, 0));
    const calls = await readFile(join(dir, 'calls.txt'), 'utf8');
    assert.ok(calls.split('\n').filter(Boolean).every((call) => /^simctl (io \S+ screenshot|spawn \S+ log stream)/.test(call)), calls);

    // --predicate를 주면 그 조건을 log stream에 그대로 넘기고 원본 줄 형식으로 표시한다.
    const udid = '00000000-0000-0000-0000-000000000000';
    const run = (args, extraEnv = {}) => spawn(process.execPath, [script, 'ios', '--udid', udid, ...args], { env: { ...env, ...extraEnv } });
    const exitOf = (child) => new Promise((r) => child.on('exit', r));
    assert.equal(await exitOf(run(['--out', out])), 2);
    assert.equal(await exitOf(run(['--predicate', 'subsystem == "a"\nOR 1', '--out', out])), 2);
    assert.equal(await exitOf(run(['--predicate', 'subsystem == "a"', '--format', 'pretty', '--out', out])), 2);
    await writeFile(join(dir, 'network.log'), '2026-01-01 10:00:00.100 Df App[1:2a] [com.example.net:http] GET /graphql 200\n');
    const predicate = 'subsystem == "com.example.net" AND eventMessage CONTAINS[c] "graphql"';
    const netOut = join(dir, 'net');
    const raw = run(['--predicate', predicate, '--bundle', 'com.example.app', '--out', netOut, '--interval', '200'], { FIXTURE_LOG: join(dir, 'network.log') });
    let rawStdout = '';
    raw.stdout.on('data', (chunk) => { rawStdout += chunk; });
    let rawStatus;
    for (const until = Date.now() + 8000; Date.now() < until;) {
      await new Promise((r) => setTimeout(r, 200));
      try { rawStatus = JSON.parse(await readFile(join(netOut, 'status.json'), 'utf8')); } catch { continue; }
      if (rawStatus.displayLines >= 2) break;
    }
    raw.kill('SIGTERM');
    assert.equal(await exitOf(raw), 0);
    assert.equal(await readFile(join(dir, 'predicate.txt'), 'utf8'), predicate);
    const rawReady = JSON.parse(rawStdout.split('\n')[0]).liveEvidence;
    assert.equal(rawReady.heading, 'iOS 실시간 로그 (com.example.app)');
    assert.ok(rawReady.source.endsWith(predicate));
    const rawDisplay = (await readFile(join(netOut, 'display.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rawDisplay[1], { time: '10:00:00', label: 'http', text: 'GET /graphql 200' });
    assert.equal(JSON.parse(await readFile(join(netOut, 'status.json'), 'utf8')).format, 'raw');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
