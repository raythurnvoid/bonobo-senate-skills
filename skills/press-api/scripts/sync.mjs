// One round of a sync: make a local folder equal to a cloud folder. One-way: nothing is sent to the cloud. Two-way: the
// changes of the user go to the cloud too, but only while no other person can open the workspace, and never together
// with a private space.
//
// `sync-plan.mjs` decides what to do, `sync-files.mjs` does it on the disk, `sync-send.mjs` in the cloud, and
// `sync-state.mjs` remembers it.
// This file asks the server, runs the actions, and stops when it is not sure that both folders are the right ones.
//
// One rule holds for every item that cannot be done now, for example an open file: it never stops, hides or delays the
// others for long. The round always ends, frees the lock, and names each such item with its reason.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { directory, lock, problem, stat } from "./download-files.mjs";
import { BATCH_SIZE, failure, local_failure, MAX_ATTEMPTS, open_source, transfer } from "./download.mjs";
import {
	do_local_action,
	drop_file,
	file_id_at,
	hidden_reason,
	is_skipped_name,
	local_tree,
	make_conflict_name,
	open_place,
	pause,
	QUIET_MS,
	recover_tmp,
	save_download,
	scan_folder,
	SKIPPED_NAMES,
} from "./sync-files.mjs";
import { after_action, before_action, plan_sync } from "./sync-plan.mjs";
import { is_send, open_sender, send_kind } from "./sync-send.mjs";
import { open_state } from "./sync-state.mjs";

const STATE_END = ".bonobo-sync";
// The server answers at most 100 paths per files/stat call.
const STAT_BATCH_SIZE = 100;
const TRANSFERS = 4;
// A download may be silent for this long. The second number is for a round that has waited enough.
const [SILENT_MS, SHORT_SILENT_MS] = [30_000, 10_000];
// How often one look at the folder waits for files that somebody is writing. A round can look more than one time.
const MAX_WAITS = 3;
// How often an action may find another disk than the plan saw. After that, the next round tries again.
const MAX_CHANGED = 3;
// How often one round reads the cloud again because it changed while sync was sending.
const MAX_CLOUD_READS = 3;
const HOUR_MS = 60 * 60_000;
// Two looks this far apart must say that the synced folder is locked before its copies go. A manager often makes
// a private space first and adds the people after that.
const LOCKED_MS = 15 * 60_000;

// These notes can go away by themselves. The round is not complete while there is one.
const WAITING = [
	"folder-not-empty",
	"pending",
	"busy",
	"changed",
	"cannot-read",
	"not-downloaded",
	"no-space",
	"failed",
	"not-sent",
	"waits-for-yes",
	"cloud-busy",
];

// Local changes with these notes can never go to the cloud as they are. "only-here" is something inside such a folder.
const NEVER_SENT = ["bad-name", "empty", "not-text", "text-too-big", "read-only", "refused", "only-here"];

// Agents on this computer follow these files, and other people can write them.
const AGENT_FILE = /(?:^|\/)(?:agents\.md|\.agents\/.+|[^/]+\.(?:sh|ps1|bat|cmd|[cm]?js|ts|py))$/iu;

// Why the server says that another person can open the workspace, or that the item is in a private space.
const SHARED = {
	not_personal: "it is not in your personal organization, so other people can be invited",
	public_link: "a file in it has a public link",
	restricted_folder: "an item that you changed is in a private space, and sync sends nothing there",
};

function is_state_folder(folder) {
	const end = path.extname(folder);
	return (process.platform === "win32" ? end.toLowerCase() : end) === STATE_END;
}

/**
 * Say if a failed call to the API belongs to the whole round. Then the round stops.
 *
 * One file can break a call that asks for many files, and then the server answers 5xx. Everything else that a failed
 * call can say is about the key, the network, the pace, or a server that sync does not understand.
 */
function stops_round(error) {
	return !(error.status >= 500);
}

/**
 * The note in the report for an item that waits for the next round. `failed` has the code of the error.
 */
function note_of(error, where, other = "failed") {
	const why = { busy: "busy", changed: "changed", ENOSPC: "no-space" }[error.code] ?? other;
	return { why, path: where, ...(why === "failed" ? { code: local_failure(error).code } : {}) };
}

/**
 * Check the place of the synced folder and return its real path. Two syncs that share files would answer each
 * other's changes for ever.
 */
function check_destination(destination) {
	// Make no folder before the place is checked. So start at the nearest folder that is there.
	let existing = path.resolve(destination);
	const names = [];
	if (stat(existing)?.isFile()) {
		names.push(path.basename(existing));
		existing = path.dirname(existing);
	}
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

/**
 * `twoWay`: also send local changes. Only the first sync of a folder can set it. `yes`: the user accepts the questions
 * of the last round. `content_type` gives the type of an upload by its name.
 */
export async function sync_folder({
	origin,
	source,
	destination,
	device,
	exclude,
	twoWay,
	yes,
	post,
	content_type,
	connect,
}) {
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
	let client;
	let request;
	let selectedFile;
	let firstItem;
	let sourceIsPrivate;
	let connecting = false;
	let close;
	let state;
	let place;
	let settings;
	let skipped;
	let rootId;
	// True when the caller lost the synced folder itself. Then its copies go, and nothing is read from the cloud.
	let rootLost = false;
	let unsure = [];
	let skippedFileIds = new Set();
	let lastProgress = 0;
	const fetched = new Map();
	// The answers of this round to the question if a gone file is in the Trash, by item id.
	const inTrash = new Map();
	// Complete downloads in `tmp/`, by item id.
	const downloads = new Map();
	// Items and paths that this round leaves alone, with the note for the report.
	const left = new Map();
	// Leave these items for the next sync. Report what their job knows once for the whole group.
	const unfinished = new Map();
	// The notes for files that are stuck in `tmp/`.
	let leftovers = [];
	const changedCounts = new Map();
	// The problem when no file can be loaded: the disk has no space, or nothing comes from the server. Then nothing more
	// is loaded in this round, but all other actions still run: a file whose access is lost must go.
	let noLoads = null;
	let isSizeShown = false;
	// Only for two-way.
	let sender = null;
	// What the server does not take any more in this round: "all", "text" or "upload", with its reason.
	const stops = new Map();
	// How often the cloud was not as the plan saw it, by item.
	const againCounts = new Map();
	let isCloudOld = false;
	// Files that were at another place when their download started. Read the cloud again one time for each of them.
	const movedIds = new Set();
	const accepted = new Set();
	let cloudReads = 0;
	let sent = 0;

	function record(error, where, attempt, retry) {
		const { stage, code, status, message } = error;
		process.stderr.write(JSON.stringify({ path: where, stage, attempt, code, status, message, retry }) + "\n");
		error.recorded = true;
	}

	/**
	 * An action failed. A full disk is a problem of all loads. Every other problem belongs to this item alone: it waits
	 * for the next round, and the others go on.
	 */
	function leave(action, error, why) {
		if (error.code === "ENOSPC") noLoads = error;
		left.set(key_of(action), note_of(error, action.path ?? action.from ?? cloud_path(action.id), why));
	}

	// Keep the state and any unsent files. Putting the old folder back must not restart this sync.
	function stop_sync() {
		if (!state.about.has("stopped")) state.save([{ in: "about", id: "stopped", row: true }]);
		const unsent = state.about.get("unsent");
		throw problem(
			selectedFile ? "file_lost" : "folder_lost",
			"Sync stopped because the selected item was removed or replaced. Keep " +
				destination +
				STATE_END +
				" and its safety folder. To start again, rename that state folder and use an empty destination." +
				(unsent ? " Changes that were not sent: " + unsent + "." : ""),
		);
	}

	function check_root() {
		const saved = state.about.get("sync");
		const root = selectedFile ? path.dirname(destination) : destination;
		const entry = stat(root);
		if (
			!entry?.isDirectory() ||
			(saved.rootFileId !== null && file_id_at({ root }, "", "folder") !== saved.rootFileId)
		) {
			// A missing drive or parent is not a removal of this selection.
			directory(destination + STATE_END);
			stop_sync();
		}
		return entry.ctimeMs;
	}

	function missing_file() {
		if (!selectedFile) return false;
		const entry = stat(destination);
		if (entry && !entry.isFile()) throw problem("unsafe_path", "Choose a regular file: " + destination);
		const row = state.base.get(state.about.get("sync").identity.rootId);
		// Replacing an existing file never removes its name. An interrupted first download can still be missing.
		return !entry && row?.here && (!row.leaving || (row.writing && row.localHash !== null));
	}

	async function check_selection() {
		const stamp = check_root();
		if (!missing_file()) return stamp;
		// Editors can remove the old name briefly before putting the saved file in its place.
		await sleep(QUIET_MS);
		check_root();
		if (missing_file()) stop_sync();
	}

	/**
	 * The caller cannot open the synced folder at its path. Return only when the server said two times, at least 15
	 * minutes apart, that this folder is locked. Every other answer stops the round and changes nothing.
	 */
	async function check_locked(error, id) {
		if (!["permission_denied", "missing_folder"].includes(error.code)) throw error;
		// By path, everything inside a locked folder is "denied", also a name that does not exist. A folder that moved is
		// "missing". Only the answer by id is about this folder.
		const { items, errors } = (await request("files/download-urls", { fileNodeIds: [id], savedOnly: true })) ?? {};
		const isLocked =
			items?.length === 0 &&
			errors?.length === 1 &&
			errors[0]?.fileNodeId === id &&
			errors[0].errorCode === "permission_denied";
		if (!isLocked) {
			state.save([{ in: "about", id: "locked", row: null }]);
			throw error;
		}

		const now = Date.now();
		// A time in the future means that the clock was wrong. Start again then.
		if (!(state.about.get("locked")?.since <= now)) state.save([{ in: "about", id: "locked", row: { since: now } }]);
		const end = state.about.get("locked").since + LOCKED_MS;
		if (now < end) {
			const message =
				`You cannot open the workspace folder of this sync any more. Nothing was changed. If this is still so ` +
				`after ${new Date(end).toLocaleString()}, the next sync deletes the copies in ${destination}. Files that ` +
				`you changed or made there go to ${destination}${STATE_END}/safety. ` +
				"Is this a mistake? Ask a manager of the folder or the workspace.";
			throw failure(error.stage, "permission_denied", message, 403);
		}
		rootLost = true;
	}

	/**
	 * Check who syncs which cloud folder. With a key of another person or workspace, or with another folder, all files
	 * here would look deleted.
	 */
	async function open_round() {
		const saved = state.about.get("sync");
		selectedFile = saved?.selectedFile;
		if (state.about.has("stopped")) stop_sync();
		if (saved) await check_selection();
		const isTwoWay = saved ? (saved.twoWay ?? false) : twoWay;
		if (twoWay && !isTwoWay) {
			const target = selectedFile ? "an unused file path" : "a new empty folder";
			throw problem("one_way", "This sync stays one-way. For a two-way sync, choose " + target + " with --to.");
		}
		// A local stop must work even when the key is missing.
		connecting = true;
		if (connect) ({ origin, post } = connect());
		connecting = false;
		client = open_source({ origin, source, post, record, report });
		request = client.request;
		const caller = await client.identify_key(["files:list", "files:download", ...(isTwoWay ? ["files:write"] : [])]);
		if (isTwoWay && caller.serviceAccountId !== null) {
			throw problem("wrong_key", "A two-way sync needs a personal key, not the key of a service account.");
		}
		let rootError = null;
		// Only the top folder says whether the source is inside a private space.
		const top = "/" + source.split("/")[1];
		firstItem = await client.root_item(caller.workspaceId, top).catch((error) => {
			if (!saved) throw error;
			rootError = error;
			return null;
		});
		sourceIsPrivate = firstItem?.inPrivateSpace === true;
		if (isTwoWay && sourceIsPrivate) {
			throw problem(
				"private_space",
				JSON.stringify(top) +
					" is a private space. A two-way sync does not read private spaces, because their texts could go to an open " +
					"folder. Nothing was changed. Use a one-way sync: leave out --two-way and choose an unused path with --to.",
			);
		}
		const identity = { ...caller, rootId: firstItem?.nodeId ?? saved.identity.rootId };
		if (!saved && firstItem.kind === "file") selectedFile = path.basename(destination);
		settings = {
			device: device ?? saved?.device ?? "pc",
			exclude: exclude ?? saved?.exclude ?? [],
			twoWay: isTwoWay,
			...(selectedFile ? { selectedFile } : {}),
		};
		skipped = [...SKIPPED_NAMES, ...settings.exclude];
		const root = selectedFile ? path.dirname(destination) : destination;
		if (
			selectedFile &&
			(selectedFile !== path.basename(destination) ||
				hidden_reason(selectedFile, skipped) ||
				(firstItem && hidden_reason(firstItem.name, skipped)))
		) {
			throw problem("unsafe_path", "Choose a file name that sync can use and does not skip.");
		}
		if (saved) {
			for (const [key, what] of [
				["origin", "The server"],
				["organizationId", "The organization of the key"],
				["workspaceId", "The workspace of the key"],
				["sponsorUserId", "The person of the key"],
				["serviceAccountId", "The service account of the key"],
				["rootId", "The workspace item at " + source],
			]) {
				if (identity[key] === saved.identity[key]) continue;
				const help = " Use the previous key and source, or choose another destination with --to.";
				const message = what + " is not the one that was synced here before. Nothing was changed.";
				throw problem("other_source", message + help);
			}
			// Older two-way syncs recorded new uploads and downloads alike. A name cannot tell them apart.
			if (isTwoWay) {
				for (const row of state.base.values()) {
					if (row.kind !== "file" || !row.here || (row.syncedPath?.startsWith("/") && row.own !== undefined)) continue;
					throw problem(
						"unknown_origin",
						"An older sync did not record which files are yours. Keep this folder and its state untouched. " +
							"Use a new empty folder. Compare the contents and recover only work you know is yours.",
					);
				}
			}
			if (rootError) await check_locked(rootError, identity.rootId);
			else if (state.about.has("locked")) state.save([{ in: "about", id: "locked", row: null }]);
			mark_skipped();
			place = await open_place(root, destination + STATE_END, settings.device);
			await check_selection();
		} else {
			if (selectedFile && stat(destination)) {
				throw problem("not_empty", "For a new file sync, choose a local file that does not exist yet.");
			}
			directory(root, true);
			place = await open_place(root, destination + STATE_END, settings.device);
			if (isTwoWay) check_two_way();
		}
		place.selectedFile = selectedFile;
		const about = { identity, rootFileId: place.rootFileId, ...settings };
		if (!isDeepStrictEqual(saved, about)) state.save([{ in: "about", id: "sync", row: about }]);
		rootId = identity.rootId;
		report.mode = isTwoWay ? "two-way" : "one-way";
		if (isTwoWay && !rootLost) {
			sender = open_sender({
				origin,
				state,
				place,
				source,
				rootId,
				request,
				post,
				content_type,
				sent_counts,
				check_selection,
			});
		}
	}

	/**
	 * Check the new local destination. The server checks sharing on each real change.
	 */
	function check_two_way() {
		if (!selectedFile && fs.readdirSync(destination).length > 0) {
			// Nobody could tell a new file from one that was deleted in the cloud long ago.
			throw problem("not_empty", "A new two-way sync needs an empty folder. This one is not empty: " + destination);
		}
		if (!place.fileIds) {
			const message = "This disk gives a file a new id when it moves, for example a USB stick with FAT.";
			throw problem("wrong_disk", message + " A two-way sync needs a disk with NTFS, or a one-way sync.");
		}
	}

	/**
	 * Clean up what a stopped round left in `tmp/`, or what a program held open there in this round.
	 *
	 * Call it after a look at the folder. A file in `tmp/` can be a second name of a file in the folder, and only the looks
	 * tell that.
	 */
	async function recover() {
		const { saved, stuck } = await recover_tmp(place, state.looks);
		report.safety.push(...saved);
		leftovers = stuck.map(({ path: name, error }) => note_of(error, name));
	}

	function cloud_item(item) {
		const { nodeId: id, name, kind, locked, status, contentVersion, readOnly, parentNodeId } = item ?? {};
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
			restricted: item.restricted === true,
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
		const workspaceId = state.about.get("sync").identity.workspaceId;
		if (selectedFile) {
			const item = firstItem ?? (await client.root_item(workspaceId));
			firstItem = null;
			if (item.nodeId !== rootId || item.kind !== "file") {
				throw failure("source", "source_changed", "The workspace file changed during sync.");
			}
			return new Map([[rootId, cloud_item({ ...item, parentNodeId: null, name: selectedFile })]]);
		}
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
		if ((await client.root_id(workspaceId)) !== rootId) {
			throw failure("source", "source_changed", "The workspace folder changed while it was listed.");
		}
		return connected(items);
	}

	/**
	 * Keep a two-way sync away from private spaces. A text from a space can come back as a new file in another folder,
	 * for example as a copy. The server cannot see where a new text came from, so sync must not read the space at all.
	 *
	 * Call it before anything from this list is downloaded or sent, and before the list is saved.
	 */
	function check_private_spaces(items) {
		if (!settings.twoWay) return;
		const is_space = (item) => item.restricted;
		// Old copies are here when an older version of sync read the space. Look also at the spaces of the last list: a
		// space can be deleted now, and a copy of its text can still be here under another name.
		const known = new Map([...state.cloud.values(), ...items.values()].filter(is_space).map((item) => [item.id, item]));
		function space_of(id) {
			if (known.has(id)) return known.get(id);
			// After a stop, two folders can name each other as parent.
			known.set(id, null);
			const row = state.base.get(id);
			const space = row === undefined ? null : space_of(row.parentId);
			known.set(id, space);
			return space;
		}
		// Count the folder of the space too. Its files can be gone, and their rows with them.
		const copied = new Set(
			[...state.base.values()]
				.filter((row) => row.here || row.writing)
				.map((row) => space_of(row.id))
				.filter(Boolean),
		);
		// A skipped space is never downloaded.
		const open = [...items.values()].filter((item) => is_space(item) && !item.hidden);
		if (open.length === 0 && copied.size === 0) return;

		const names = (list) => [...list].map(({ name }) => JSON.stringify(name)).join(", ");
		// New --exclude names replace the old ones, so name all of them.
		const excluded = [...new Set([...settings.exclude, ...open.map(({ name }) => name)])];
		const options = excluded.map((name) => "--exclude " + JSON.stringify(name)).join(" ");
		throw problem(
			"private_space",
			copied.size > 0
				? destination +
						" has copies from a private space: " +
						names(copied) +
						". A two-way sync cannot use this folder any more, because these texts could go to an open folder. Keep it " +
						"and its state folder until you have your changes. Start again with a new empty folder. Sync one open " +
						"folder" +
						(options ? ", or add " + options : "") +
						"."
				: "There is a private space here: " +
						names(open) +
						". A two-way sync does not read private spaces, because their texts could go to an open folder. Sync one " +
						"open folder, or run the same command with " +
						options +
						". That skips every item with this name.",
		);
	}

	/**
	 * The path of an item in the cloud, relative to the synced folder.
	 */
	function cloud_path(id) {
		const names = [];
		for (let item = state.cloud.get(id); item; item = state.cloud.get(item.parentId)) names.unshift(item.name);
		return names.join("/");
	}

	function in_private_space(id) {
		for (let item = state.cloud.get(id); item; item = state.cloud.get(item.parentId)) {
			if (item.restricted) return true;
		}
		return sourceIsPrivate;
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
			let answers;
			try {
				answers = (await request("files/stat", { paths }))?.items;
			} catch (error) {
				if (stops_round(error)) throw error;
				// One of these paths can break the call. The second list decides then. When it does not show a file too, the
				// file goes: its bytes are in the cloud, and an edit goes to `safety/`.
				isUnsure = true;
				break;
			}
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
		check_private_spaces(items);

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
		const started = check_root();
		for (let turn = 0; ; turn++) {
			await check_selection();
			const now = Date.now();
			const scan = await scan_folder(place.root, state.looks, now, skipped, selectedFile);
			const changed = check_root() !== started;
			// More names disappearing while we scan can mean a recursive removal is still in progress.
			if (
				settings.twoWay &&
				!selectedFile &&
				scan.changes.some(({ row }) => row?.missingSince !== undefined && (changed || turn > 0))
			) {
				throw problem("changed", "The folder changed while sync was checking removals. Run sync again.");
			}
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
			if (wait <= 0 || turn === MAX_WAITS || wait > place.waitMs) {
				await check_selection();
				return;
			}
			process.stderr.write("Waiting " + Math.ceil(wait / 1000) + "s for files that changed just now.\n");
			await pause(place, wait);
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
	 * Choose the next files to load. Load nothing when the disk is too small for all new files of the plan.
	 *
	 * A file that is bigger than the free space waits alone. A file that is loaded only to compare is deleted right after,
	 * so it needs its space only in its own batch.
	 */
	function next_batch(actions) {
		const { bavail, bsize } = fs.statfsSync(place.tmp);
		const free = bavail * bsize;
		const size_of = ({ id }) => state.cloud.get(id).size;
		for (const action of actions) {
			if (size_of(action) > free) leave(action, problem("no_space", "This file is too big for the disk."), "no-space");
		}
		actions = actions.filter((action) => !is_left(action));

		const writes = actions.filter((action) => action.do === "write");
		const bytes = writes.reduce((sum, action) => sum + size_of(action), 0);
		const sizes = writes.length + " files to download, " + bytes + " bytes. Free on the disk: " + free + " bytes.";
		if (bytes > free) {
			noLoads = problem("disk_full", "The disk is too small. " + sizes);
			return [];
		}
		if (writes.length > 0 && !isSizeShown) process.stderr.write(sizes + "\n");
		isSizeShown ||= writes.length > 0;

		let room = free - bytes;
		const batch = [];
		for (const action of actions) {
			if (batch.length === BATCH_SIZE) break;
			if (action.do === "fetch") {
				if (size_of(action) > room) continue;
				room -= size_of(action);
			}
			batch.push(action);
		}
		return batch;
	}

	/**
	 * Ask for the download links of these files. Return a map from the id to the link, or to `{ error }`.
	 *
	 * One file can break the answer for all files. So ask again for each half, and then alone for each file of a half that
	 * fails. When the server itself is down, this must not become many calls: for 20 files it is at most 9 calls then, and
	 * at most 25 when the server works. The full call has only two tries, because each file in it costs a slot of the
	 * download limit again, and the halves are one more try.
	 */
	async function sign(actions) {
		const links = new Map();
		async function ask(some, tries) {
			const body = {
				fileNodeIds: some.map((action) => action.id),
				savedOnly: true,
				...(settings.twoWay ? { includeRevision: true } : {}),
			};
			const paths = some.map((action) => action.path);
			try {
				const signed = await request("files/download-urls", body, paths, tries);
				if (!Array.isArray(signed?.items) || !Array.isArray(signed.errors)) {
					throw failure("files/download-urls", "invalid_response", "Incomplete answer about download links.");
				}
				for (const link of [...signed.items, ...signed.errors]) links.set(link?.fileNodeId, link);
				return true;
			} catch (error) {
				if (stops_round(error)) throw error;
				for (const { id } of some) links.set(id, { error });
				return false;
			}
		}
		if (await ask(actions, 2)) return links;

		const middle = Math.ceil(actions.length / 2);
		const halves = actions.length > 1 ? [actions.slice(0, middle), actions.slice(middle)] : [];
		const broken = [];
		for (const half of halves) if (!(await ask(half, 1))) broken.push(half);
		// Nothing works. This plain question stops the round when the server is down. When the server answers, there is a bad
		// file in each half, and the good ones must not wait for them.
		if (broken.length === halves.length) await request("auth/verify");
		for (const half of broken) {
			if (half.length > 1) for (const action of half) await ask([action], 1);
		}
		return links;
	}

	/**
	 * Ask if these files are in the Trash. Another file is at their path now, so the user replaced them, or the caller lost
	 * the access to them. For a file in the Trash the server says `not_found`. Every other answer, also none, means that
	 * the file must go now.
	 *
	 * This asks for links, because no other route tells the two apart by the id of a file.
	 */
	async function check_trash(actions) {
		const links = await sign(actions);
		for (const { id } of actions) inTrash.set(id, links.get(id)?.errorCode === "not_found");
	}

	/**
	 * Get the bytes for these actions into `tmp/`. An item that fails is left for the next round.
	 */
	async function download(actions) {
		const isFull = actions.length === BATCH_SIZE;
		let silent = 0;
		let countedUntil = 0;
		for (let attempt = 1; actions.length > 0; attempt++) {
			if (attempt > 1) await pause(place, 250 * 2 ** (attempt - 2));
			const links = await sign(actions);

			const queue = [...actions];
			const again = [];
			async function work() {
				for (let action = queue.shift(); action; action = queue.shift()) {
					const link = links.get(action.id);
					try {
						if (link?.error) throw link.error;
						if (link?.errorCode) throw failure("sign", link.errorCode, "No download link: " + link.message);
						if (!link?.url || !Number.isFinite(link.expiresAt) || typeof link.contentVersion !== "string") {
							throw failure("sign", "invalid_response", "Incomplete download link.");
						}
						const syncedPath = selectedFile ? source : (source === "/" ? "/" : source + "/") + cloud_path(action.id);
						const location = link.savedLocation;
						if (typeof location?.path !== "string" || typeof location.inPrivateSpace !== "boolean") {
							throw failure("sign", "old_server", "Update the server before syncing. It did not confirm the file location.");
						}
						// The file moved after the list. Its new folder can be a private space, so never load it for the old place.
						if (location.path !== syncedPath) {
							isCloudOld = true;
							if (movedIds.has(action.id)) {
								leave(action, problem("changed", "The file moved again during sync."), "not-downloaded");
							}
							movedIds.add(action.id);
							continue;
						}
						if (settings.twoWay && location.inPrivateSpace) {
							throw problem("private_space", "A file is now in a private space. Two-way sync stopped.");
						}
						if (location.inPrivateSpace !== in_private_space(action.id)) {
							throw problem("source_changed", "The space at this path changed during sync.");
						}
						const save = (_item, chunks, size) => save_download(place, chunks, size);
						const idleMs = place.waitMs > 0 ? SILENT_MS : SHORT_SILENT_MS;
						const saved = await transfer(origin, link, action, { save }, idleMs);
						const revision = link.revisionPath === syncedPath ? link.revision : undefined;
						downloads.set(action.id, { ...saved, version: link.contentVersion, revision, syncedPath });
						report.bytes += saved.size;
					} catch (cause) {
						if (["old_server", "private_space", "source_changed"].includes(cause.code)) throw cause;
						// Four downloads can wait at the same time. Count this time once.
						if (cause.waitedMs) {
							const now = Date.now();
							place.waitMs -= Math.min(cause.waitedMs, now - countedUntil);
							countedUntil = now;
						}
						const error = cause.stage ? cause : local_failure(cause);
						const isOver = ["permission_denied", "not_found", "invalid_response", "ENOSPC"].includes(error.code);
						const retry = attempt < MAX_ATTEMPTS && !isOver && !link?.error && place.waitMs > 0;
						record(error, action.path, attempt, retry);
						if (retry) {
							again.push(action);
							continue;
						}
						leave(action, error, "not-downloaded");
						// Nothing came for any file of a full batch. So nothing will come for thousands of others too.
						if (error.code === "storage_interrupted" || error.status >= 500) silent++;
						if (isFull && silent === BATCH_SIZE) noLoads = error;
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
		downloads.delete(id);
		if (saved) drop_file(saved.file);
	}

	// A local file that sync does not know has no id, and `set-aside` names it only in `from`.
	const key_of = (action) => action.id ?? action.path ?? action.from;
	const needs_bytes = ({ do: what, id }) => ["write", "fetch"].includes(what) && !downloads.has(id);
	const is_stopped = (action) => is_send(action) && (stops.has("all") || stops.has(send_kind(action)));
	/**
	 * This action must wait for the next round.
	 */
	const is_left = (action) =>
		left.has(key_of(action)) ||
		unfinished.has(action.id) ||
		(noLoads !== null && needs_bytes(action)) ||
		is_stopped(action);

	/**
	 * The action did nothing, because the disk is not as the plan saw it, or a program holds the file.
	 */
	function put_off(action, error) {
		// Some programs put the old time back after an edit, and then a scan does not see it. So let the next scan read this
		// file again.
		const file = action.from ?? action.path;
		const seen = state.looks.get(file);
		if (error.code === "changed" && seen?.hash) state.save([{ in: "looks", id: file, row: { ...seen, hash: null } }]);
		const key = key_of(action);
		const count = (changedCounts.get(key) ?? 0) + 1;
		changedCounts.set(key, count);
		if (error.code === "busy" || count === MAX_CHANGED) leave(action, error);
	}

	/**
	 * Do one action. Return false when something on the disk is not as the plan saw it. Then the folder must be read again
	 * before the next plan.
	 */
	async function run(action) {
		const { base, cloud, looks } = state;
		const { id } = action;
		if (action.do === "fetch") {
			const { version, hash, revision, syncedPath } = downloads.get(id);
			fetched.set(id, { version, hash, revision, syncedPath });
			drop_download(id);
			state.save(after_action(action, { version, hash }, base, cloud));
			count_action(action);
			return true;
		}
		if (["forget", "settle", "join"].includes(action.do)) {
			state.save(after_action(action, {}, base, cloud));
			count_action(action);
			return true;
		}

		await check_selection();
		const saved = downloads.get(id);
		const before = before_action(action, base, cloud, saved);
		const undo = before.map((change) => ({ ...change, row: base.get(change.id) ?? null }));
		const { from } = action;
		state.save(before);
		let done;
		try {
			// A temporary move of an original must survive a stop, even if its hash did not change.
			const row = base.get(id);
			done = await do_local_action(place, action, looks, saved, row?.own ? null : row?.localHash);
		} catch (error) {
			if (error.savedTo) report.safety.push(error.savedTo);
			if (!["changed", "busy"].includes(error.code)) {
				// Nobody knows how far the action came. So its row stays "started", as after a stop, and the next look at the
				// disk tells the rest.
				record(local_failure(error), action.path ?? from, 1, false);
				leave(action, error);
				return false;
			}
			// The action did nothing, so it must not look started.
			state.save(undo);
			put_off(action, error);
			return false;
		} finally {
			drop_download(id);
		}
		const rows = after_action(action, { ...saved, fileId: done.fileId }, base, cloud);
		state.save([...rows, ...done.changes]);
		if (done.savedTo) report.safety.push(done.savedTo);
		// A rename can turn a file into one that agents follow, also a file inside a renamed folder.
		const named = done.changes.filter(({ row }) => row?.kind === "file" && ["write", "rename"].includes(action.do));
		for (const { id: file } of named) if (AGENT_FILE.test(file)) report.agentFiles.push(file);
		count_action(action);
		return !done.hasNew;
	}

	function count_action(action) {
		report.actions[action.do] = (report.actions[action.do] ?? 0) + 1;
		if (Date.now() - lastProgress < 1000) return;
		lastProgress = Date.now();
		const sends = sender ? sent + " changes sent, " : "";
		process.stderr.write(sends + (report.actions.write ?? 0) + " files saved, " + report.bytes + " bytes loaded.\n");
	}

	/**
	 * The files that went to the cloud or to its Trash in the last 24 hours. The planner asks the user when there are many.
	 */
	const recent_sends = () => (state.about.get("sent") ?? []).filter(({ hour }) => hour > Date.now() - 24 * HOUR_MS);

	function sent_counts(sends, deletes, targets = [], hours = recent_sends()) {
		if (deletes + sends === 0) return [];
		const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
		// Leave counts saved by older clients alone. They have no target IDs.
		const now = hours.find((each) => each.hour === hour && each.targets) ?? { deletes: 0, sends: 0, targets: [] };
		const row = {
			hour,
			deletes: now.deletes + deletes,
			sends: now.sends + sends,
			targets: [...now.targets, ...targets],
		};
		return [{ in: "about", id: "sent", row: [...hours.filter((each) => each !== now), row] }];
	}

	/**
	 * Send changes to the cloud until one does not go as planned. Return false when the folder must be read again before
	 * the next plan.
	 */
	async function send_all(actions) {
		const { base, cloud } = state;
		// Save all local moves together. An editor may replace a child while its parent moves first.
		const moves = actions.filter((action) => action.do === "move");
		state.save(moves.flatMap((action) => before_action(action, base, cloud)));
		let isRight = true;
		// Without an answer, the next call would wait in vain too.
		let isAnswered = true;
		while (actions.length > 0 && isRight && isAnswered) {
			if (selectedFile && actions.some((action) => action.do !== "save" || action.id !== rootId)) {
				throw problem("changed", "Only the selected file can be saved. Run sync again.");
			}
			const outcomes = await sender.send(actions);
			const busy = [];
			for (const [action, outcome] of outcomes) {
				const { done, error, stop, refused, code, job } = outcome;
				const where = action.path ?? cloud_path(action.id);
				if (job) unfinished.set(action.id, job);
				if (done) {
					const sends = ["text", "upload"].includes(send_kind(action)) ? 1 : 0;
					state.save([...sent_counts(sends, 0), ...after_action(action, done, base, cloud)]);
					sent++;
					count_action(action);
				} else if (error && ["changed", "busy"].includes(error.code)) {
					put_off(action, error);
					isRight = false;
				} else if (error) {
					record(error.stage ? error : local_failure(error), where, 1, false);
					leave(action, error);
				} else if (stop) {
					stops.set(stop, { code, reason: outcome.reason });
				} else if (refused) {
					const why =
						refused === "not_empty"
							? "folder-not-empty"
							: ["upload", "trash", "move"].includes(send_kind(action))
								? "not-sent"
								: "refused";
					left.set(key_of(action), { why, path: where, code: refused });
				} else if (job) {
					if (["failed", "canceled", "timed_out"].includes(job.status) && !job.progress?.completed) {
						left.set(action.id, { why: "not-sent", path: where, code: job.status });
					}
				} else if (outcome.busy) {
					busy.push([key_of(action), { why: "cloud-busy", path: where, code: outcome.busy }]);
				} else if (outcome.lost && code) {
					left.set(key_of(action), { why: "not-sent", path: where, code });
				} else {
					// The cloud is another one than in the plan, or no answer came. The others can still go out before the next look:
					// each call checks its own items.
					isCloudOld = true;
					if (outcome.lost) isAnswered = false;
					const count = (againCounts.get(key_of(action)) ?? 0) + 1;
					againCounts.set(key_of(action), count);
					if (count === 2 || (outcome.lost && action.do === "move")) {
						left.set(key_of(action), { why: "not-sent", path: where, code });
					}
				}
			}
			if (busy.length > 0 && !(await pause(place, 2000))) for (const [key, note] of busy) left.set(key, note);
			actions = actions.filter((action) => !outcomes.has(action) && !is_left(action));
		}
		return isRight;
	}

	/**
	 * Read the cloud again, because it changed while sync was sending. After some times, stop sending in this round.
	 */
	async function follow_cloud() {
		isCloudOld = false;
		if (cloudReads === MAX_CLOUD_READS) {
			stops.set("all", { code: "cloud_changes" });
			return;
		}
		cloudReads++;
		await read_cloud();
		mark_skipped();
	}

	/**
	 * Do the actions of one plan. When one of them fails, the others still run: each action looks at the disk again before
	 * it changes something. Return false when the folder must be read again before the next plan.
	 */
	async function run_all(actions) {
		let isRight = true;
		for (const [index, action] of actions.entries()) {
			// Read the folder first when something on the disk was not as the plan saw it.
			if (is_send(action)) return isRight && (await send_all(actions.slice(index)));
			if (action.do === "check-trash") {
				// Plan again after each call, so that a file that must go does not wait for all questions.
				await check_trash(actions.slice(index, index + BATCH_SIZE));
				return isRight;
			}
			// Use the rest of the batch, but refresh the list before asking for a moved file again.
			if (!isCloudOld && needs_bytes(action) && !is_left(action)) {
				await download(next_batch(actions.slice(index).filter((each) => needs_bytes(each) && !is_left(each))));
			}
			// Its download failed, or it was too big for this batch and comes in the next plan.
			if (needs_bytes(action)) continue;
			if (!(await run(action))) isRight = false;
		}
		return isRight;
	}

	/**
	 * Plan and act until both sides are the same. Return the last plan, with its notes.
	 */
	async function run_plans() {
		const { base, cloud, looks } = state;
		const asked = state.about.get("asks") ?? [];
		const online = new Map();
		for (;;) {
			if (isCloudOld) await follow_cloud();
			const now = Date.now();
			const tree = local_tree(place, looks, unsure, now);
			const lastDay = { deletes: 0, sends: 0, targets: new Set(), olderDeletes: 0 };
			for (const row of recent_sends()) {
				lastDay.deletes += row.deletes;
				lastDay.sends += row.sends;
				if (row.targets) {
					for (const id of row.targets) lastDay.targets.add(id);
				} else lastDay.olderDeletes += row.deletes;
			}
			const input = {
				base,
				cloud,
				...tree,
				rootLost,
				twoWay: settings.twoWay,
				selectedFile,
				lastDay,
				caseSensitive: place.caseSensitive,
				skippedFileIds,
				fetched,
				inTrash,
				is_left,
				conflict_name: (name, kind) => make_conflict_name(name, kind, settings.device, new Date()),
				park_name: (id) => ".bonobo-parked-" + createHash("sha256").update(id).digest("hex").slice(0, 16),
			};
			let plan = plan_sync(input);
			// The user said yes to a number of files. When there are more now, ask again.
			const is_accepted = ({ ask, files }) => asked.some((old) => old.ask === ask && files <= old.files);
			const confirmed = yes ? plan.asks.filter(is_accepted).map(({ ask }) => ask) : [];
			if (confirmed.length > 0 && confirmed.length === plan.asks.length) {
				for (const ask of confirmed) accepted.add(ask);
				plan = plan_sync({ ...input, confirmed });
			}
			if (plan.actions.length === 0) return { ...plan, ...tree, notes: [...plan.notes, ...online.values()] };
			for (const note of plan.notes) {
				if (note.why === "folder-not-empty") online.set(note.id, note);
			}
			if (!(await run_all(plan.actions))) await read_local();
		}
	}

	/**
	 * Save and report which changes did not go to the cloud, and why.
	 */
	function report_sends({ unsent, waiting, asks }) {
		const about = (id, row) => ({ in: "about", id, row });
		const changes = [about("asks", asks.length > 0 ? asks : null), about("unsent", unsent || null)];
		// Count earlier batches until the last plan. A rescan can find more than the user approved.
		for (const { ask } of asks) accepted.delete(ask);
		if (accepted.size > 0) {
			const counts = recent_sends().map((row) => ({
				...row,
				...(accepted.has("mass-delete") ? { deletes: 0, targets: [] } : {}),
				...(accepted.has("many-sends") ? { sends: 0 } : {}),
			}));
			changes.push(about("sent", counts));
		}
		state.save(changes);
		report.waiting = waiting;
		const messages = [];
		for (const { kind, status, progress, errorMessage, refused } of new Set(unfinished.values())) {
			const name = kind === "delete" ? "Trash" : "Move";
			const completed = progress?.completed ?? 0;
			if (completed) {
				const action = kind === "delete" ? "trash" : "move";
				report.actions[action] = (report.actions[action] ?? 0) + completed;
				sent += completed;
			}
			if (status === "failed") messages.push(name + " failed.");
			else if (status === "canceled") messages.push(name + " canceled.");
			else if (status === "timed_out") messages.push(name + " timed out.");
			else if (status === "partial") messages.push(name + " finished in part.");
			else if (status === "succeeded") messages.push(name + " finished with " + progress.skipped + " skipped.");
			else messages.push(name + " is still running in Bonobo Senate.");
			if (progress?.total != null) messages.push(completed + " of " + progress.total + " items moved.");
			if (errorMessage) messages.push(errorMessage);
			for (const { message } of refused ?? []) {
				if (message && !messages.includes(message)) messages.push(message);
			}
		}
		for (const note of report.notes) {
			if (note.why === "folder-not-empty") {
				messages.push(
					note.path +
						" is still online because it contains items. Review it in Bonobo Senate. Missing local copies can come back through normal downloads.",
				);
			}
		}
		const all = stops.get("all");
		if (all?.code === "shared") {
			const why = SHARED[all.reason] ?? "another person can open something in it";
			messages.push(
				"Sync sends your changes only outside private spaces, and only while no other person can open the workspace. " +
					"Now " +
					why +
					".",
				sent > 0 ? "Sync stopped sending. Changes sent before that: " + sent + "." : "Nothing was sent.",
				"Downloads go on, except for files that you renamed or moved here.",
			);
		} else if (all) {
			messages.push("The cloud changed again and again while sync was sending. The next sync tries again.");
		}
		if (stops.has("text")) messages.push("There are no credits left, so sync sends no text.");
		if (stops.has("upload"))
			messages.push("The plan has no uploads, or the storage is full, so sync sends no other files.");
		for (const { ask, files } of asks) {
			const what =
				ask === "mass-delete"
					? "You deleted " + files + " files here in 24 hours. To put the remaining files in the cloud Trash"
					: files + " files here are new or changed in 24 hours. The new ones are not sent yet. To send them";
			messages.push(what + ", run the same command again with --yes.");
		}
		const never = report.notes.filter(({ why }) => NEVER_SENT.includes(why)).length;
		if (never > 0) {
			messages.push(
				"Files and folders that cannot go to the cloud: " +
					never +
					". The notes say why, for example a name that the " +
					"cloud does not take, or an empty file.",
			);
		}
		if (waiting > 0) messages.push("Changes that wait: " + waiting + ".");
		if (never + waiting > 0) {
			messages.push(
				"They stay in " + destination + ".",
				"When a file that you changed goes away in the cloud, your version goes to " +
					destination +
					STATE_END +
					"/safety.",
			);
		}
		if (messages.length > 0) report.message = messages.join(" ");
	}

	/**
	 * Name each item that is not as in the cloud, with its reason.
	 */
	function add_notes(notes) {
		// The note of a download that failed has the reason. The plan only knows that the new file is not here.
		notes = notes.filter(({ why, id }) => why !== "not-downloaded" || !left.has(id));
		for (const { why, id, path: where, code } of [...notes, ...left.values()]) {
			report.notes.push({ why, path: where ?? cloud_path(id), ...(code ? { code } : {}) });
		}
		// One file can have many of them, and it can have the same note already.
		for (const note of leftovers) {
			if (!report.notes.some((each) => each.why === note.why && each.path === note.path)) report.notes.push(note);
		}
		left.clear();
		leftovers = [];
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
		const arrow = settings.twoWay ? " <-> " : " -> ";
		process.stderr.write(JSON.stringify(report.workspace) + "  " + source + arrow + destination + "\n");
		if (!rootLost) await read_cloud();
		await read_local();
		await recover();
		const { notes, local, waiting: pending, asks } = await run_plans();
		const unsent = pending.filter(({ id }) => !unfinished.has(id));
		await recover();
		// A refused change does not wait: the next sync cannot send it either.
		let refused = 0;
		for (const { id, path: file, ask } of unsent) {
			const note = left.get(id ?? file);
			if (!note) notes.push({ why: ask ? "waits-for-yes" : "not-sent", id, path: file });
			else if (note.why === "refused" || note.why === "folder-not-empty") refused++;
		}

		const waiting = local
			.filter((entry) => entry.busy)
			.map((entry) => ({ why: entry.problem === "cannot-read" ? "cannot-read" : "busy", path: entry.path }));
		// These were missing at the last look, and the round had no time left for a second one.
		const missing = [...state.looks].filter(([, look]) => look.missingSince !== undefined);
		add_notes([...notes, ...unsure, ...waiting, ...missing.map(([file]) => ({ why: "changed", path: file }))]);
		if (settings.twoWay) report_sends({ unsent: unsent.length, waiting: unsent.length - refused, asks });
		if (noLoads) throw noLoads;
		if (rootLost) {
			const message =
				`You cannot open the workspace folder of this sync any more. Copies deleted: ${report.actions.remove ?? 0}. ` +
				`Files and folders of yours that moved to ${destination}${STATE_END}/safety: ${report.safety.length}. ` +
				`Items that are still in ${destination}: ${selectedFile ? Number(!!stat(destination)) : fs.readdirSync(destination).length}.`;
			throw failure("files/stat", "permission_denied", message, 403);
		}
		report.status = unfinished.size || report.notes.some((note) => WAITING.includes(note.why)) ? "partial" : "complete";
		return { report, exitCode: report.status === "complete" ? 0 : 1 };
	} catch (cause) {
		if (connecting) throw cause;
		add_notes([]);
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
		try {
			state?.close();
		} catch {
			// Each save is on the disk already. The lock must become free in every case.
		}
		await close?.();
	}
}
