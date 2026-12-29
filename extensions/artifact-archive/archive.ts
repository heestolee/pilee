import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync, globSync, realpathSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const AGENT_HISTORY_DIR = join(homedir(), "Documents", "agent-history");
const SOURCES_FILE = "sources.json";
const GH_BODY_COMMAND = /\bgh\s+(?:pr|issue)\s+(?:create|edit|comment)\b/;
const SHELL_VALUE = `(?:"[^"]*"|'[^']*'|\\$\\([^)]*\\)|[^\\s;&|"'])+`;
// 첨부 인자는 `A="$A --attach 경로"`처럼 따옴표 안에 있을 수 있어, 닫는 따옴표에서 끝낸다.
const ATTACH_VALUE = `"[^"]*"|'[^']*'|[^\\s;&|"']+`;
const FILE_EXTENSION = "(?:png|jpe?g|gif|webp|mp4|mov|webm|html|pdf)";
const TEMP_PATH = "(?:/private)?/(?:tmp|var/folders)/";

export type ArchivedFile = { file: string; source: string; sha1: string; reason: string; at: string };

const unquote = (value: string) => value.replace(/["']/g, "");

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

function expandHome(value: string): string {
	return value === "~" || value.startsWith("~/") ? join(homedir(), value.slice(1)) : value;
}

/** `$이름`에 들어갈 수 있는 값을 모두 넣는다. 값을 알 수 없는 변수와 자기 자신을 다시 쓰는 변수(`A="$A …"`)는 그대로 남긴다. */
function expandVariables(value: string, variables: Map<string, string[]>): string[] {
	const match = [...value.matchAll(/\$\{?([A-Za-z_]\w*)\}?/g)].find(([, name]) => variables.has(name));
	if (!match) return [value];
	const others = new Map([...variables].filter(([name]) => name !== match[1]));
	return (variables.get(match[1]) ?? []).flatMap((replacement) => expandVariables(value.replaceAll(match[0], () => replacement), others));
}

function readVariables(command: string): Map<string, string[]> {
	const variables = new Map<string, string[]>([["HOME", [homedir()]]]);
	const pattern = new RegExp(`(?:^|[\\s;&|(])(?:for\\s+([A-Za-z_]\\w*)\\s+in\\s+([^;\\n]+)|([A-Za-z_]\\w*)=(${SHELL_VALUE}))`, "g");
	for (const [, loopName, loopValues, name, value] of command.matchAll(pattern)) {
		const values = loopName ? (loopValues.match(new RegExp(SHELL_VALUE, "g")) ?? []) : [value];
		const target = loopName ?? name;
		variables.set(target, values.flatMap((item) => expandVariables(unquote(item), variables)));
	}
	return variables;
}

/** 셸 명령에서 `gh pr|issue … --attach`로 올린 파일. 명령만 보고 경로를 알 수 없는 인자는 `unresolved`에 둔다. */
export function findAttachedFiles(command: string, cwd: string): { files: string[]; unresolved: string[] } {
	const files = new Set<string>();
	const unresolved = new Set<string>();
	if (!GH_BODY_COMMAND.test(command)) return { files: [], unresolved: [] };
	const variables = readVariables(command);
	let directories = [cwd];
	for (const [, directory, attachment] of command.matchAll(new RegExp(`\\bcd\\s+(${SHELL_VALUE})|--attach[=\\s]+(${ATTACH_VALUE})`, "g"))) {
		if (directory) {
			const next = expandVariables(unquote(directory), variables).filter((value) => !value.includes("$"));
			directories = next.flatMap((value) => directories.map((base) => resolve(base, expandHome(value))));
			continue;
		}
		const raw = unquote(attachment);
		const found = expandVariables(raw, variables)
			.filter((value) => !/[$`]/.test(value))
			.map((value) => expandHome(value.replace(/#[^/]*$/, "")))
			.flatMap((value) => directories.map((base) => (isAbsolute(value) ? value : resolve(base, value))))
			.flatMap((value) => (/[*?{[]/.test(value) && !existsSync(value) ? globSync(value) : [value]))
			.filter(isFile);
		if (found.length === 0) unresolved.add(raw);
		for (const file of found) files.add(file);
	}
	return { files: [...files], unresolved: [...unresolved] };
}

/** 답변에 적은 임시 폴더의 사진 · 영상 · 문서. 저장소나 작업 폴더의 파일은 사라지지 않아 찾지 않는다. */
export function findMentionedTempFiles(text: string): string[] {
	const quoted = new RegExp(`\`(${TEMP_PATH}[^\`\\n]+\\.${FILE_EXTENSION})\``, "gi");
	const plain = new RegExp(`(?<![\\w\`/])(${TEMP_PATH}[^\\s\`"'()<>]+\\.${FILE_EXTENSION})(?![\\w])`, "gi");
	const paths = [...text.matchAll(quoted), ...text.matchAll(plain)].map(([, path]) => path);
	return [...new Set(paths)].filter(isFile);
}

/** 같은 날 같은 작업 공간의 파일이 모이는 폴더. 비교 보고서와 같은 이름 규칙을 쓴다. */
export async function resolveArchiveDirectory(cwd: string, now: Date, historyDirectory = AGENT_HISTORY_DIR): Promise<string> {
	const git = (...args: string[]) => run("git", args, { cwd, timeout: 3_000 }).then(({ stdout }) => stdout.trim(), () => "");
	const [root, branch] = await Promise.all([git("rev-parse", "--show-toplevel"), git("branch", "--show-current")]);
	const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
	const workspace = resolve(cwd) === homedir() ? "home" : basename(root || resolve(cwd));
	const ticket = /[A-Z][A-Z0-9]+-\d+/.exec(branch)?.[0];
	return join(historyDirectory, "capture-reports", [date, workspace, ticket, "자동-보관"].filter(Boolean).join("_"));
}

/** 파일을 보관 폴더에 복사한다. 이미 보관한 내용은 건너뛰고, 이름만 같고 내용이 다르면 둘 다 남긴다. */
export async function archiveFiles(
	paths: string[],
	{ directory, reason, now, historyDirectory = AGENT_HISTORY_DIR }: { directory: string; reason: string; now: Date; historyDirectory?: string },
): Promise<string[]> {
	const archiveRoot = existsSync(historyDirectory) ? realpathSync(historyDirectory) : resolve(historyDirectory);
	const sources = paths.map((path) => realpathSync(path)).filter((path) => !path.startsWith(archiveRoot + sep));
	if (sources.length === 0) return [];
	await mkdir(directory, { recursive: true });
	const sourcesPath = join(directory, SOURCES_FILE);
	const records: ArchivedFile[] = existsSync(sourcesPath) ? JSON.parse(await readFile(sourcesPath, "utf8")) : [];
	const added: string[] = [];
	for (const source of sources) {
		const sha1 = createHash("sha1").update(await readFile(source)).digest("hex");
		if (records.some((record) => record.sha1 === sha1)) continue;
		const extension = extname(source);
		const name = basename(source, extension);
		let file = name + extension;
		for (let count = 2; existsSync(join(directory, file)); count += 1) file = `${name}-${count}${extension}`;
		await copyFile(source, join(directory, file), constants.COPYFILE_FICLONE);
		records.push({ file, source, sha1, reason, at: now.toISOString() });
		added.push(file);
	}
	if (added.length > 0) {
		await writeFile(`${sourcesPath}.tmp`, `${JSON.stringify(records, null, 2)}\n`);
		await rename(`${sourcesPath}.tmp`, sourcesPath);
	}
	return added;
}
