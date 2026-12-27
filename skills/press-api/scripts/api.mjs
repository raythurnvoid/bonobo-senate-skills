#!/usr/bin/env node
// Usage: node api.mjs <command> [options]. Run "node api.mjs help" for the list.
// Small Bonobo Senate public API client for agents and people on a PC. Node 22 or newer, no dependencies.
// Read references/setup.md in this skill folder before using it.
//
// Exit codes: 0 ok, 1 a request failed or a copy was incomplete, 2 usage error, 3 cannot reach the API or lost its answer, 4 no API key is set up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Messages name the script by its full path, so the user can run them from any folder.
const SCRIPT = `node "${fileURLToPath(import.meta.url)}"`;

// Keep this equal to metadata.version in ../SKILL.md, so a user can tell whether a copy is current.
// The skill test in the Bonobo Senate repo checks that the two match.
const VERSION = "1.14.0";

const USAGE = `Usage: node api.mjs <command> [options]. Workspace paths start with /. Skill version ${VERSION}.

Key:
  login --origin <api origin>     Read the key from stdin (a pipe or a hidden prompt), check it, save it.
  status                          Check the saved key. Prints the organization, workspace, and scopes,
                                  and the skill version the API serves (servedVersion).
  logout                          Delete the saved key file.

Files:
  ls [folder] [--recursive] [--all] [--cursor <c>]
                                  List a folder. --all follows every page.
  search <words> [--folder <path>]
                                  Find words inside saved files. Example: search "release date" --folder /notes
  stat <path>... [--expect found|missing|denied]
                                  Say for each path: found (with its details), missing, or denied.
                                  Exit 0 when every path has the --expect status (default found), else 1.
  read <path> [--to <file>]       Write the saved bytes of a file to stdout, or to --to, following every page.
                                  Then print { path, contentType, revision, size, isLatest }: on stdout with
                                  --to, on stderr without. In PowerShell, use --to: before 7.4, > breaks bytes.
  download <folder> --to <dir> [--resume]
                                  Copy the folder contents. Keep existing local files and record failures.
  download-status --to <dir>      Show the last download checkpoint. Works offline.
  sync <folder or file> --to <local path> [--two-way] [--yes] [--exclude <name>]... [--device <name>]
                                  Run once. Repeat to pick up more changes. Only --two-way sends your changes.
                                  For one file, use sync /notes/a.md --to ./a.md --two-way. Choose an unused path.
                                  Only this file syncs. A conflict keeps your edit in <local path>.bonobo-sync/safety.
                                  In a folder a conflict can also get a new name with --device in it.
                                  Removing the selected local file or folder stops sync. Its online copy stays.
                                  Keep the .bonobo-sync folder. To start over, rename it and use a new local copy.
                                  Stop scheduled runs and let sync finish before removing a whole folder.
                                  --exclude skips a name, for example *.log. Both options are remembered. New
                                  --exclude names replace the old ones, and --exclude "" clears them.
                                  These names are always skipped, in both directions. The report names only those in the
                                  workspace: claude.md, claude.local.md, .claude, .git, node_modules, desktop.ini,
                                  thumbs.db, .ds_store, ~$*, .~lock.*, *.tmp, *.swp, *.part and *.crdownload.
                                  When you cannot open the workspace folder any more, sync only says so. If that is
                                  still so 15 minutes later, the next sync deletes the unchanged copies. Files that
                                  you changed or made go to <dir>.bonobo-sync/safety. Files with an --exclude
                                  name stay.
                                  Inside a folder --two-way sends new files, edits, renames, moves and deletes.
                                  Use it on the first sync into an empty folder or a new file. The mode stays set.
                                  It needs a personal key with
                                  files:write, and a workspace of your personal organization.
                                  A delete needs the original ID and saved file revision. A changed target stays.
                                  Deleting contents sends them to Trash, even the last file. Known children go
                                  first, then empty folders. New or changed files can bring their folder back.
                                  If an older sync cannot tell which files you made, keep the folder and its state.
                                  Sync to a new empty folder. Compare contents and recover only work you know is yours.
                                  It sends only while no other person can open the workspace. One public link, one
                                  restricted folder, or one folder that is shared on its own, also with a plugin, stops
                                  all sends. Then the report says why, and your changes wait in <dir>. Downloads go on,
                                  except for files that you renamed or moved there.
                                  A restricted folder in the Trash also stops sending. Restore it and open it for
                                  everyone, or delete it for ever. Restoring is safer: nobody can undo a delete for ever.
                                  Private uploads check sharing again before publishing. Plugins and service accounts
                                  with workspace access can still read saved files. If you delete a restricted folder
                                  for ever while a changed copy of its file still waits here, the
                                  copy can go into an open folder, and a plugin with the whole workspace can read it.
                                  Text files are .md .txt .log .html .htm .json .jsonc .yaml .yml .toml .ini .csv .tsv
                                  .css .js .cjs .mjs .jsx .ts .tsx .sh .sql. Every other file, for example a PDF, an
                                  image, .py or .xml, is sent one time, when it is new. Its later changes are not sent.
                                  It needs a plan with uploads.
                                  Also not sent: an empty file, a text over 900,000 bytes or not in UTF-8, and a name
                                  that the workspace does not take. The report names each one.
                                  A file that you move into a skipped folder counts as deleted: in the cloud it goes to
                                  the Trash.
                                  Hard links are names for the same file on disk. If you rename several at once and
                                  sync cannot tell them apart, put the original names back and sync one rename at a time.
                                  A large Move or Trash job can finish after sync exits. The next sync picks up its result.
                                  If one missing item blocks a Trash request, the other items wait for the next sync.
                                  The daily warning counts files sent to Trash even while the job is running.
                                  Sync asks first when you deleted more than 200 files in 24 hours, or more than half of
                                  10 or more files, and when it would send more than 100 files in 24 hours. --yes
                                  accepts what the last sync asked. With fewer than 10 files it can send all of
                                  them to Trash without asking. See references/files.md for how to restart safely.
  write <path> --from <file | -> [--if-revision <revision>] [--folder-id <node id>]
                                  Create a text file or replace its whole text. - reads stdin.
  mkdir <path>... [--folder-id <node id>]
                                  Create folders and the folders above them, like mkdir -p. All or nothing.
                                  --folder-id is the nodeId of the folder directly above <path>. write and
                                  mkdir then fail when that folder was renamed, moved or deleted, and do not
                                  make a new open folder with the old name. Send it in a script that runs
                                  again and again.
  readonly get|set|clear <path>  Read, set, or clear one item's local Read-only flag.
  rm <path>... [--wait] [--force] [--request-id <id>]
                                  Move files and folders to Trash, like rm -r. restore brings them back.
                                  --force overrides Read-only with the files:read-only scope.
                                  If the reply is lost, check the job and the files before acting again.
  trash [--folder <node id>] [--all-deleted] [--all] [--cursor <c>]
                                  List the Trash of the workspace root, newest delete first. --folder lists
                                  the Trash of one live folder. --all-deleted lists every deleted item
                                  (organization owner's key only). --all follows every page.
  restore <path>... [--on-conflict keep_both|skip] [--request-id <id>] [--wait] [--dry-run]
  restore --node <node id>:<archive operation id>... [same options]
                                  Bring back each item and the items inside it that were moved to Trash with it.
                                  --node picks one item from trash, also when several have one path.
                                  --dry-run says what would happen and changes nothing.
  mv <path>... <to> [--on-conflict error|replace|skip] [--parents] [--request-id <id>] [--wait]
                                  Move or rename, like mv. An existing folder <to> takes the paths inside it.
                                  Otherwise <to> is the new path of the one path. --parents makes the folder above <to>.
  cp <path>... <to> [--on-conflict error|replace|skip] [--parents] [--request-id <id>] [--wait]
                                  Copy, like cp -r. Folders merge into an existing folder of the same name.
  job <job id> [--wait]           Show a job that rm, restore, mv, or cp started. --wait waits until it ends.
                                  The first reply can miss later failures. Check each job.
  Lost rm, restore, mv or cp reply?
    Retry only while the server still has the request record.
    Use the same API key and arguments with --request-id <original id>.
    If unsure, or if history, the job or its details may be missing, stop.
    Check the current files and Trash first. A path can now point to a different item.
    With --parents the CLI can create folders before the move or copy request.
  upload <local path>... --to <folder> [--overwrite replace|fail] [--skip-existing] [--include-hidden]
         [--skip-processing] [--wait] [--dry-run]
                                  Upload files and folders. A folder keeps its own name under --to.
                                  Hidden files and folders (names that start with ".") are skipped.
  edit <path> --old-file <file> --new-file <file> [--if-revision <revision>]
                                  Replace the one place in a text file that matches the old text.
  append <path> --from <file | -> [--if-revision <revision>]
                                  Add text at the end of a text file. No newline is added. - reads stdin.
                                  write, edit, and append read local files as UTF-8 and send every byte unchanged.
                                  --if-revision takes the revision from your last read. The change then
                                  fails if the file changed since. Send it when you may run the command
                                  again: a second run without it can append twice.

Any route:
  call <route> [json | - | --body-file <file>] [--out <file>]
                                  POST one route, for example: call files/list '{"path":"/"}'
                                  Use - to read the JSON body from stdin. --out saves a raw byte answer.

Exit codes: 0 ok, 1 a request failed or a copy was incomplete, 2 usage error, 3 cannot reach the API or lost its answer, 4 no API key is set up.`;

// Keep the key in the home folder, not in this skill folder and not in AppData.
// A reinstall of the skill replaces its folder, which would delete the key.
// Packaged Windows apps (such as the Claude desktop app) get a private copy of AppData,
// so a key saved there by an agent could be invisible to the user's own terminal.
const CREDENTIALS_PATH = path.join(
	process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
	"bonobo-senate",
	"credentials.json",
);

const KEY_PATTERN = /^pk_[0-9a-f]{32}\.[0-9a-f]{64}$/u;

// The server accepts at most 20 files per upload-urls call.
const UPLOAD_BATCH_SIZE = 20;

// Keep a few PUTs in flight. Each one holds its whole file in memory.
const UPLOAD_CONCURRENCY = 4;

// The server answers at most 100 paths per files/stat call.
const STAT_BATCH_SIZE = 100;

// How often --wait asks again, and how long it waits before it gives up.
const WAIT_POLL_MS = 2000;
const WAIT_TIMEOUT_MS = 10 * 60 * 1000;

// A job in one of these states can still change.
const ACTIVE_JOB_STATUSES = ["queued", "running", "stopping", "awaiting_input"];

// Keep the text rows equal to FILES_CONTENT_TYPE_HINT_BY_EXTENSION in packages/app/shared/files.ts.
// The server turns an upload with one of these types into an editable text file.
const CONTENT_TYPES = {
	".md": "text/markdown",
	".txt": "text/plain",
	".log": "text/plain",
	".ini": "text/plain",
	".html": "text/html",
	".htm": "text/html",
	".json": "application/json",
	".jsonc": "application/json",
	".yaml": "application/yaml",
	".yml": "application/yaml",
	".toml": "application/toml",
	".csv": "text/csv",
	".tsv": "text/tab-separated-values",
	".css": "text/css",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".cjs": "text/javascript",
	".jsx": "text/javascript",
	".ts": "text/typescript",
	".tsx": "text/typescript",
	".sh": "application/x-sh",
	".sql": "application/sql",
	".pdf": "application/pdf",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".zip": "application/zip",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function content_type(name) {
	return CONTENT_TYPES[path.extname(name).toLowerCase()] ?? "application/octet-stream";
}

class UsageError extends Error {}

class NoKeyError extends Error {}

/**
 * The request did not reach the API: no network, a sandbox allowlist, or a wrong origin. The key may be fine.
 * It also means the answer was lost after it started to arrive. Then the request may have run.
 */
class NetworkError extends Error {}

/**
 * A route answered with an error. The main block prints the message and the JSON body.
 */
class ApiError extends Error {
	constructor(result) {
		super(describe_error(result));
		this.json = result.json;
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// #region credentials
function load_credentials() {
	// An env key wins over the saved file, the same way GH_TOKEN wins in the gh CLI.
	if (process.env.T3_API_KEY) {
		if (!process.env.T3_API_ORIGIN) {
			throw new UsageError("T3_API_KEY is set, but T3_API_ORIGIN is not. Set both, or unset T3_API_KEY.");
		}
		return { source: "env", origin: check_origin(process.env.T3_API_ORIGIN), key: process.env.T3_API_KEY };
	}

	if (!fs.existsSync(CREDENTIALS_PATH)) {
		throw new NoKeyError(
			`No API key is set up. Ask the user to run this in their own terminal: ${SCRIPT} login --origin <api origin>. See references/setup.md.`,
		);
	}
	// Do not let a JSON error message quote the start of the file, which holds the key.
	let saved;
	try {
		saved = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, "utf8"));
	} catch {
		saved = null;
	}
	if (typeof saved?.origin !== "string" || typeof saved?.key !== "string") {
		throw new NoKeyError(`The key file is damaged: ${CREDENTIALS_PATH}. Run login again.`);
	}
	return { source: "file", origin: saved.origin, key: saved.key };
}

function check_origin(origin) {
	let url;
	try {
		url = new URL(origin);
	} catch {
		throw new UsageError(`Not a valid URL: ${origin}`);
	}

	// Send the key only over HTTPS. Plain HTTP is fine only for a local server.
	const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
	if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) {
		throw new UsageError(`The API origin must use https: ${origin}`);
	}
	return url.origin;
}

function read_hidden(prompt) {
	return new Promise((resolve, reject) => {
		const stdin = process.stdin;
		let value = "";

		const finish = () => {
			stdin.off("data", onData);
			stdin.setRawMode(false);
			stdin.pause();
			process.stderr.write("\n");
		};
		const onData = (chunk) => {
			for (const char of chunk) {
				if (char === "\r" || char === "\n") {
					finish();
					resolve(value);
					return;
				}
				// Ctrl+C
				if (char === "\u0003") {
					finish();
					reject(new UsageError("Canceled"));
					return;
				}
				if (char === "\u007f" || char === "\b") {
					value = value.slice(0, -1);
				} else {
					value += char;
				}
			}
		};

		process.stderr.write(prompt);
		stdin.setRawMode(true);
		stdin.setEncoding("utf8");
		stdin.resume();
		stdin.on("data", onData);
	});
}

async function read_stdin_bytes() {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return Buffer.concat(chunks);
}

async function read_stdin() {
	// Windows PowerShell puts a UTF-8 BOM in front of text it pipes to a program. JSON.parse refuses it.
	return (await read_stdin_bytes()).toString("utf8").replace(/^﻿/u, "");
}

/**
 * Read a local file, or stdin for "-", as strict UTF-8. Keep every byte, including a leading BOM.
 */
async function read_utf8_text(file) {
	// A local mistake is a usage error (exit 2). Exit 1 would say that the API refused something.
	if (file !== "-" && !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
		throw new UsageError(`Local file not found: ${file}`);
	}
	let bytes;
	try {
		bytes = file === "-" ? await read_stdin_bytes() : fs.readFileSync(file);
	} catch (error) {
		// The file check above passes for a file that another program holds open. Windows then refuses
		// the read (EBUSY). That is a local mistake too.
		if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
		throw new UsageError(
			`Cannot read ${file} (${error.code}). Close the program that holds it open, or check that you may read it.`,
		);
	}
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new UsageError(`Not valid UTF-8 text: ${file}. Use upload for binary files.`);
	}
}
// #endregion credentials

// #region requests
async function post(credentials, route, body, signal) {
	const routePath = route.startsWith("/api/v1/") ? route : `/api/v1/${route.replace(/^\/+/u, "")}`;
	const response = await fetch(new URL(routePath, credentials.origin), {
		method: "POST",
		headers: {
			Authorization: `Bearer ${credentials.key}`,
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
		redirect: "error",
		signal,
	}).catch((error) => {
		// A failed connect can have an empty cause message and only a code such as ETIMEDOUT.
		throw new NetworkError(
			`Cannot reach ${credentials.origin}: ${error.cause?.message || error.cause?.code || error.message}. Check the network and any sandbox network allowlist. The key may be fine.`,
			{ cause: error },
		);
	});

	const isJson = (response.headers.get("content-type") ?? "").includes("application/json");
	// The answer can break after its headers arrived. The request may have run, so report it like a
	// lost connection.
	let bytes;
	let json;
	try {
		bytes = Buffer.from(await response.arrayBuffer());
		json = isJson ? JSON.parse(bytes.toString("utf8")) : null;
	} catch (error) {
		throw new NetworkError(`Lost the answer from ${credentials.origin}: ${error.message}.`, { cause: error });
	}
	return {
		status: response.status,
		ok: response.ok,
		isJson,
		bytes,
		json,
		// files/read describes the saved file here. A next cursor continues the read.
		fileHeaders: Object.fromEntries([...response.headers].filter(([name]) => name.startsWith("x-file-"))),
	};
}

// Wait and retry when the server says the rate limit is reached. Other errors return at once, also a
// 429 with another code (a limit that does not refill, such as `call_limit_reached`).
async function post_with_retry(credentials, route, body) {
	for (let attempt = 1; ; attempt++) {
		const result = await post(credentials, route, body);
		if (result.status !== 429 || result.json?.errorCode !== "rate_limited" || attempt === 5) return result;

		const waitMs = result.json?.retryAfterMs ?? 2000;
		process.stderr.write(`Rate limited on ${route}. Waiting ${Math.ceil(waitMs / 1000)}s.\n`);
		await sleep(waitMs);
	}
}

function describe_error(result) {
	return `HTTP ${result.status}: ${result.json?.message ?? result.bytes.toString("utf8").slice(0, 500)}`;
}

// POST with retry, and throw on an error answer.
async function post_json(credentials, route, body) {
	const result = await post_with_retry(credentials, route, body);
	if (!result.ok) throw new ApiError(result);
	return result.json;
}

function print_json(value) {
	console.log(JSON.stringify(value, null, 2));
}

function check_workspace_paths(paths) {
	if (paths.length === 0) throw new UsageError(`Give at least one workspace path.\n\n${USAGE}`);
	for (const workspacePath of paths) {
		if (!workspacePath.startsWith("/")) {
			throw new UsageError(
				`Workspace paths start with /: ${workspacePath}. In Git Bash on Windows, set MSYS_NO_PATHCONV=1 first.`,
			);
		}
	}
}

async function stat_paths(credentials, paths) {
	const items = [];
	for (let start = 0; start < paths.length; start += STAT_BATCH_SIZE) {
		const result = await post_json(credentials, "files/stat", { paths: paths.slice(start, start + STAT_BATCH_SIZE) });
		items.push(...result.items);
	}
	return items;
}

async function wait_for_job(credentials, jobId) {
	const deadline = Date.now() + WAIT_TIMEOUT_MS;
	while (true) {
		const job = await post_json(credentials, "files/jobs/get", { jobId });
		if (!ACTIVE_JOB_STATUSES.includes(job.status) || Date.now() > deadline) return await read_all_refused(credentials, job);
		await sleep(WAIT_POLL_MS);
	}
}

// A job returns its refused and renamed items a page at a time. Read the other pages too.
async function read_all_refused(credentials, job) {
	const refused = [...job.refused];
	const renamed = [...job.renamed];
	for (let cursor = job.refusedCursor; cursor; ) {
		const page = await post_json(credentials, "files/jobs/get", { jobId: job.jobId, cursor });
		refused.push(...page.refused);
		renamed.push(...page.renamed);
		cursor = page.refusedCursor;
	}
	return { ...job, refused, renamed, refusedCursor: null };
}
/**
 * Read the press-api version that the API serves for its own deploy, or null when it cannot be read.
 * The skill index is public, so this request sends no key.
 */
async function read_served_version(origin) {
	try {
		const response = await fetch(new URL("/.well-known/agent-skills/index.json", origin), {
			redirect: "error",
			signal: AbortSignal.timeout(5000),
		});
		if (!response.ok) return null;
		const index = await response.json();
		const version = index?.skills?.find?.((skill) => skill?.name === "press-api")?.version;
		return typeof version === "string" ? version : null;
	} catch {
		// A missing index (an older server) or a slow network must not fail the key check.
		return null;
	}
}
// #endregion requests

// #region commands
async function command_login(args) {
	const { values } = parseArgs({ args, options: { origin: { type: "string" } } });
	if (!values.origin) {
		throw new UsageError(
			`--origin is required. Copy it from the "Use an API key" section of the API keys page (the T3_API_ORIGIN value).`,
		);
	}
	const origin = check_origin(values.origin);

	const typed = process.stdin.isTTY ? await read_hidden("Paste the API key (it stays hidden): ") : await read_stdin();
	// Terminals can wrap a paste in bracketed-paste markers. Drop them.
	const key = typed.replace(/\u001b\[20[01]~/gu, "").trim();
	if (!KEY_PATTERN.test(key)) {
		throw new UsageError("That is not an API key. A key looks like pk_<32 hex>.<64 hex>.");
	}

	const verified = await post({ origin, key }, "auth/verify");
	if (!verified.ok) {
		throw new Error(`The key was not saved. ${describe_error(verified)}`);
	}

	fs.mkdirSync(path.dirname(CREDENTIALS_PATH), { recursive: true, mode: 0o700 });
	fs.writeFileSync(CREDENTIALS_PATH, `${JSON.stringify({ origin, key }, null, "\t")}\n`, { mode: 0o600 });
	// writeFileSync keeps the mode of an existing file, so set it again.
	fs.chmodSync(CREDENTIALS_PATH, 0o600);

	console.log(JSON.stringify({ saved: CREDENTIALS_PATH, origin, ...verified.json }, null, 2));
}

async function command_status() {
	const credentials = load_credentials();
	const verified = await post(credentials, "auth/verify");
	if (!verified.ok) {
		const keyName = credentials.source === "env" ? "T3_API_KEY" : "saved";
		// Only a 401 means the key itself is bad. A 429 or a server error passes with time.
		throw new Error(
			verified.status === 401
				? `The ${keyName} key does not work: it is wrong, revoked, or its membership ended. Ask the user for a new key. ${describe_error(verified)}`
				: `The ${keyName} key could not be checked. Try again later. ${describe_error(verified)}`,
		);
	}

	const servedVersion = await read_served_version(credentials.origin);
	if (servedVersion !== null && servedVersion !== VERSION) {
		let versionLabel = JSON.stringify(servedVersion);
		let advice = "The version order is unknown.";
		if (/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u.test(servedVersion)) {
			versionLabel = servedVersion;
			advice =
				servedVersion.localeCompare(VERSION, "en", { numeric: true }) > 0
					? "Update the skill the way you installed it (see the bonobo-senate-skills README)."
					: "Your local copy is newer.";
		}
		process.stderr.write(
			`This copy uses press-api ${VERSION}. ${credentials.origin} serves ${versionLabel}. ${advice}\n`,
		);
	}

	console.log(
		JSON.stringify(
			{
				version: VERSION,
				servedVersion,
				source: credentials.source,
				...(credentials.source === "file" ? { path: CREDENTIALS_PATH } : {}),
				origin: credentials.origin,
				...verified.json,
			},
			null,
			2,
		),
	);
}

function command_logout() {
	if (!fs.existsSync(CREDENTIALS_PATH)) {
		console.log(JSON.stringify({ deleted: null }));
		return;
	}
	fs.rmSync(CREDENTIALS_PATH);
	// Deleting the file does not revoke the key. Revoke it on the API keys page too.
	console.log(JSON.stringify({ deleted: CREDENTIALS_PATH, note: "The key still works until you revoke it on the API keys page." }));
}

async function command_call(args) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { "body-file": { type: "string" }, out: { type: "string" } },
	});
	const [route, bodyArg, ...extra] = positionals;
	if (!route || extra.length > 0 || (bodyArg !== undefined && values["body-file"])) throw new UsageError(USAGE);

	let body;
	// A file avoids shell quoting, and Windows PowerShell 5.1 pipes turn non-ASCII text into "?".
	const text = values["body-file"]
		? fs.readFileSync(values["body-file"], "utf8").replace(/^﻿/u, "")
		: bodyArg === "-"
			? await read_stdin()
			: bodyArg;
	if (text !== undefined) {
		try {
			body = JSON.parse(text);
		} catch {
			throw new UsageError("The request body is not valid JSON.");
		}
	}

	const result = await post_with_retry(load_credentials(), route, body);
	if (!result.ok) {
		process.stderr.write(`${describe_error(result)}\n`);
		if (result.json) process.stderr.write(`${JSON.stringify(result.json)}\n`);
		return 1;
	}

	// JSON goes out readable. Raw bytes (files/read) go out unchanged, with their file headers on stderr.
	if (result.isJson) {
		console.log(JSON.stringify(result.json, null, 2));
	} else {
		process.stderr.write(`${JSON.stringify(result.fileHeaders)}\n`);
		// Windows PowerShell 5.1 turns bytes redirected with > into text, so --out writes the file itself.
		if (values.out) fs.writeFileSync(values.out, result.bytes);
		else process.stdout.write(result.bytes);
	}
	return 0;
}

async function command_ls(args) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { recursive: { type: "boolean" }, all: { type: "boolean" }, cursor: { type: "string" } },
	});
	if (positionals.length > 1) throw new UsageError(`Give one folder.\n\n${USAGE}`);
	const folder = positionals[0] ?? "/";
	check_workspace_paths([folder]);

	const credentials = load_credentials();
	const items = [];
	let cursor = values.cursor ?? null;
	while (true) {
		const page = await post_json(credentials, "files/list", {
			path: folder,
			recursive: values.recursive ?? false,
			limit: 100,
			cursor,
		});
		items.push(...page.items);
		cursor = page.isDone ? null : page.cursor;
		if (!values.all || page.isDone) break;
	}
	print_json({ items, cursor, isDone: cursor === null });
}

async function command_search(args) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { folder: { type: "string" } } });
	const query = positionals.join(" ").trim();
	if (!query) throw new UsageError("Give one or more words to search for.");
	if (values.folder !== undefined) check_workspace_paths([values.folder]);

	const credentials = load_credentials();
	const items = [];
	let searchedTop = false;
	let cursor;
	do {
		const page = await post_json(credentials, "files/search", { query, folderPath: values.folder, cursor });
		items.push(...page.items);
		searchedTop ||= page.searchedTop;
		cursor = page.nextCursor;
	} while (cursor);
	print_json({ items, searchedTop });
}

async function command_stat(args) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { expect: { type: "string" } } });
	const expected = values.expect ?? "found";
	// Use the status words of the output, so a script can copy the word it sees.
	if (!["found", "missing", "denied"].includes(expected)) {
		throw new UsageError(`--expect must be found, missing, or denied, not: ${expected}`);
	}
	check_workspace_paths(positionals);
	const items = await stat_paths(load_credentials(), positionals);
	print_json({ items });
	return items.every((item) => item.status === expected) ? 0 : 1;
}

async function command_mkdir(args) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { "folder-id": { type: "string" } },
	});
	check_workspace_paths(positionals);
	print_json(
		await post_json(load_credentials(), "files/mkdir", {
			paths: positionals,
			...(values["folder-id"] !== undefined ? { expectedParentNodeId: values["folder-id"] } : {}),
		}),
	);
}

async function command_rm(args) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { wait: { type: "boolean" }, force: { type: "boolean" }, "request-id": { type: "string" } },
	});
	check_workspace_paths(positionals);

	const credentials = load_credentials();
	// The request ID protects a retry only while the job record exists.
	// Print it before the call, so it is there even when the answer is lost.
	const requestId = values["request-id"] ?? crypto.randomUUID();
	process.stderr.write(`Request id: ${requestId}\n`);
	const deleted = await post_json(credentials, "files/delete", {
		paths: positionals,
		...(values.force ? { force: true } : {}),
		requestId,
	});
	// A retry can find a finished job. Read it too, so later failures and refusals stay visible.
	const job = values.wait && deleted.jobId ? await wait_for_job(credentials, deleted.jobId) : null;
	print_json({ requestId, ...deleted, ...(job ? { job } : {}) });
	return deleted.refused.length > 0 || (job && (job.status !== "succeeded" || job.refused.length > 0)) ? 1 : 0;
}

async function command_readonly(args) {
	const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
	const [action, workspacePath] = positionals;
	if (positionals.length !== 2 || !["get", "set", "clear"].includes(action)) {
		throw new UsageError(`Use readonly get|set|clear <path>.\n\n${USAGE}`);
	}
	check_workspace_paths([workspacePath]);
	print_json(
		await post_json(load_credentials(), `files/read-only/${action === "get" ? "get" : "set"}`, {
			path: workspacePath,
			...(action === "get" ? {} : { readOnly: action === "set" }),
		}),
	);
}

async function command_trash(args) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			folder: { type: "string" },
			"all-deleted": { type: "boolean" },
			all: { type: "boolean" },
			cursor: { type: "string" },
		},
	});
	if (positionals.length > 0) throw new UsageError(`trash takes no paths. Use --folder <node id>.\n\n${USAGE}`);
	if (values.folder !== undefined && values["all-deleted"])
		throw new UsageError(`Use --folder or --all-deleted, not both.\n\n${USAGE}`);

	const credentials = load_credentials();
	const items = [];
	let cursor = values.cursor ?? null;
	const body = values["all-deleted"] ? { all: true } : values.folder !== undefined ? { folderNodeId: values.folder } : {};
	while (true) {
		const page = await post_json(credentials, "files/trash/list", { ...body, cursor });
		items.push(...page.items);
		cursor = page.cursor;
		if (!values.all || cursor === null) break;
	}
	print_json({ items, cursor, isDone: cursor === null });
}

async function command_restore(args) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			node: { type: "string", multiple: true },
			"on-conflict": { type: "string" },
			"request-id": { type: "string" },
			wait: { type: "boolean" },
			"dry-run": { type: "boolean" },
		},
	});
	// Take paths or --node, like the route: never both.
	const nodes = (values.node ?? []).map((value) => {
		const [nodeId, archiveOperationId, ...rest] = value.split(":");
		if (!nodeId || !archiveOperationId || rest.length > 0) {
			throw new UsageError(`--node must be <node id>:<archive operation id> from trash, not: ${value}`);
		}
		return { nodeId, archiveOperationId };
	});
	if (nodes.length > 0 && positionals.length > 0) throw new UsageError("Give paths or --node, not both.");
	if (nodes.length === 0) check_workspace_paths(positionals);
	const onConflict = values["on-conflict"];
	if (onConflict !== undefined && !["keep_both", "skip"].includes(onConflict)) {
		throw new UsageError("--on-conflict must be keep_both or skip.");
	}
	// A dry run saves nothing, so it has no request id and no job to wait for.
	if (values["dry-run"] && (values.wait || values["request-id"] !== undefined)) {
		throw new UsageError("--dry-run takes no --wait and no --request-id.");
	}
	const selection = nodes.length > 0 ? { nodes } : { paths: positionals };

	const credentials = load_credentials();
	if (values["dry-run"]) {
		const preview = await post_json(credentials, "files/restore", {
			...selection,
			...(onConflict ? { onConflict } : {}),
			dryRun: true,
		});
		print_json(preview);
		// A job can succeed and still leave items in the Trash, for example with --on-conflict skip.
		return preview.refused.length > 0 ||
			preview.jobs.some((job) => job.status !== "succeeded" || job.refused.length > 0)
			? 1
			: 0;
	}
	// The last restore job holds the request record for retries.
	// Print it before the call, so it is there even when the answer is lost.
	const requestId = values["request-id"] ?? crypto.randomUUID();
	process.stderr.write(`Request id: ${requestId}\n`);
	const restored = await post_json(credentials, "files/restore", {
		...selection,
		...(onConflict ? { onConflict } : {}),
		requestId,
	});
	// One job for each delete the paths came from. The jobs run one after another. Only the jobs name the
	// items that came back with a new name or stayed in the Trash. Read them only with --wait: jobs/get
	// needs files:list, and restore alone needs only files:write.
	const jobs = [];
	if (values.wait) for (const jobId of restored.jobIds) jobs.push(await wait_for_job(credentials, jobId));
	print_json({ requestId, ...restored, ...(values.wait ? { jobs } : {}) });
	return restored.refused.length > 0 || jobs.some((job) => job.status !== "succeeded" || job.refused.length > 0)
		? 1
		: 0;
}

async function command_transfer(kind, args) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			"on-conflict": { type: "string" },
			parents: { type: "boolean" },
			"request-id": { type: "string" },
			wait: { type: "boolean" },
		},
	});
	if (positionals.length < 2) throw new UsageError(`Give at least one path and a destination.\n\n${USAGE}`);
	check_workspace_paths(positionals);
	const onConflict = values["on-conflict"];
	if (onConflict !== undefined && !["error", "replace", "skip"].includes(onConflict)) {
		throw new UsageError("--on-conflict must be error, replace, or skip.");
	}
	// A trailing "/" stays, like in mv: it says <to> must be an existing folder.
	const to = positionals.at(-1);
	const toPath = to.replace(/(?<=.)\/+$/u, "");

	const credentials = load_credentials();
	// The server makes no missing folders for a move or a copy. mkdir is fine with a folder that exists.
	const folderToMake = toPath !== to ? toPath : toPath.slice(0, toPath.lastIndexOf("/"));
	if (values.parents && folderToMake) await post_json(credentials, "files/mkdir", { paths: [folderToMake] });

	// Only the transfer has a request ID. Creating the parent folders is a separate call.
	// Print it before the call, so it is there even when the answer is lost.
	const requestId = values["request-id"] ?? crypto.randomUUID();
	process.stderr.write(`Request id: ${requestId}\n`);
	const started = await post_json(credentials, `files/${kind}`, {
		from: positionals.slice(0, -1),
		to,
		...(onConflict ? { onConflict } : {}),
		requestId,
	});
	// A rerun of a finished job answers isDone: true, so read the job anyway to show how it ended.
	const job = values.wait && started.jobId ? await wait_for_job(credentials, started.jobId) : null;
	print_json({ requestId, ...started, ...(job ? { job } : {}) });
	return started.refused.length > 0 || (job && (job.status !== "succeeded" || job.refused.length > 0)) ? 1 : 0;
}

async function command_job(args) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { wait: { type: "boolean" } } });
	if (positionals.length !== 1) throw new UsageError(`Give one job id.\n\n${USAGE}`);

	const credentials = load_credentials();
	const job = values.wait
		? await wait_for_job(credentials, positionals[0])
		: await read_all_refused(credentials, await post_json(credentials, "files/jobs/get", { jobId: positionals[0] }));
	print_json(job);
	return ACTIVE_JOB_STATUSES.includes(job.status) || job.status === "succeeded" ? 0 : 1;
}

async function command_upload(args) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			to: { type: "string" },
			overwrite: { type: "string" },
			"skip-existing": { type: "boolean" },
			"include-hidden": { type: "boolean" },
			"skip-processing": { type: "boolean" },
			wait: { type: "boolean" },
			"dry-run": { type: "boolean" },
		},
	});
	if (positionals.length === 0 || !values.to?.startsWith("/")) {
		throw new UsageError(`Give at least one local path and --to /<workspace folder>.\n\n${USAGE}`);
	}
	if (values.overwrite !== undefined && values.overwrite !== "replace" && values.overwrite !== "fail") {
		throw new UsageError("--overwrite must be replace or fail.");
	}

	// Build the list of files. A folder keeps its own name under --to, like "cp -R folder dest".
	const items = [];
	const skipped = [];
	const failed = [];
	let hiddenCount = 0;
	const remoteRoot = values.to.replace(/\/+$/u, "");
	for (const localArg of positionals) {
		const localRoot = path.resolve(localArg);
		const stat = fs.statSync(localRoot, { throwIfNoEntry: false });
		if (!stat) {
			failed.push({ local: localRoot, path: null, message: "Local path not found" });
			continue;
		}

		const files = [];
		if (stat.isDirectory()) {
			for (const entry of fs.readdirSync(localRoot, { recursive: true, withFileTypes: true })) {
				const local = path.join(entry.parentPath, entry.name);
				// Skip .git, .env, and other hidden files and folders unless asked. They are rarely meant for the workspace.
				if (!values["include-hidden"] && path.relative(localRoot, local).split(path.sep).some((name) => name.startsWith("."))) {
					if (entry.isFile()) hiddenCount += 1;
					continue;
				}
				if (entry.isSymbolicLink()) {
					skipped.push({ local, path: null, message: "Symbolic link. Upload the file or folder it points to instead." });
				} else if (entry.isFile()) {
					files.push(local);
				}
			}
		} else {
			files.push(localRoot);
		}
		for (const local of files) {
			const relative = path.relative(path.dirname(localRoot), local).split(path.sep).join("/");
			const size = fs.statSync(local).size;
			const item = {
				local,
				path: `${remoteRoot}/${relative}`,
				contentType: content_type(local),
				size,
			};
			if (size === 0) {
				failed.push({ ...item, message: "Empty file. An upload needs at least 1 byte. Use files/touch for an empty text file." });
			} else {
				items.push(item);
			}
		}
	}

	if (values["dry-run"]) {
		print_json({ wouldUpload: items, skipped, skippedHidden: hiddenCount, failed });
		return failed.length > 0 ? 1 : 0;
	}

	const credentials = load_credentials();

	// A rerun after a stop sends only what is not there yet.
	if (values["skip-existing"]) {
		const found = new Set(
			(await stat_paths(credentials, items.map((item) => item.path)))
				.filter((result) => result.status === "found")
				.map((result) => result.path),
		);
		for (const item of items.filter((item) => found.has(item.path))) skipped.push({ ...item, message: "Already exists" });
		items.splice(0, items.length, ...items.filter((item) => !found.has(item.path)));
	}

	const uploaded = [];
	let stopMessage = null;
	const batches = [];
	for (let start = 0; start < items.length; start += UPLOAD_BATCH_SIZE) {
		batches.push(items.slice(start, start + UPLOAD_BATCH_SIZE));
	}
	for (let batch = batches.shift(); batch; batch = batches.shift()) {
		// After a refusal that hits every file, the later batches would fail the same way.
		if (stopMessage) {
			for (const item of batch) failed.push({ ...item, message: stopMessage });
			continue;
		}

		// The server checks the whole batch before it writes anything, and it names the path it refused.
		// Keep what worked: drop that one file and ask again for the rest.
		let targets = null;
		while (batch.length > 0) {
			const result = await post_with_retry(credentials, "files/upload-urls", {
				files: batch.map(({ path, contentType, size }) => ({ path, contentType, size })),
				overwrite: values.overwrite,
				skipProcessing: values["skip-processing"],
			});
			if (result.ok) {
				targets = result.json.files;
				break;
			}

			// The folder limit counts the whole batch, not the named file. Send the batch in two halves.
			if (result.json?.errorCode === "too_many_folders" && batch.length > 1) {
				const half = Math.ceil(batch.length / 2);
				batches.unshift(batch.slice(0, half), batch.slice(half));
				batch = [];
				break;
			}

			// A refusal without a path (a bad key, no upload plan, a rate limit that did not clear) hits every file.
			const refused = batch.find((item) => item.path === result.json?.path);
			if (!refused || result.status === 401 || result.status === 429) {
				stopMessage = describe_error(result);
				for (const item of batch) failed.push({ ...item, message: stopMessage });
				batch = [];
				break;
			}
			failed.push({ ...refused, message: describe_error(result) });
			batch = batch.filter((item) => item !== refused);
		}
		if (!targets) continue;

		const queue = targets.map((target, index) => ({ target, item: batch[index] }));
		await Promise.all(
			Array.from({ length: UPLOAD_CONCURRENCY }, async () => {
				for (let next = queue.shift(); next; next = queue.shift()) {
					const { target, item } = next;
					// A file that cannot be read now (another program holds it open, or it was deleted after the
					// list was made) fails alone like a failed PUT. A throw here would lose the report of the
					// files that worked.
					const body = await fs.promises.readFile(item.local).catch((error) => error);
					if (body instanceof Error) {
						failed.push({
							...item,
							message: `Cannot read the local file (${body.code ?? body.message}). Close the program that holds it open, or check that it still exists.`,
						});
						process.stderr.write(`Failed ${target.path}\n`);
						continue;
					}
					const put = () =>
						fetch(target.uploadUrl, { method: "PUT", headers: target.headers, body }).catch((error) => ({
							ok: false,
							status: 0,
							// The bytes go to a storage host, not the API origin. A sandbox allowlist needs this host too.
							statusText: `cannot reach ${new URL(target.uploadUrl).host}: ${error.cause?.message || error.cause?.code || error.message}`,
						}));
					let response = await put();
					// Try once more after a network error or a storage hiccup.
					if (!response.ok && (response.status === 0 || response.status >= 500)) response = await put();

					if (response.ok) {
						uploaded.push({ local: item.local, path: target.path, nodeId: target.nodeId });
						process.stderr.write(`Uploaded ${target.path}\n`);
					} else {
						failed.push({ ...item, message: `Upload PUT failed: ${response.status} ${response.statusText}` });
						process.stderr.write(`Failed ${target.path}\n`);
					}
				}
			}),
		);
	}

	// An accepted upload is not ready yet. The server confirms it later, and files/stat then shows status "ready".
	let pending = [];
	if (values.wait) {
		const deadline = Date.now() + WAIT_TIMEOUT_MS;
		pending = uploaded.map((item) => item.path);
		while (pending.length > 0 && Date.now() < deadline) {
			const ready = new Set(
				(await stat_paths(credentials, pending))
					.filter((result) => result.status === "found" && result.item.status === "ready")
					.map((result) => result.path),
			);
			pending = pending.filter((uploadedPath) => !ready.has(uploadedPath));
			if (pending.length > 0) await sleep(WAIT_POLL_MS);
		}
	}

	print_json({ uploaded, skipped, skippedHidden: hiddenCount, failed, ...(values.wait ? { pending } : {}) });
	return failed.length > 0 || pending.length > 0 ? 1 : 0;
}

function source_folder(positionals) {
	check_workspace_paths(positionals);
	const source = positionals[0].replace(/\/+$/u, "") || "/";
	if (source !== "/" && source.slice(1).split("/").some((part) => !part || part === "." || part === "..")) {
		throw new UsageError("Give a full workspace folder path without . or .. segments.");
	}
	return source;
}

async function command_download(args) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { to: { type: "string" }, resume: { type: "boolean" } },
	});
	if (positionals.length !== 1 || !values.to) throw new UsageError("Use download <folder> --to <directory> [--resume].");
	const source = source_folder(positionals);
	const credentials = load_credentials();
	credentials.origin = check_origin(credentials.origin);
	const { download_folder } = await import("./download.mjs");
	const result = await download_folder({
		source,
		destination: path.resolve(values.to),
		resume: values.resume ?? false,
		origin: credentials.origin,
		post: (route, body) => post(credentials, route, body, AbortSignal.timeout(90_000)),
	});
	print_json(result.report);
	return result.exitCode;
}

async function command_sync(args) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			to: { type: "string" },
			"two-way": { type: "boolean", default: false },
			yes: { type: "boolean", default: false },
			exclude: { type: "string", multiple: true },
			device: { type: "string" },
		},
	});
	if (positionals.length !== 1 || !values.to) {
		throw new UsageError(
			"Use sync <folder or file> --to <local path> [--two-way] [--yes] [--exclude <name>]... [--device <name>].",
		);
	}
	if (values.exclude?.some((name) => /[\\/]/u.test(name))) {
		throw new UsageError("--exclude takes the name of a file or folder, not a path. Example: --exclude videos");
	}
	const source = source_folder(positionals);
	const { sync_folder } = await import("./sync.mjs");
	const result = await sync_folder({
		source,
		destination: path.resolve(values.to),
		// An empty name clears the remembered list.
		exclude: values.exclude?.filter(Boolean),
		device: values.device,
		twoWay: values["two-way"],
		yes: values.yes,
		connect() {
			const credentials = load_credentials();
			credentials.origin = check_origin(credentials.origin);
			return {
				origin: credentials.origin,
				post: (route, body) => post(credentials, route, body, AbortSignal.timeout(90_000)),
			};
		},
		content_type,
	});
	print_json(result.report);
	return result.exitCode;
}

async function command_download_status(args) {
	const { values } = parseArgs({ args, options: { to: { type: "string" } } });
	if (!values.to) throw new UsageError("Use download-status --to <directory>.");
	const { download_status } = await import("./download-files.mjs");
	print_json(await download_status(path.resolve(values.to)));
}

async function command_read(args) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { to: { type: "string" } } });
	if (positionals.length !== 1) throw new UsageError(`Give one workspace path.\n\n${USAGE}`);
	check_workspace_paths(positionals);
	const target = values.to;

	// lstat also sees a link whose target is gone.
	if (target !== undefined) {
		if (target === "") throw new UsageError("--to needs a file name.");
		const stats = fs.lstatSync(target, { throwIfNoEntry: false });
		if (stats?.isDirectory() || stats?.isSymbolicLink()) {
			throw new UsageError(`--to must name a file, not a folder or a link: ${target}`);
		}
		const folder = path.dirname(path.resolve(target));
		if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
			throw new UsageError(`Local folder not found: ${folder}`);
		}
	}
	const credentials = load_credentials();

	// With --to, write a new file next to the target and rename it at the end, so a failed read keeps
	// the old file. "wx" refuses to open a file that is already there, so the CLI only ever deletes
	// its own file.
	const tempPath = target === undefined ? null : `${target}.${crypto.randomUUID().slice(0, 8)}.part`;
	let tempFd = tempPath === null ? null : fs.openSync(tempPath, "wx");

	// The write callback alone misses an error that comes later, such as a closed pipe (EPIPE after
	// "| head"). Without a listener, that error event would crash the process with a stack trace.
	let stdoutError = null;
	if (tempFd === null) process.stdout.on("error", (error) => (stdoutError ??= error));
	let wroteStdout = false;

	let facts = null;
	try {
		let cursor = null;
		do {
			const result = await post_with_retry(credentials, "files/read", { path: positionals[0], cursor });
			if (!result.ok) throw new ApiError(result);

			const headers = result.fileHeaders;
			facts ??= {
				path: positionals[0],
				contentType: headers["x-file-content-type"],
				revision: headers["x-file-revision"],
				size: Number(headers["x-file-size"]),
				isLatest: headers["x-file-is-latest"] === "true",
			};

			if (tempFd !== null) {
				fs.writeFileSync(tempFd, result.bytes);
			} else if (result.bytes.length > 0) {
				// Wait until stdout took the page before asking for the next one, so a slow reader
				// cannot pile up pages in memory.
				wroteStdout = true;
				await new Promise((resolve, reject) =>
					process.stdout.write(result.bytes, (error) => (error ? reject(error) : resolve())),
				).catch((error) => {
					stdoutError ??= error;
				});
				if (stdoutError) throw new Error(`Cannot write to stdout: ${stdoutError.message}.`);
			}

			cursor = headers["x-file-next-cursor"] ?? null;
		} while (cursor !== null);

		if (tempFd !== null) {
			fs.closeSync(tempFd);
			tempFd = null;
			try {
				fs.renameSync(tempPath, target);
			} catch (error) {
				// Windows refuses to replace a file that another program holds open.
				throw ["EPERM", "EBUSY", "EACCES"].includes(error.code)
					? new Error(
							`Cannot replace ${target} (${error.code}). Close the program that holds it open, or pick another --to file.`,
						)
					: error;
			}
		}
	} catch (error) {
		if (tempPath !== null) {
			if (tempFd !== null) fs.closeSync(tempFd);
			fs.rmSync(tempPath, { force: true });
		} else if (wroteStdout && !stdoutError) {
			// The bytes already sent cannot be taken back.
			error.message += " The output is incomplete. Discard it and run the command again.";
		}
		throw error;
	}

	if (!facts.isLatest) {
		process.stderr.write(
			"Note: someone is typing in this file. The saved text does not have their change yet, and a write with this revision is refused (file_not_latest) until it does.\n",
		);
	}
	// stdout holds the bytes when there is no --to. Then the facts go to stderr, like the headers of call.
	if (target !== undefined) print_json(facts);
	else process.stderr.write(`${JSON.stringify(facts)}\n`);
	return 0;
}

async function command_change(kind, args) {
	const isEdit = kind === "edit";
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			...(isEdit
				? { "old-file": { type: "string" }, "new-file": { type: "string" } }
				: { from: { type: "string" } }),
			...(kind === "write" ? { "folder-id": { type: "string" } } : {}),
			"if-revision": { type: "string" },
		},
	});
	if (positionals.length !== 1 || (isEdit ? !values["old-file"] || !values["new-file"] : !values.from)) {
		throw new UsageError(
			`Give one workspace path and ${isEdit ? "--old-file and --new-file" : "--from"}.\n\n${USAGE}`,
		);
	}
	check_workspace_paths(positionals);
	const body = {
		path: positionals[0],
		...(isEdit
			? { oldText: await read_utf8_text(values["old-file"]), newText: await read_utf8_text(values["new-file"]) }
			: { content: await read_utf8_text(values.from) }),
		...(values["folder-id"] !== undefined ? { expectedParentNodeId: values["folder-id"] } : {}),
		...(values["if-revision"] !== undefined ? { expectedRevision: values["if-revision"] } : {}),
	};

	// Never send the change again by itself. After a lost answer it may already be saved, and an append
	// would then happen twice. post_with_retry only waits and retries on 429, which saves nothing.
	const result = await post_with_retry(load_credentials(), `files/${kind}`, body).catch((error) => {
		if (error instanceof NetworkError) {
			throw new NetworkError(`${error.message} The ${kind} may be saved. Read the file before you run it again.`);
		}
		throw error;
	});
	if (!result.ok) {
		const error = new ApiError(result);
		// Only these refusals can succeed after a new read. file_changed and file_not_latest already say
		// what to do, and running again does not help for others, such as file_needs_repair or Read-only.
		if (result.status === 409 && ["file_busy", "text_not_found", "text_not_unique"].includes(result.json?.errorCode)) {
			error.message += " Read the file and run the command again.";
		}
		throw error;
	}

	// The answer names each reason the saved text differs from what was sent. The change is already
	// saved here, so a server without these fields must not make the command fail: a rerun could then
	// append the text twice.
	if (result.json.contentChanged) {
		const reasons = [
			...(result.json.normalizations ?? []).map((rule) =>
				rule === "line_endings" ? "line endings became LF" : "a leading BOM was removed",
			),
			...(result.json.usedEditorText
				? ["the change started from someone's unsaved typing, in the editor's format"]
				: []),
		];
		process.stderr.write(
			`Note: the saved text is not exactly what you sent: ${reasons.join("; ") || "line endings, a BOM, or someone's unsaved typing"}. Read the file to check.\n`,
		);
	}
	print_json(result.json);
	return 0;
}
// #endregion commands

const [command, ...rest] = process.argv.slice(2);
const commands = {
	login: command_login,
	status: command_status,
	logout: command_logout,
	ls: command_ls,
	search: command_search,
	stat: command_stat,
	mkdir: command_mkdir,
	rm: command_rm,
	readonly: command_readonly,
	trash: command_trash,
	restore: command_restore,
	mv: (args) => command_transfer("move", args),
	cp: (args) => command_transfer("copy", args),
	job: command_job,
	upload: command_upload,
	download: command_download,
	"download-status": command_download_status,
	sync: command_sync,
	read: command_read,
	write: (args) => command_change("write", args),
	edit: (args) => command_change("edit", args),
	append: (args) => command_change("append", args),
	call: command_call,
};

try {
	if (command === undefined || command === "help" || rest.includes("--help") || rest.includes("-h") || command === "--help") {
		console.log(USAGE);
	} else {
		if (!commands[command]) throw new UsageError(`Unknown command: ${command}\n\n${USAGE}`);
		process.exitCode = (await commands[command](rest)) ?? 0;
	}
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	if (error instanceof ApiError && error.json) process.stderr.write(`${JSON.stringify(error.json)}\n`);
	// parseArgs throws a TypeError with an ERR_PARSE_ARGS_* code for an unknown or bad option.
	const isUsage = error instanceof UsageError || String(error?.code ?? "").startsWith("ERR_PARSE_ARGS");
	process.exitCode = isUsage ? 2 : error instanceof NetworkError ? 3 : error instanceof NoKeyError ? 4 : 1;
}
