// The local side of a sync: names, the scan of the synced folder, and one action at a time on the disk.
//
// Two rules hold for every action here:
// - Never replace or delete bytes that the plan did not expect. Look at the real file right before.
// - Never lose an edit. When a program writes in the middle of an action, its bytes stay in the folder or
//   go to `safety/`.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { directory, local_name_problem, problem, stat, storage_bytes } from "./download-files.mjs";
import { join_path, name_of, parent_of } from "./sync-plan.mjs";

/**
 * A new, changed, renamed or missing file must look the same for this long before sync acts on it. Many
 * programs save in steps, and a file is missing between two of them.
 */
export const QUIET_MS = 10_000;

const BUSY_CODES = ["EPERM", "EBUSY", "EACCES"];
const BUSY_WAIT_MS = 10_000;
// The same for a file that is in `tmp/` on its way to a new name. The user does not see it in the folder in this time.
const AWAY_WAIT_MS = 1000;
// All waiting of one round together: for files in use, for a quiet folder, and between two tries of a download. After
// this time each item gets one try. A file that is in use for longer is often in use for hours, so more time does not
// help it, and the other files must not wait for it.
//
// A normal round waits 10 seconds for a quiet folder, sometimes two or three times. This leaves enough for three files
// in use, and a person can still wait for the command.
const ROUND_WAIT_MS = 60_000;
// Windows opens a file with this flag of Node for one process alone.
const UV_FS_O_EXLOCK = 0x10000000;
// The server saves text up to 900,000 bytes. Read bigger files in pieces and only for their hash.
const TEXT_MAX_BYTES = 900_000;
const TEXT_NAME = /\.(?:md|txt|log|html?|jsonc?|ya?ml|toml|ini|csv|tsv|css|[cm]?js|jsx|tsx?|sh|sql)$/iu;

/**
 * True when a new file with this name goes to the cloud as text, and not as an upload.
 */
export function is_text_name(name) {
	return TEXT_NAME.test(name);
}

/**
 * Names that sync skips in both directions. Each `*` stands for any text. On Windows a cloud file
 * `claude.md` is `CLAUDE.md`, and an agent would then read it as its instructions.
 */
export const SKIPPED_NAMES = [
	"desktop.ini",
	"thumbs.db",
	".ds_store",
	"~$*",
	".~lock.*",
	"*.tmp",
	"*.swp",
	"*.part",
	"*.crdownload",
	".git",
	"node_modules",
	".claude",
	"claude.md",
	"claude.local.md",
];

// Files that the system makes in a folder. They go with the folder.
const SYSTEM_FILES = ["desktop.ini", "thumbs.db", ".ds_store"];

export function is_skipped_name(name, skipped) {
	const lower = name.toLowerCase();
	return skipped.some((pattern) => {
		const [start, ...parts] = pattern.toLowerCase().split("*");
		if (parts.length === 0) return lower === start;
		if (!lower.startsWith(start)) return false;
		const end = parts.pop();
		let at = start.length;
		for (const part of parts) {
			const found = lower.indexOf(part, at);
			if (found === -1) return false;
			at = found + part.length;
		}
		return lower.length - end.length >= at && lower.endsWith(end);
	});
}

/**
 * True when the server keeps this name. It changes or refuses all other names.
 */
function is_clean_name(name, kind) {
	if (name.length > 255) return false;
	const lower = name.toLowerCase();
	if (kind === "folder" && (lower === ".agents" || lower === ".system")) return true;
	// The server adds `.md` to a bare `readme`.
	if (kind === "file" && lower === "readme") return false;
	// It writes these file names in upper case.
	const isSpecial = kind === "file" && /^(?:readme|agents|skill)(?:\.[^.]*)?$/u.test(lower);
	return /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u.test(isSpecial ? lower : name);
}

/**
 * Why a cloud item with this name is not on this disk. `null` when it can be here.
 */
export function hidden_reason(name, skipped) {
	if (is_skipped_name(name, skipped)) return "skipped";
	return local_name_problem(name) === null ? null : "name-refused";
}

function time_stamp(date) {
	const two = (value) => String(value).padStart(2, "0");
	const day = `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}`;
	return `${day}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

/**
 * The name of a conflict copy, for example `report.conflict-laptop-20261222-140512-3f9a.md`. It is all
 * lower case, because the server refuses `README.conflict-….md`.
 */
export function make_conflict_name(name, kind, device, date) {
	const dot = kind === "file" ? name.lastIndexOf(".") : -1;
	const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
	const clean = device
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-|-$/gu, "")
		.slice(0, 20);
	const end = `.conflict-${clean || "pc"}-${time_stamp(date)}-${randomBytes(2).toString("hex")}${extension}`;
	return (stem.slice(0, 255 - end.length).replace(/[._-]+$/u, "") + end).toLowerCase();
}

function big_stat(file) {
	return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

// A new file can get the number of a deleted one on Linux, so the time of birth is part of the id.
function file_id(entry) {
	return `${entry.ino}-${entry.birthtimeNs}`;
}

function facts_of(entry) {
	const { size, mtimeNs, ctimeNs } = entry;
	return { size: Number(size), mtime: String(mtimeNs), ctime: String(ctimeNs), fileId: file_id(entry) };
}

// `ctime` is not in here, because a second name for the file (a hard link) changes it too.
function same_facts(a, b) {
	return a.size === b.size && a.mtime === b.mtime && a.fileId === b.fileId;
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

async function hash_file(file, options) {
	const digest = createHash("sha256");
	for await (const chunk of fs.createReadStream(file, options)) digest.update(chunk);
	return digest.digest("hex");
}

async function read_bytes(file, size) {
	const isText = TEXT_NAME.test(file);
	if (size > TEXT_MAX_BYTES) {
		return { hash: await hash_file(file), textHash: null, problem: isText ? "text-too-big" : null };
	}

	const bytes = await fs.promises.readFile(file);
	const content = { hash: sha256(bytes), textHash: null, problem: bytes.length === 0 ? "empty" : null };
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		const textHash = sha256(text.replace(/\r\n?/gu, "\n"));
		if (textHash !== content.hash) content.textHash = textHash;
	} catch {
		if (isText) content.problem = "not-text";
	}
	return content;
}

/**
 * The hash of a file, and what else the planner must know about its bytes. `textHash` is the hash after
 * the changes that the server makes to text: line ends become LF, and a byte order mark goes away.
 *
 * `hash` is null when the file is gone, or when nobody can read it now. The next scan tries again. One file with a
 * broken place on the disk must not stop the others, so no error goes out of here.
 */
async function read_content(file, size) {
	try {
		return await read_bytes(file, size);
	} catch (error) {
		const isBusy = [...BUSY_CODES, "ENOENT"].includes(error.code);
		return { hash: null, textHash: null, problem: isBusy ? null : "cannot-read" };
	}
}

function is_below(file, folders) {
	if (folders.size === 0) return false;
	for (let current = file; ; current = parent_of(current)) {
		if (folders.has(current)) return true;
		if (current === "") return false;
	}
}

/**
 * Look at every file and folder below `root`. `looks` is what the last scan saw. Return the changes to save in it.
 *
 * `unsure` are the paths that nobody can be sure about: links, and files and folders that cannot be read.
 * `skippedFileIds` are the ids of the skipped files, because a synced file can get a skipped name here.
 */
export async function scan_folder(root, looks, now, skipped, selectedFile) {
	directory(root);
	const rootDevice = big_stat(root).dev;
	const found = new Map();
	const unsure = [];
	const skippedFileIds = new Set();
	const byFileId = new Map();
	for (const look of looks.values()) if (look.kind === "file" && look.hash) byFileId.set(look.fileId, look);

	const folders = [""];
	for (const folder of folders) {
		let entries;
		try {
			entries = selectedFile
				? [{ name: selectedFile }]
				: await fs.promises.readdir(path.join(root, folder), { withFileTypes: true });
		} catch (error) {
			// A folder that is gone counts as missing below. An unreadable folder is not an empty one.
			if (error.code !== "ENOENT") unsure.push({ path: folder, why: "cannot-read" });
			else if (folder === "") throw error;
			continue;
		}
		for (let start = 0; start < entries.length; start += 1000) {
			const names = entries.slice(start, start + 1000).map((entry) => entry.name);
			const facts = await Promise.all(
				names.map((name) =>
					fs.promises.lstat(path.join(root, folder, name), { bigint: true }).catch((error) => {
						if (error.code === "ENOENT") return null;
						return "cannot-read";
					}),
				),
			);
			for (const [index, entry] of facts.entries()) {
				if (entry === null) continue;
				const file = join_path(folder, names[index]);
				if (is_skipped_name(names[index], skipped)) {
					const isSystem = SYSTEM_FILES.includes(names[index].toLowerCase());
					if (folder !== "" && !isSystem) found.get(folder).skippedInside = true;
					if (entry !== "cannot-read") skippedFileIds.add(file_id(entry));
				} else if (entry === "cannot-read") {
					unsure.push({ path: file, why: entry });
				} else if (!(entry.isFile() || (!selectedFile && entry.isDirectory())) || entry.dev !== rootDevice) {
					// Never follow a link. It can point to files that the user did not choose to sync.
					unsure.push({ path: file, why: "link" });
				} else {
					found.set(file, look_at(entry, looks.get(file)));
					if (entry.isDirectory()) folders.push(file);
				}
			}
		}
	}

	function look_at(entry, last) {
		// Somebody can set the clock back. A time in the future would mean a wait of hours.
		const since = Math.min(last?.since ?? now, now);
		if (entry.isDirectory()) {
			const isSame = last?.kind === "folder" && last.fileId === file_id(entry);
			return { kind: "folder", fileId: file_id(entry), since: isSame ? since : now, skippedInside: false };
		}
		const facts = facts_of(entry);
		const isSame = last?.kind === "file" && same_facts(last, facts);
		const known = isSame ? last : byFileId.get(facts.fileId);
		// A program can save the same number of bytes and put the old time back. Only `ctime` shows that edit, so read the
		// file again when it is another one. A rename changes it too. Then this reads one file more than needed.
		const isKnown = known && same_facts(known, facts) && known.ctime === facts.ctime;
		const { hash = null, textHash = null, problem: why = null } = isKnown ? known : {};
		return { kind: "file", ...facts, since: isSame ? since : now, hash, textHash, problem: why };
	}

	// Read only quiet files.
	for (const [file, look] of found) {
		if (look.kind !== "file" || now - look.since < QUIET_MS || look.hash) continue;
		const full = path.join(root, file);
		const content = await read_content(full, look.size);
		const entry = await fs.promises.lstat(full, { bigint: true }).catch(() => null);
		const after = entry && facts_of(entry);
		if (after && same_facts(look, after) && look.ctime === after.ctime) Object.assign(look, content);
		else Object.assign(look, { since: now, hash: null });
	}

	const changes = [];
	const unsurePaths = new Set(unsure.map((each) => each.path));
	const linkPaths = new Set(unsure.filter((each) => each.why === "link").map((each) => each.path));
	const foundIds = new Set([...found.values()].map((look) => look.fileId));
	for (const [file, look] of found) {
		if (JSON.stringify(looks.get(file)) !== JSON.stringify(look)) changes.push({ in: "looks", id: file, row: look });
	}
	for (const [file, look] of looks) {
		if (found.has(file)) continue;
		// The user can rename a folder and put a link at its old name. Then the old look says that the folder is still
		// there, and nobody would look at its new place. So forget the old look when its file id is somewhere else.
		const isElsewhere = foundIds.has(look.fileId) && is_below(file, linkPaths);
		if (is_below(file, unsurePaths) && !isElsewhere) continue;
		if (look.missingSince === undefined || look.missingSince > now) {
			changes.push({ in: "looks", id: file, row: { ...look, missingSince: now } });
		} else if (now - look.missingSince >= QUIET_MS) {
			changes.push({ in: "looks", id: file, row: null });
		}
	}
	return { changes, unsure, skippedFileIds };
}

/**
 * The input for the planner: the entries on the disk, and the paths to leave alone.
 */
export function local_tree(place, looks, unsure, now) {
	const local = [];
	const missing = [];
	for (const [file, look] of looks) {
		if (look.missingSince !== undefined) {
			missing.push(file);
			continue;
		}
		const { kind, fileId, hash, textHash, problem: why, skippedInside } = look;
		const badName = is_clean_name(name_of(file), kind) ? null : "bad-name";
		const busy = now - look.since < QUIET_MS || (kind === "file" && !hash);
		const id = place.fileIds ? fileId : null;
		local.push({ path: file, kind, hash, textHash, fileId: id, busy, badName, problem: why, skippedInside });
	}
	return { local, unsure: [...unsure.map((each) => each.path), ...missing] };
}

/**
 * Prepare the folders next to the synced folder, and find out what this disk can do. They are on the same
 * disk as the synced folder, so a rename between them is one step.
 */
export async function open_place(root, stateFolder, device) {
	const [tmp, safety] = [path.join(stateFolder, "tmp"), path.join(stateFolder, "safety")];
	directory(root);
	directory(tmp, true);
	directory(safety, true);
	if (big_stat(root).dev !== big_stat(tmp).dev) {
		throw problem("unsafe_path", "The synced folder and its state folder must be on the same disk.");
	}

	// `waitMs`: how long this round may still wait. See `pause`.
	const place = { root, tmp, safety, device, waitMs: ROUND_WAIT_MS };
	const probe = path.join(tmp, "probe-" + randomBytes(4).toString("hex"));
	const [renamed, linked] = [probe + "-b", probe + "-c"];
	fs.writeFileSync(probe, "", { flag: "wx" });
	try {
		const before = file_id(big_stat(probe));
		// A virus scanner can hold a new file for a moment.
		await retry(place, () => fs.renameSync(probe, renamed));
		// FAT disks and some network drives give a file a new id when it moves.
		const fileIds = big_stat(renamed).ino !== 0n && file_id(big_stat(renamed)) === before;
		const caseSensitive = stat(path.join(tmp, path.basename(renamed).toUpperCase())) === undefined;
		let links = true;
		try {
			fs.linkSync(renamed, linked);
		} catch {
			links = false;
		}
		const rootFileId = fileIds ? file_id(big_stat(root)) : null;
		return Object.assign(place, { rootFileId, fileIds, caseSensitive, links });
	} finally {
		for (const file of [probe, renamed, linked]) drop_file(file);
	}
}

/**
 * Delete a file of our own in `tmp/`. When another program has it open, `recover_tmp` deletes it in the next round.
 */
export function drop_file(file) {
	try {
		fs.rmSync(file, { force: true });
	} catch {
		// See above. This must never hide the problem that the caller has, or stop the round.
	}
}

/**
 * Write a download to `tmp/`. Only complete bytes leave this folder.
 */
export async function save_download(place, chunks, expectedBytes) {
	const file = path.join(place.tmp, "download-" + randomBytes(8).toString("hex"));
	const digest = createHash("sha256");
	const output = await fs.promises.open(file, "wx", 0o600);
	let size = 0;
	try {
		for await (const chunk of storage_bytes(chunks)) {
			digest.update(chunk);
			await output.writeFile(chunk);
			size += chunk.length;
		}
		if (expectedBytes !== undefined && size !== expectedBytes) {
			throw problem("storage_interrupted", "The download length differs from the storage response.");
		}
		await output.sync();
	} catch (error) {
		await output.close().catch(() => {});
		drop_file(file);
		throw error;
	}
	await output.close();
	return { file, size, hash: digest.digest("hex"), fileId: place.fileIds ? file_id(big_stat(file)) : null };
}

/**
 * Wait, and take the time from the time of the round. Return false, without waiting, when the round has not so much
 * time left.
 */
export async function pause(place, ms) {
	if (ms > place.waitMs) return false;
	place.waitMs -= ms;
	await sleep(ms);
	return true;
}

/**
 * Try again while another program holds the file open.
 */
async function retry(place, work, limitMs = BUSY_WAIT_MS) {
	for (let waited = 0; ; waited += 200) {
		try {
			return await work();
		} catch (error) {
			if (!BUSY_CODES.includes(error.code)) throw error;
			if (waited >= limitMs || !(await pause(place, 200))) {
				throw problem("busy", "Another program uses a file or folder: " + error.message);
			}
		}
	}
}

export function changed(file) {
	return problem("changed", "The local folder changed since the plan: " + file);
}

// No file has this hash. So `recover_tmp` never deletes a file with it.
const NO_HASH = "0".repeat(64);

/**
 * Files of the user in `tmp/` carry the hash that they should have. See `recover_tmp`.
 */
function user_file(place, name, expect) {
	return path.join(place.tmp, `user-${expect}-${randomBytes(4).toString("hex")}-${name.slice(-100)}`);
}

/**
 * Move a file or folder out of the synced folder, or between our own folders. Its new name is random, so nothing can
 * be there, and one rename is enough.
 */
async function take(place, from, to) {
	await retry(place, () => {
		try {
			fs.renameSync(from, to);
		} catch (error) {
			throw error.code === "ENOENT" ? changed(from) : error;
		}
	});
}

async function move_to_safety(place, from, relative) {
	// Keep the folders above it. Many folders can hold a file with the same name, for example `SKILL.md`.
	const to = path.join(place.safety, `${time_stamp(new Date())}-${randomBytes(2).toString("hex")}`, relative);
	directory(path.dirname(to), true);
	await take(place, from, to);
	return to;
}

/**
 * Delete a file in `tmp/` when it has these bytes. On Windows open it for this process alone first, so that
 * no program that still has it open can write to it after the check. Open it only for reading: Windows refuses to
 * write to a file with its "Read-only" mark.
 */
async function delete_if_unchanged(place, file, expect) {
	let hash;
	if (process.platform === "win32") {
		const fd = await retry(place, () => fs.openSync(file, fs.constants.O_RDONLY | UV_FS_O_EXLOCK));
		try {
			hash = await hash_file(null, { fd, autoClose: false });
		} finally {
			fs.closeSync(fd);
		}
	} else {
		hash = await hash_file(file);
	}
	if (hash !== expect) return false;
	await retry(place, () => fs.unlinkSync(file));
	return true;
}

/**
 * Clean `tmp/` after a stop, and at the end of a round. A download can go. A file of the user is deleted only when it
 * still has the bytes that its name says, or when it is only a second name of a file that is still in the folder. Return
 * the files that went to `safety/`, and the ones that must stay for the next round: `{ path, error }`.
 */
export async function recover_tmp(place, looks) {
	// Each leftover gets one try. There can be many, and a file that is still open now is often open for long.
	place = { ...place, waitMs: 0 };
	function name_in_folder(file) {
		// On some disks all files can have the same id. Then an edit could look like a file that is still in the folder.
		if (!place.fileIds) return undefined;
		const id = file_id(big_stat(file));
		return [...looks.keys()].find((name) => {
			const entry = looks.get(name).fileId === id && big_stat(path.join(place.root, name));
			return entry && file_id(entry) === id;
		});
	}

	const saved = [];
	const stuck = [];
	for (const name of fs.readdirSync(place.tmp)) {
		const file = path.join(place.tmp, name);
		const user = /^user-(?<hash>[0-9a-f]{64})-[0-9a-f]{8}-(?<name>.+)$/u.exec(name)?.groups;
		let inFolder;
		try {
			inFolder = name_in_folder(file);
			if (!user || inFolder) await retry(place, () => fs.rmSync(file, { force: true }));
			else if (!(await delete_if_unchanged(place, file, user.hash)))
				saved.push(await move_to_safety(place, file, user.name));
		} catch (error) {
			stuck.push({ path: inFolder ?? user?.name ?? name, error });
		}
	}
	return { saved, stuck };
}

/**
 * The full path of a relative one. Check each folder above it again: it can be a link by now, or another folder
 * than the one in the plan.
 *
 * `isHere`: this path is on the disk already. The user can have names there that sync does not make, such as
 * `con.txt` on Windows, and sync must still be able to move or delete them.
 */
function full_path(place, relative, folderFileId = null, isHere = false) {
	for (const name of relative.split("/")) {
		const message = isHere && !["", ".", ".."].includes(name) ? null : local_name_problem(name);
		if (message) throw problem("unsafe_path", message + " " + relative);
	}
	const full = path.join(place.root, relative);
	try {
		directory(path.dirname(full));
	} catch {
		throw changed(relative);
	}
	if (folderFileId !== null && file_id(big_stat(path.dirname(full))) !== folderFileId) throw changed(relative);
	return full;
}

/**
 * Check that the disk still has what the plan saw at this path.
 */
async function check(place, relative, { kind, expect, fileId, folderFileId }) {
	const full = full_path(place, relative, folderFileId, true);
	const entry = big_stat(full);
	if (kind === "folder" ? !entry?.isDirectory() : !entry?.isFile()) throw changed(relative);
	if (fileId !== null && file_id(entry) !== fileId) throw changed(relative);
	if (kind === "file" && (await retry(place, () => hash_file(full))) !== expect) throw changed(relative);
	return full;
}

/**
 * The id of the file or folder that is at this path now. Null when there is none of this kind.
 */
export function file_id_at(place, relative, kind) {
	const entry = big_stat(path.join(place.root, relative));
	const isKind = kind === "folder" ? entry?.isDirectory() : entry?.isFile();
	return isKind ? file_id(entry) : null;
}

/**
 * Open a file that goes to the cloud. It must have the bytes that the plan saw. When it changes later, reading the
 * answer fails, so no half of a newer version can go out.
 */
export async function open_to_send(place, { path: relative, hash, fileId }) {
	if (file_id_at(place, relative, "file") === null) throw changed(relative);
	// Open it before the check. A change between the two makes the check fail. This function of Node needs the `\\?\` in
	// front of a long Windows path.
	const blob = await fs.openAsBlob(path.toNamespacedPath(path.join(place.root, relative)));
	await check(place, relative, { kind: "file", expect: hash, fileId, folderFileId: null });
	return blob;
}

/**
 * Give a file from `tmp/` its name in the folder. This never replaces a file.
 *
 * On a disk without hard links it looks first and renames then. A file that is new between the two is replaced.
 */
async function put(place, file, to, limitMs) {
	await retry(
		place,
		() => {
			if (big_stat(to)) throw changed(to);
			try {
				if (place.links) fs.linkSync(file, to);
				else fs.renameSync(file, to);
			} catch (error) {
				throw error.code === "EEXIST" ? changed(to) : error;
			}
		},
		limitMs,
	);
	// A virus scanner can hold the name in `tmp/` for a moment. `recover_tmp` deletes it then at the end of the round.
	drop_file(file);
}

/**
 * Put a file from `tmp/` back. When a new file has its place, it goes to `safety/`. Return its path there.
 */
async function give_back(place, file, full, limitMs) {
	try {
		return await put(place, file, full, limitMs).catch((error) => {
			if (error.code !== "changed") throw error;
			return move_to_safety(place, file, path.relative(place.root, full));
		});
	} catch (error) {
		// It stays in `tmp/` for `recover_tmp`. `busy` or `changed` would say that nothing happened to the file.
		throw problem("waits_in_tmp", "A file could not go back to its folder: " + error.message);
	}
}

/**
 * Move a file or folder inside the synced folder, without replacing anything. Return true when a new file came to
 * `from` in the meantime.
 *
 * A plain rename of a file would replace one that is new at `to`. So a file goes to `tmp/` first, with one rename. When
 * that fails, nothing happened. Then it gets its new name. It can have two names for a moment, but never two in the
 * folder: the user or the next plan would take the second one for another file.
 *
 * `syncedHash` is for a stop in the middle. `recover_tmp` deletes a file with these bytes, and the next plan loads it
 * again. A file with other bytes goes to `safety/`.
 */
async function move(place, from, to, syncedHash) {
	const entry = big_stat(from);
	if (!entry) throw changed(from);
	// On Windows, "a.md" and "A.md" are the same file.
	const isSame = big_stat(to)?.ino === entry.ino && from.toLowerCase() === to.toLowerCase();
	if (isSame || entry.isDirectory() || !place.links) {
		await retry(place, () => {
			if (!big_stat(from)) throw changed(from);
			if (!isSame && big_stat(to)) throw changed(to);
			fs.renameSync(from, to);
		});
		return false;
	}
	if (big_stat(to)) throw changed(to);
	// Windows can let a file leave a folder in which nobody may make one. Then it could not come back. So open the folder
	// for writing first, which needs the same right.
	if (process.platform === "win32") {
		await retry(place, () => fs.closeSync(fs.openSync(path.dirname(from), fs.constants.O_RDWR)));
	}
	const file = user_file(place, path.basename(from), syncedHash ?? NO_HASH);
	await take(place, from, file);
	try {
		await put(place, file, to, AWAY_WAIT_MS);
	} catch (error) {
		throw Object.assign(error, { savedTo: await give_back(place, file, from, AWAY_WAIT_MS) });
	}
	return big_stat(from) !== undefined;
}

async function remove_file(place, action) {
	const full = await check(place, action.path, action);
	const file = user_file(place, name_of(action.path), action.expect);
	await take(place, full, file);
	const failed = await delete_if_unchanged(place, file, action.expect).then(
		(isDeleted) => (isDeleted ? null : changed(action.path)),
		(error) => error,
	);
	if (!failed) return;
	// A program changed the file in this moment, or has it open, or nobody can read it. Give it back.
	throw Object.assign(failed, { savedTo: await give_back(place, file, full) });
}

async function remove_folder(place, action) {
	const full = await check(place, action.path, action);
	const names = fs.readdirSync(full);
	if (names.some((name) => !SYSTEM_FILES.includes(name.toLowerCase()))) throw changed(action.path);
	for (const name of names) await retry(place, () => fs.unlinkSync(path.join(full, name)));
	// This never deletes a folder that has something inside.
	await retry(place, () => {
		try {
			fs.rmdirSync(full);
		} catch (error) {
			throw error.code === "ENOTEMPTY" ? changed(action.path) : error;
		}
	});
}

/**
 * Put new bytes over a file. The path has the old or the new bytes at every moment, also after a crash.
 *
 * Node cannot look at a file and replace it in one step. A program that puts a new file here right between the two
 * calls below loses it. That takes some microseconds.
 */
async function replace_file(place, action, download) {
	const full = await check(place, action.path, { ...action, kind: "file" });
	const old = user_file(place, name_of(action.path), action.expect);
	const read = big_stat(full);
	if (!read) throw changed(action.path);
	const seen = facts_of(read);
	try {
		await retry(place, () => {
			if (place.links) fs.linkSync(full, old);
			else fs.copyFileSync(full, old, fs.constants.COPYFILE_EXCL);
		});
		await retry(place, () => {
			// Many programs save with a new file and a rename. While this waits, such a file can come here, and `old` does
			// not have its bytes. So look before each try.
			const entry = big_stat(full);
			if (!entry || !same_facts(seen, facts_of(entry))) throw changed(action.path);
			// Windows never replaces a file with its "Read-only" mark. Put the mark back when the file stays.
			const isMarked = process.platform === "win32" && (entry.mode & 0o200n) === 0n;
			if (isMarked) fs.chmodSync(full, 0o666);
			try {
				fs.renameSync(download.file, full);
			} catch (error) {
				if (isMarked && fs.existsSync(full)) fs.chmodSync(full, 0o444);
				throw error;
			}
		});
	} catch (error) {
		drop_file(old);
		throw error.code === "ENOENT" ? changed(action.path) : error;
	}

	// The new bytes are there, so this action worked. When a program holds the old file open for long, or nobody can
	// read it, `recover_tmp` looks at it in the next round.
	const isDeleted = await delete_if_unchanged(place, old, action.expect).catch(() => true);
	if (isDeleted) return { hasNew: false };
	if (place.selectedFile) return { hasNew: false, savedTo: await move_to_safety(place, old, action.path) };
	// A program wrote between the check and the rename. Its bytes are in the old file, so keep them as a
	// conflict copy.
	const name = make_conflict_name(name_of(action.path), "file", place.device, new Date());
	await give_back(place, old, path.join(path.dirname(full), name)).catch(() => {
		// It stays in `tmp/`, and `recover_tmp` saves it.
	});
	return { hasNew: true };
}

/**
 * Do one local action of the plan. Return the new file id for `after_action`, the changes for `looks`, so that
 * the next plan needs no scan, and what else happened: `savedTo` is a new path in `safety/`, `hasNew` a new file that
 * is not in `looks`. `download` is the answer of `save_download` for a `write`, and `syncedHash` the hash of the file
 * after the last sync.
 *
 * It throws a problem with the code `changed` when the disk is not as the plan saw it: plan again. The code
 * `busy` means that a program holds the file: leave this path alone until the next round. With both, the action did
 * nothing, but the problem has `savedTo` when an edit went to `safety/` all the same. After any other error nobody
 * knows how far the action came. No file is lost then: it is in the folder, in `tmp/` or in `safety/`.
 */
export async function do_local_action(place, action, looks, download, syncedHash) {
	const target = action.to ?? action.path;
	let savedTo;
	let hasNew = false;
	switch (action.do) {
		case "make-folder": {
			const full = full_path(place, target, action.folderFileId);
			try {
				await retry(place, () => fs.mkdirSync(full));
			} catch (error) {
				throw error.code === "EEXIST" ? changed(target) : error;
			}
			break;
		}
		case "write":
			if (action.expect === null) {
				await put(place, download.file, full_path(place, target, action.folderFileId));
			} else {
				({ hasNew, savedTo } = await replace_file(place, action, download));
			}
			break;
		case "rename":
		case "park":
		case "set-aside":
			hasNew = await move(
				place,
				await check(place, action.from, { ...action, folderFileId: null }),
				full_path(place, target, action.folderFileId),
				syncedHash,
			);
			break;
		case "remove":
			await remove_file(place, action);
			break;
		case "remove-folder":
			await remove_folder(place, action);
			break;
		case "to-safety":
			savedTo = await move_to_safety(place, await check(place, action.path, action), action.path);
			break;
		default:
			throw new Error("Not a local action: " + action.do);
	}

	const changes = [];
	const isGone = ["remove", "remove-folder", "to-safety"].includes(action.do);
	if (isGone || action.from !== undefined) {
		const old = action.from ?? action.path;
		for (const [file, look] of action.kind === "file" ? [[old, looks.get(old)]] : looks) {
			if (look === undefined || (file !== old && !file.startsWith(old + "/"))) continue;
			changes.push({ in: "looks", id: file, row: null });
			if (!isGone) changes.push({ in: "looks", id: target + file.slice(old.length), row: look });
		}
		return { fileId: null, changes, savedTo, hasNew };
	}

	// Sync made this itself, so it is quiet from the start.
	const full = path.join(place.root, target);
	const entry = big_stat(full);
	if (!entry) return { fileId: null, changes, savedTo, hasNew };
	const look =
		action.do === "make-folder"
			? { kind: "folder", fileId: file_id(entry), since: 0, skippedInside: false }
			: { kind: "file", ...facts_of(entry), since: 0, ...(await read_content(full, Number(entry.size))) };
	changes.push({ in: "looks", id: target, row: look });
	return { fileId: place.fileIds ? look.fileId : null, changes, savedTo, hasNew };
}
