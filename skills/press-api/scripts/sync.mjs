// One round of a sync: make a local folder equal to a cloud folder. One-way: nothing is sent to the cloud.
//
// `sync-plan.mjs` decides what to do, `sync-files.mjs` does it on the disk, and `sync-state.mjs` remembers it.
// This file asks the server, runs the actions, and stops when it is not sure that both folders are the right ones.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { directory, lock, problem, stat } from "./download-files.mjs";
import { BATCH_SIZE, failure, local_failure, MAX_ATTEMPTS, open_source, transfer } from "./download.mjs";
import {
	do_local_action,
	finish_move,
	hidden_reason,
	is_skipped_name,
	local_tree,
	make_conflict_name,
	open_place,
	QUIET_MS,
	recover_tmp,
	save_download,
	scan_folder,
	SKIPPED_NAMES,
} from "./sync-files.mjs";
import { after_action, before_action, plan_sync } from "./sync-plan.mjs";
import { open_state } from "./sync-state.mjs";

const STATE_END = ".bonobo-sync";
// The server answers at most 100 paths per files/stat call.
const STAT_BATCH_SIZE = 100;
const TRANSFERS = 4;
// How often one look at the folder waits for files that somebody is writing. A round can look more than one time.
const MAX_WAITS = 3;
// How often an action may find another disk than the plan saw. After that, the next round tries again.
const MAX_CHANGED = 3;

// These notes can go away by themselves. The round is not complete while there is one.
const WAITING = ["pending", "busy", "changed", "cannot-read", "not-downloaded"];

// Agents on this computer follow these files, and other people can write them.
const AGENT_FILE = /(?:^|\/)(?:agents\.md|\.agents\/.+|[^/]+\.(?:sh|ps1|bat|cmd|[cm]?js|ts|py))$/iu;

function is_state_folder(folder) {
	const end = path.extname(folder);
	return (process.platform === "win32" ? end.toLowerCase() : end) === STATE_END;
}

/**
 * Check the place of the synced folder and return its real path. Two syncs that share files would answer each
 * other's changes for ever.
 */
function check_destination(destination) {
	// Make no folder before the place is checked. So start at the nearest folder that is there.
	let existing = path.resolve(destination);
	const names = [];
	while (!stat(existing)) {
		const parent = path.dirname(existing);
		if (parent === existing) throw problem("unsafe_path", "There is no disk at " + existing);
		names.unshift(path.basename(existing));
		existing = parent;
	}
	directory(existing);
	destination = path.join(fs.realpathSync.native(existing), ...names);
	if (path.dirname(destination) === destination) {
		throw problem("unsafe_path", "Choose a destination below the filesystem root.");
	}
	// The real path can start with another root than the given one: a network drive Z: is a \\server\share.
	for (let folder = destination; folder !== path.dirname(folder); folder = path.dirname(folder)) {
		if (is_state_folder(folder)) {
			throw problem("unsafe_path", "Choose a destination outside the state folder of a sync: " + folder);
		}
		if (folder !== destination && stat(folder + STATE_END)) {
			throw problem("unsafe_path", "Choose a destination outside another synced folder: " + folder);
		}
	}
	directory(path.dirname(destination), true);
	return destination;
}

export async function sync_folder({ origin, source, destination, device, exclude, post }) {
	const report = {
		status: "running",
		source,
		destination,
		actions: {},
		bytes: 0,
		retries: 0,
		agentFiles: [],
		safety: [],
		notes: [],
	};
	const { request, root_id, identify } = open_source({ origin, source, post, record, report });
	let close;
	let state;
	let place;
	let settings;
	let skipped;
	let rootId;
	let unsure = [];
	let skippedFileIds = new Set();
	let lastProgress = 0;
	const fetched = new Map();
	// Complete downloads in `tmp/`, by item id.
	const downloads = new Map();
	// Items and paths that this round leaves alone, with the note for the report.
	const left = new Map();
	const changedCounts = new Map();
	// The problem when the disk has no space for the new files. Then nothing more is loaded in this round, but all other
	// actions still run: a file whose access is lost must go.
	let noSpace = null;
	let isSizeShown = false;

	function record(error, where, attempt, retry) {
		const { stage, code, status, message } = error;
		process.stderr.write(JSON.stringify({ path: where, stage, attempt, code, status, message, retry }) + "\n");
		error.recorded = true;
	}

	/**
	 * A missing, empty or other folder must not look like a folder in which the user deleted everything.
	 */
	function check_folder(saved) {
		const help =
			" Put the folder back. To start a new sync, first rename " +
			destination +
			STATE_END +
			". Its folder safety can hold files of yours.";
		if (!stat(destination)) throw problem("folder_lost", "The synced folder is missing: " + destination + "." + help);
		directory(destination);
		place = open_place(destination, destination + STATE_END, settings.device);
		const hasFiles = [...state.base.values()].some((row) => row.here && !row.skipped);
		if (hasFiles && fs.readdirSync(destination).length === 0) {
			throw problem("folder_lost", "The synced folder is empty: " + destination + "." + help);
		}
		if (place.rootFileId !== saved.rootFileId) {
			throw problem("folder_lost", "Another folder is now at " + destination + "." + help);
		}
	}

	/**
	 * Check who syncs which cloud folder. With a key of another person or workspace, or with another folder, all files
	 * here would look deleted.
	 */
	async function open_round() {
		const identity = await identify();
		const saved = state.about.get("sync");
		settings = { device: device ?? saved?.device ?? "pc", exclude: exclude ?? saved?.exclude ?? [] };
		if (saved) {
			for (const [key, what] of [
				["origin", "The server"],
				["organizationId", "The organization of the key"],
				["workspaceId", "The workspace of the key"],
				["sponsorUserId", "The person of the key"],
				["serviceAccountId", "The service account of the key"],
				["rootId", "The workspace folder at " + source],
			]) {
				if (identity[key] === saved.identity[key]) continue;
				const help = " Use the key and the folder of the last sync, or give another local folder with --to.";
				const message = what + " is not the one that was synced here before. Nothing was changed.";
				throw problem("other_source", message + help);
			}
			check_folder(saved);
		} else {
			directory(destination, true);
			place = open_place(destination, destination + STATE_END, settings.device);
		}
		const about = { identity, rootFileId: place.rootFileId, ...settings };
		if (!isDeepStrictEqual(saved, about)) state.save([{ in: "about", id: "sync", row: about }]);
		rootId = identity.rootId;
		skipped = [...SKIPPED_NAMES, ...settings.exclude];
	}

	/**
	 * Clean up after a round that was stopped in the middle.
	 */
	async function recover() {
		const { saved, busy } = await recover_tmp(place, state.looks);
		report.safety.push(...saved);
		for (const name of busy) report.notes.push({ why: "busy", path: name });
		const move = state.about.get("move");
		if (!move) return;
		await finish_move(place, move);
		state.save([{ in: "about", id: "move", row: null }]);
	}

	function cloud_item(item) {
		const { nodeId: id, name, kind, locked, status, contentVersion, restricted, readOnly, parentNodeId } = item ?? {};
		const isRow =
			[id, name].every((text) => typeof text === "string" && text) &&
			["file", "folder"].includes(kind) &&
			typeof locked === "boolean";
		if (!isRow) throw failure("files/list", "invalid_response", "Incomplete item in the folder listing.");
		const itemState = locked ? "locked" : status === "pending" ? "pending" : "ready";
		const needsVersion = kind === "file" && itemState === "ready";
		if (parentNodeId === undefined || (needsVersion && typeof contentVersion !== "string")) {
			throw failure("files/list", "old_server", "This server does not support sync yet.");
		}
		return {
			id,
			kind,
			// Null is the synced folder itself. The top of a workspace has no id.
			parentId: parentNodeId === rootId ? null : parentNodeId,
			name,
			state: itemState,
			version: needsVersion ? contentVersion : null,
			readOnly: readOnly === true,
			restricted: restricted === true,
			// A state folder in the synced folder would stop the next round.
			hidden: is_state_folder(name) ? "skipped" : hidden_reason(name, skipped),
			size: Number.isFinite(item.size) ? item.size : 0,
		};
	}

	/**
	 * Leave out the items whose folder is not in the list. A folder can move while the list runs, and then its items
	 * come without it.
	 */
	function connected(items) {
		const known = new Map([[null, true]]);
		function reaches_root(id) {
			if (known.has(id)) return known.get(id);
			known.set(id, false);
			const item = items.get(id);
			const reaches = item !== undefined && reaches_root(item.parentId);
			known.set(id, reaches);
			return reaches;
		}
		return new Map([...items].filter(([id]) => reaches_root(id)));
	}

	async function list_cloud() {
		const items = new Map();
		for (let cursor = null, isDone = false; !isDone;) {
			const page = await request("files/list", { path: source, recursive: true, limit: 100, cursor });
			const hasNext = page?.cursor && page.cursor !== cursor;
			if (!Array.isArray(page?.items) || typeof page.isDone !== "boolean" || (!page.isDone && !hasNext)) {
				throw failure("files/list", "invalid_response", "Incomplete folder listing.");
			}
			for (const item of page.items) items.set(item?.nodeId, cloud_item(item));
			({ cursor, isDone } = page);
		}
		// Another folder can take the path while the list runs.
		if ((await root_id(state.about.get("sync").identity.workspaceId)) !== rootId) {
			throw failure("source", "source_changed", "The workspace folder changed while it was listed.");
		}
		return connected(items);
	}

	/**
	 * The path of an item in the cloud, relative to the synced folder.
	 */
	function cloud_path(id) {
		const names = [];
		for (let item = state.cloud.get(id); item; item = state.cloud.get(item.parentId)) names.unshift(item.name);
		return names.join("/");
	}

	/**
	 * Read what the cloud has now. An item that one list does not show is not always gone: it can move while the
	 * list runs. So ask for its path, and list a second time, before its local file is removed.
	 */
	async function read_cloud() {
		let items = await list_cloud();
		const is_gone = (item) => state.base.has(item.id) && !items.has(item.id);
		// A list never enters a locked folder. Its items are gone for this caller.
		function is_below_locked(item) {
			for (let current = item; current; current = state.cloud.get(current.parentId)) {
				if (items.get(current.id)?.state === "locked") return true;
			}
			return false;
		}
		const asked = [...state.cloud.values()].filter((item) => is_gone(item) && !is_below_locked(item));
		const kept = [];
		let isUnsure = false;
		for (let start = 0; start < asked.length; start += STAT_BATCH_SIZE) {
			const batch = asked.slice(start, start + STAT_BATCH_SIZE);
			const paths = batch.map((item) => (source === "/" ? "/" : source + "/") + cloud_path(item.id));
			const answers = (await request("files/stat", { paths }))?.items;
			if (answers?.length !== batch.length) {
				throw failure("files/stat", "invalid_response", "Incomplete answer about paths.");
			}
			for (const [index, item] of batch.entries()) {
				if (answers[index].item?.nodeId === item.id && !answers[index].item.locked) kept.push(item);
				else isUnsure = true;
			}
		}
		if (isUnsure) items = new Map([...items, ...(await list_cloud())]);
		for (const item of kept) if (!items.has(item.id)) items.set(item.id, item);
		items = connected(items);

		const changes = [];
		for (const [id, item] of items) {
			if (!isDeepStrictEqual(state.cloud.get(id), item)) changes.push({ in: "cloud", id, row: item });
		}
		for (const id of state.cloud.keys()) if (!items.has(id)) changes.push({ in: "cloud", id, row: null });
		state.save(changes);
	}

	/**
	 * Look at the folder until nothing in it is changing, but not for ever.
	 */
	async function read_local() {
		for (let turn = 0; ; turn++) {
			const now = Date.now();
			const scan = await scan_folder(destination, state.looks, now, skipped);
			state.save(scan.changes);
			({ unsure } = scan);
			skippedFileIds = place.fileIds ? scan.skippedFileIds : new Set();
			let wait = 0;
			for (const [file, look] of state.looks) {
				if (look.kind === "folder" && is_state_folder(file)) {
					throw problem("unsafe_path", "The destination holds another synced folder: " + file);
				}
				wait = Math.max(wait, (look.missingSince ?? look.since) + QUIET_MS - now);
			}
			if (wait <= 0 || turn === MAX_WAITS) return;
			process.stderr.write("Waiting " + Math.ceil(wait / 1000) + "s for files that changed just now.\n");
			await sleep(wait);
		}
	}

	/**
	 * Mark the rows with a skipped name, in the cloud or here, and the rows inside such a folder. The list of names can
	 * be another one than in the last round, and a name that is skipped now must not look deleted.
	 */
	function mark_skipped() {
		const known = new Map();
		function is_skipped(id) {
			if (known.has(id)) return known.get(id);
			// After a stop, two folders can name each other as parent.
			known.set(id, false);
			const row = state.base.get(id);
			const places = row === undefined ? [] : [row, row.localPlace ?? row];
			const answer = places.some(
				({ parentId, name }) => name.split("/").some((part) => is_skipped_name(part, skipped)) || is_skipped(parentId),
			);
			known.set(id, answer);
			return answer;
		}
		const changes = [];
		for (const [id, row] of state.base) {
			if (row.skipped !== is_skipped(id)) changes.push({ in: "base", id, row: { ...row, skipped: !row.skipped } });
		}
		state.save(changes);
	}

	/**
	 * Load nothing when the disk is too small for all new files of the plan.
	 */
	function check_space(writes) {
		if (writes.length === 0) return;
		let bytes = 0;
		for (const { id } of writes) bytes += state.cloud.get(id).size;
		const { bavail, bsize } = fs.statfsSync(place.tmp);
		const sizes =
			writes.length + " files to download, " + bytes + " bytes. Free on the disk: " + bavail * bsize + " bytes.";
		if (bytes > bavail * bsize) noSpace = problem("disk_full", "The disk is too small. " + sizes);
		else if (!isSizeShown) process.stderr.write(sizes + "\n");
		isSizeShown = true;
	}

	/**
	 * Get the bytes for these actions into `tmp/`. An item that fails is left for the next round.
	 */
	async function download(actions) {
		for (let attempt = 1; actions.length > 0; attempt++) {
			if (attempt > 1) await sleep(250 * 2 ** (attempt - 2));
			const paths = actions.map((action) => action.path);
			const body = { fileNodeIds: actions.map((action) => action.id), savedOnly: true };
			const signed = await request("files/download-urls", body, paths);
			if (!Array.isArray(signed?.items) || !Array.isArray(signed.errors)) {
				throw failure("files/download-urls", "invalid_response", "Incomplete answer about download links.");
			}
			const links = new Map([...signed.items, ...signed.errors].map((link) => [link?.fileNodeId, link]));

			const queue = [...actions];
			const again = [];
			async function work() {
				for (let action = queue.shift(); action; action = queue.shift()) {
					const link = links.get(action.id);
					try {
						if (link?.errorCode) throw failure("sign", link.errorCode, "No download link: " + link.message);
						if (!link?.url || !Number.isFinite(link.expiresAt) || typeof link.contentVersion !== "string") {
							throw failure("sign", "invalid_response", "Incomplete download link.");
						}
						const save = (_item, chunks, size) => save_download(place, chunks, size);
						const saved = await transfer(origin, link, action, { save });
						downloads.set(action.id, { ...saved, version: link.contentVersion });
						report.bytes += saved.size;
					} catch (cause) {
						const error = cause.stage ? cause : local_failure(cause);
						if (error.code === "ENOSPC") {
							noSpace = error;
							return;
						}
						const isOver = ["permission_denied", "not_found", "invalid_response"].includes(error.code);
						const retry = attempt < MAX_ATTEMPTS && !isOver;
						record(error, action.path, attempt, retry);
						if (retry) again.push(action);
						else left.set(action.id, { why: "not-downloaded", path: action.path });
					}
				}
			}
			const workers = await Promise.allSettled(Array.from({ length: TRANSFERS }, work));
			for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
			report.retries += again.length;
			actions = again;
		}
	}

	function drop_download(id) {
		const saved = downloads.get(id);
		if (saved) fs.rmSync(saved.file, { force: true });
		downloads.delete(id);
	}

	// A local file that sync does not know has no id, and `set-aside` names it only in `from`.
	const key_of = (action) => action.id ?? action.path ?? action.from;
	const needs_bytes = ({ do: what, id }) => ["write", "fetch"].includes(what) && !downloads.has(id);
	/**
	 * This action must wait for the next round.
	 */
	const is_left = (action) => left.has(key_of(action)) || (noSpace !== null && needs_bytes(action));

	/**
	 * Do one action. Return false when the plan is old: something on the disk is not as the plan saw it.
	 */
	async function run(action) {
		const { base, cloud, looks } = state;
		const { id } = action;
		if (action.do === "fetch") {
			const { version, hash } = downloads.get(id);
			fetched.set(id, { version, hash });
			drop_download(id);
			state.save(after_action(action, { version, hash }, base, cloud));
			return true;
		}
		if (["forget", "settle", "join"].includes(action.do)) {
			state.save(after_action(action, {}, base, cloud));
			return true;
		}

		const saved = downloads.get(id);
		const before = before_action(action, base, cloud, saved);
		const undo = before.map((change) => ({ ...change, row: base.get(change.id) ?? null }));
		// A file moves in two steps: its new name, then the end of the old one. A stop between them leaves both.
		const { from, to } = action;
		const moved = { in: "about", id: "move", row: null };
		state.save([...before, action.kind === "file" && to !== undefined ? { ...moved, row: { from, to } } : moved]);
		let done;
		try {
			done = await do_local_action(place, action, looks, saved);
		} catch (error) {
			if (!["changed", "busy"].includes(error.code)) throw error;
			if (error.savedTo) report.safety.push(error.savedTo);
			// The action did nothing, so it must not look started. Some programs put the old time back after an edit, and
			// then a scan does not see it. So let the next scan read this file again.
			const seen = looks.get(from ?? action.path);
			const isOld = error.code === "changed" && seen?.hash;
			const reread = isOld ? [{ in: "looks", id: from ?? action.path, row: { ...seen, hash: null } }] : [];
			state.save([...undo, moved, ...reread]);
			const key = key_of(action);
			const count = (changedCounts.get(key) ?? 0) + 1;
			changedCounts.set(key, count);
			if (error.code === "busy" || count === MAX_CHANGED) {
				left.set(key, { why: error.code, path: action.path ?? from });
			}
			return false;
		} finally {
			drop_download(id);
		}
		const rows = after_action(action, { ...saved, fileId: done.fileId }, base, cloud);
		state.save([...rows, ...done.changes, moved]);
		if (done.savedTo) report.safety.push(done.savedTo);
		// A rename can turn a file into one that agents follow, also a file inside a renamed folder.
		const named = done.changes.filter(({ row }) => row?.kind === "file" && ["write", "rename"].includes(action.do));
		for (const { id: file } of named) if (AGENT_FILE.test(file)) report.agentFiles.push(file);
		return !done.hasCopy;
	}

	/**
	 * Do the actions of one plan. Return false when the folder must be read again before the next plan.
	 */
	async function run_all(actions) {
		for (const [index, action] of actions.entries()) {
			if (needs_bytes(action) && !is_left(action)) {
				const rest = actions.slice(index).filter((each) => needs_bytes(each) && !is_left(each));
				check_space(rest.filter((each) => each.do === "write"));
				if (!noSpace) await download(rest.slice(0, BATCH_SIZE));
			}
			if (is_left(action)) continue;
			if (!(await run(action))) return false;
			report.actions[action.do] = (report.actions[action.do] ?? 0) + 1;
			if (Date.now() - lastProgress < 1000) continue;
			lastProgress = Date.now();
			process.stderr.write((report.actions.write ?? 0) + " files saved, " + report.bytes + " bytes loaded.\n");
		}
		return true;
	}

	/**
	 * Plan and act until both sides are the same. Return the last plan, with its notes.
	 */
	async function run_plans() {
		const { base, cloud, looks } = state;
		for (;;) {
			const now = Date.now();
			const tree = local_tree(place, looks, unsure, now);
			const plan = plan_sync({
				base,
				cloud,
				...tree,
				twoWay: false,
				caseSensitive: place.caseSensitive,
				skippedFileIds,
				fetched,
				conflict_name: (name, kind) => make_conflict_name(name, kind, settings.device, new Date()),
				park_name: (id) => ".bonobo-parked-" + createHash("sha256").update(id).digest("hex").slice(0, 16),
			});
			const actions = plan.actions.filter((action) => !is_left(action));
			if (actions.length === 0 && noSpace) throw noSpace;
			if (actions.length === 0) return { ...plan, ...tree };
			if (!(await run_all(actions))) await read_local();
		}
	}

	try {
		destination = check_destination(destination);
		report.destination = destination;
		if (/[\\/](?:onedrive|dropbox|google drive|my drive)[^\\/]*[\\/]/iu.test(destination)) {
			process.stderr.write("Warning: another sync program works in this folder too. Choose a folder outside it.\n");
		}
		directory(destination + STATE_END, true);
		close = await lock(destination + STATE_END, "Another sync is writing this destination.");
		state = await open_state(path.join(destination + STATE_END, "state.sqlite"));
		await open_round();
		process.stderr.write(JSON.stringify(report.workspace) + "  " + source + " -> " + destination + "\n");
		await recover();
		await read_cloud();
		mark_skipped();
		await read_local();
		const { notes, local } = await run_plans();

		const waiting = local.filter((entry) => entry.busy).map(({ path }) => ({ why: "busy", path }));
		for (const note of [...notes, ...unsure, ...waiting, ...left.values()]) {
			report.notes.push({ why: note.why, path: note.path ?? cloud_path(note.id) });
		}
		report.status = report.notes.some((note) => WAITING.includes(note.why)) ? "partial" : "complete";
		return { report, exitCode: report.status === "complete" ? 0 : 1 };
	} catch (cause) {
		const isFull = cause.code === "ENOSPC";
		const known = isFull ? problem("disk_full", "The disk is full. Make space and sync again.") : cause;
		const error = known.stage ? known : local_failure(known);
		if (!error.recorded) record(error, source, 1, false);
		report.status = "stopped";
		report.message = error.message;
		report.runError = { stage: error.stage, code: error.code, status: error.status, message: error.message };
		return { report, exitCode: error.code === "network_error" ? 3 : 1 };
	} finally {
		for (const id of downloads.keys()) drop_download(id);
		state?.close();
		await close?.();
	}
}
