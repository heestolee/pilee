#!/usr/bin/env node
// iOS Simulator 화면 PNG와 log stream 출력을 live_evidence가 읽는 파일로 계속 갱신하는 producer.
// 기본은 Firebase Analytics 정리 표시이고, --predicate로 다른 로그(네트워크·콘솔·오류 등)를 걸러 원본 줄 그대로 보여 준다.
// 기기에서는 screenshot과 log stream만 실행하고 앱 조작·데이터 변경은 하지 않는다.
import { spawn, execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const HEADER = /^\d{4}-\d\d-\d\d (\d\d:\d\d:\d\d)\.\d+\s.*?\[(I-ACS\d+)\]\s+(.*)$/;

// 사용자가 앱에서 설정한 값만 보여 준다. SDK 내부 속성은 괄호 안 별칭이 붙는다(user_id만 예외).
const visibleProperty = (alias) => !alias || alias === '_id';

export function createFirebaseIosFormatter() {
  let block = null;
  const finish = () => {
    const current = block;
    block = null;
    if (!current || current.origin !== 'app') return [];
    if (current.name === 'screen_view') return [{ time: current.time, label: 'screen_view', text: `→ ${current.screen ?? '(화면 이름 없음)'}`, tone: 'highlight' }];
    return [{ time: current.time, label: '이벤트', text: current.name, tone: 'highlight' }];
  };
  return {
    push(line) {
      const header = HEADER.exec(line);
      if (!header) {
        if (!block) return [];
        if (line.trim() === '}') return finish();
        const screen = /^\s*ga_screen \(_sn\) = (.*);\s*$/.exec(line);
        if (screen) block.screen = screen[1].replace(/^"|"$/g, '');
        return [];
      }
      const out = finish();
      const [, time, code, message] = header;
      const event = /Logging event: origin, name, params: (\w+), (\w+)/.exec(message);
      if (code === 'I-ACS023051' && event) {
        block = { time, origin: event[1], name: event[2] };
        if (!message.trimEnd().endsWith('{')) out.push(...finish());
        return out;
      }
      const set = /User property set\. Name, value: (\S+?)(?: \((_\w+)\))?, (.*)$/.exec(message);
      if (set && visibleProperty(set[2])) out.push({ time, label: '사용자 속성 설정', text: `${set[1]} = ${set[3]}` });
      const removed = /User property removed\. Name: (\S+?)(?: \((_\w+)\))?\s*$/.exec(message);
      if (removed && visibleProperty(removed[2])) out.push({ time, label: '사용자 속성 삭제', text: removed[1] });
      const upload = /upload.*Code, size: (\d+),/i.exec(message);
      if (upload) {
        const ok = upload[1].startsWith('2');
        out.push({ time, text: `Google Analytics ${ok ? '업로드 완료' : '업로드 실패 응답'} (HTTP ${upload[1]})`, tone: ok ? 'muted' : 'error' });
      }
      return out;
    },
    flush: finish,
  };
}

const COMPACT = /^\d{4}-\d\d-\d\d (\d\d:\d\d:\d\d)\.\d+\s+(\S+)\s+(\S+?)\[\d+:[0-9a-f]+\]\s+(.*)$/;

// --style compact 줄을 시각·분류·내용으로만 나눈다. 분류는 [subsystem:category]의 category, 없으면 프로세스 이름이다.
export function createRawIosFormatter() {
  return {
    push(line) {
      const trimmed = line.trimEnd();
      if (!trimmed.trim() || trimmed.startsWith('Filtering the log data') || /^Timestamp\s+Ty\s/.test(trimmed)) return [];
      const header = COMPACT.exec(trimmed);
      if (!header) return [{ text: trimmed }];
      const [, time, type, processName, rest] = header;
      let label = processName;
      let text = rest;
      if (rest.startsWith('[')) {
        let depth = 0;
        for (let i = 0; i < rest.length; i += 1) {
          if (rest[i] === '[') depth += 1;
          if (rest[i] === ']' && --depth === 0) {
            const scope = rest.slice(1, i);
            const category = scope.includes(':') ? scope.slice(scope.indexOf(':') + 1) : scope;
            label = category.replace(/^\[|\]$/g, '') || processName;
            text = rest.slice(i + 1).trimStart();
            break;
          }
        }
      }
      return [{ time, label, text, ...(/^[EF]/.test(type) ? { tone: 'error' } : {}) }];
    },
    flush: () => [],
  };
}

function parseArgs(argv) {
  const [platform, ...rest] = argv;
  const options = { platform, interval: 500 };
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]?.replace(/^--/, '');
    if (!['udid', 'process', 'out', 'interval', 'bundle', 'predicate', 'format'].includes(key) || rest[i + 1] === undefined) throw new Error(`알 수 없는 인자: ${rest[i]}`);
    options[key] = key === 'interval' ? Number(rest[i + 1]) : rest[i + 1];
  }
  if (platform !== 'ios') throw new Error('현재는 ios만 지원합니다: ios-log.mjs ios --udid <UDID> (--process <앱 프로세스> | --predicate <log predicate>) --out <폴더>');
  if (!/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(options.udid ?? '')) throw new Error('--udid에 Simulator UDID가 필요합니다.');
  if (options.predicate !== undefined && (!options.predicate.trim() || options.predicate.length > 2000 || /[\x00-\x1f]/.test(options.predicate))) {
    throw new Error('--predicate는 2000자 이하의 한 줄 log predicate여야 합니다. 예: subsystem == "com.example" AND eventMessage CONTAINS "GET"');
  }
  // 기본 Firebase predicate에 그대로 들어가므로 따옴표·연산자가 들어갈 수 없는 이름만 받는다.
  if (options.predicate === undefined && options.process === undefined) throw new Error('--process(기본 Firebase 필터) 또는 --predicate가 필요합니다.');
  if (options.process !== undefined && !/^[\w.-]+$/.test(options.process)) throw new Error('--process는 영문·숫자·._-만 받습니다.');
  options.format ??= options.predicate === undefined ? 'firebase' : 'raw';
  if (!['firebase', 'raw'].includes(options.format)) throw new Error('--format은 firebase 또는 raw입니다.');
  if (!options.out) throw new Error('--out에 출력 폴더가 필요합니다.');
  if (!(options.interval >= 200)) throw new Error('--interval은 200ms 이상이어야 합니다.');
  return options;
}

const runQuiet = (command, args) => new Promise((resolvePromise, reject) => {
  execFile(command, args, { timeout: 15_000 }, (error, _stdout, stderr) => (error ? reject(new Error(String(stderr || error.message).trim())) : resolvePromise()));
});

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const out = resolve(options.out);
  await mkdir(out, { recursive: true, mode: 0o700 });
  const files = { image: join(out, 'screen.png'), log: join(out, 'display.jsonl'), raw: join(out, 'raw.log'), status: join(out, 'status.json') };
  const predicate = options.predicate ?? `process == "${options.process}" AND subsystem == "com.google.firebase.analytics"`;
  const firebase = options.format === 'firebase';
  const appName = options.bundle ?? options.process ?? 'iOS Simulator';
  const status = {
    state: 'running', pid: process.pid, platform: 'ios', udid: options.udid, process: options.process, predicate, format: options.format,
    startedAt: new Date().toISOString(), updatedAt: null, screenshots: 0, lastScreenshotAt: null, displayLines: 0, lastDisplayAt: null, rawLines: 0, errors: [],
    files,
    liveEvidence: {
      imagePath: files.image, logPath: files.log,
      title: firebase ? `${options.process ?? 'iOS'} 실시간 Firebase Analytics 로그` : `${options.process ?? 'iOS'} 실시간 로그`,
      heading: firebase ? `iOS 실시간 GA 로그 (${appName})` : `iOS 실시간 로그 (${appName})`,
      source: `xcrun simctl spawn <기기> log stream --level debug --style compact\n${predicate}`,
      filter: firebase ? 'screen_view 화면 이름, 앱 이벤트, 사용자 속성 설정·삭제, 업로드 응답만' : 'predicate에 맞는 줄 전체(시각·분류·내용으로만 나눔)',
    },
  };
  const writeStatus = async () => {
    status.updatedAt = new Date().toISOString();
    const tmp = `${files.status}.tmp`;
    await writeFile(tmp, JSON.stringify(status, null, 2), { mode: 0o600 });
    await rename(tmp, files.status);
  };
  const noteError = (message) => { status.errors = [...status.errors, `${new Date().toISOString()} ${message}`].slice(-10); };

  const display = createWriteStream(files.log, { flags: 'w', mode: 0o600 });
  const raw = createWriteStream(files.raw, { flags: 'w', mode: 0o600 });
  const emit = (line) => {
    display.write(`${JSON.stringify(line)}\n`);
    status.displayLines += 1;
    status.lastDisplayAt = new Date().toISOString();
  };
  const clock = () => new Date().toTimeString().slice(0, 8);
  emit({ time: clock(), label: '수집 시작', text: `log stream (${options.process ?? 'predicate'})`, tone: 'muted' });

  const formatter = firebase ? createFirebaseIosFormatter() : createRawIosFormatter();
  const stream = spawn('xcrun', ['simctl', 'spawn', options.udid, 'log', 'stream', '--level', 'debug', '--style', 'compact', '--predicate', predicate], { stdio: ['ignore', 'pipe', 'pipe'] });
  createInterface({ input: stream.stdout }).on('line', (line) => {
    raw.write(`${line}\n`);
    status.rawLines += 1;
    for (const item of formatter.push(line)) emit(item);
  });
  stream.stderr.on('data', (chunk) => noteError(`log stream: ${String(chunk).trim().slice(0, 300)}`));

  let running = true;
  let exitCode = 0;
  const loop = (async () => {
    const tmp = join(out, '.screen.tmp.png');
    while (running) {
      const started = Date.now();
      try {
        await runQuiet('xcrun', ['simctl', 'io', options.udid, 'screenshot', '--type=png', tmp]);
        await rename(tmp, files.image);
        status.screenshots += 1;
        status.lastScreenshotAt = new Date().toISOString();
      } catch (error) {
        noteError(`screenshot: ${error.message.slice(0, 300)}`);
      }
      await new Promise((r) => setTimeout(r, Math.max(0, options.interval - (Date.now() - started))));
    }
    await rm(tmp, { force: true });
  })();
  const heartbeat = setInterval(() => { void writeStatus().catch(() => {}); }, 1000);
  await writeStatus();
  process.stdout.write(`${JSON.stringify({ state: 'running', pid: process.pid, status: files.status, liveEvidence: status.liveEvidence })}\n`);

  let stopping;
  const stop = (reason, code) => {
    if (stopping) return stopping;
    exitCode = code;
    stopping = (async () => {
      running = false;
      clearInterval(heartbeat);
      if (stream.exitCode === null) stream.kill('SIGTERM');
      await loop;
      for (const item of formatter.flush()) emit(item);
      await Promise.all([new Promise((r) => display.end(r)), new Promise((r) => raw.end(r))]);
      status.state = code === 0 ? 'stopped' : 'failed';
      status.stopReason = reason;
      await writeStatus();
      process.exit(exitCode);
    })();
    return stopping;
  };
  process.on('SIGTERM', () => void stop('SIGTERM', 0));
  process.on('SIGINT', () => void stop('SIGINT', 0));
  stream.on('exit', (code, signal) => {
    if (!running) return;
    noteError(`log stream이 종료됨 (code ${code}, signal ${signal})`);
    void stop('log stream 종료', 1);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exit(2); });
}
