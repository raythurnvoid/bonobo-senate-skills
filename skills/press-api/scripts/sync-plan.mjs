// Decide what a sync does next. This module is pure: no disk, no network, no clock.
//
// It compares three trees:
// - `base`: what both sides had after the last sync of each item. Map of id to row.
// - `cloud`: what the server said last. Map of id to item.
// - `local`: what is on the disk now. List of entries.
//
// `plan_sync` returns only actions that can run now. For each action the caller saves the changes of
// `before_action`, does the work, and saves the changes of `after_action`. Then it plans again, until
// no action is left. So a stop at any moment needs no repair: the next plan starts from what is there.
//
// Row of `base`:
//   { id, kind, parentId, name, version, cloudHash, localHash, fileId, here, leaving, localPlace, writing, sending, skipped }
//   - `parentId` is null for an item directly inside the synced folder.
//   - The two hashes can differ: the server changes line ends and removes a byte order mark.
//   - `here`: sync has put this item on the disk. Only then a missing file means "deleted here".
//   - `leaving`: sync is about to take the file away from its path. A missing file is then our own work.
//   - `writing`: { version, hash, fileId } of the cloud bytes that sync was about to put on the disk. If sync
//     stops after that, the file must not look like a new file of the user.
//   - `sending`: hash of the bytes that sync was about to save in the cloud.
//   - `skipped`: the user skips this name now. Leave the item alone on both sides.
//   - `localPlace`: { parentId, name, parked } when the item is at another place on this disk. The name is
//     a path when the item is inside a folder that exists only here.
//
// Item of `cloud`:
//   { id, kind, parentId, name, state, version, readOnly, restricted, hidden }
//   - `state` is "ready", "pending" (still uploading), "locked", "trash", or "away" (gone, reason unknown).
//   - `restricted`: this folder has its own list of people.
//   - `hidden`: this name is skipped or cannot be written on this disk.
//
// Entry of `local`:
//   { path, kind, hash, textHash, fileId, busy, badName, problem, skippedInside }
//   - `path` is relative to the synced folder, with "/" between names.
//   - `fileId` is null where the disk has no safe file ids. Do not use two-way there.
//   - `textHash` is the hash after the text changes that the server makes.
//   - `busy`: the file is not quiet yet. `badName`: the cloud refuses the name. `problem`: it cannot be sent.

const MASS_DELETE_FILES = 200;
const MASS_DELETE_SHARE_FROM = 10;
const MANY_SENDS_FILES = 100;

export function parent_of(path) {
	return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

export function name_of(path) {
	return path.slice(path.lastIndexOf("/") + 1);
}

export function join_path(folder, name) {
	return folder === "" ? name : folder + "/" + name;
}

function same_place(a, b) {
	return a.parentId === b.parentId && a.name === b.name;
}

function same_bytes(entry, cloudHash) {
	return entry.hash === cloudHash || (entry.textHash != null && entry.textHash === cloudHash);
}

/**
 * Name one cloud action. The caller keeps the keys that the server refused, so they are not sent again
 * until something changes.
 */
export function action_key(action) {
	switch (action.do) {
		case "save":
			return "save " + action.id + " " + action.hash;
		case "send-new":
			return "send-new " + action.path + " " + action.hash;
		case "send-folder":
			return "send-folder " + action.path;
		case "move":
			return "move " + action.id + " " + action.parentId + "/" + action.name;
		case "trash":
			return "trash " + action.id;
		default:
			return null;
	}
}

/**
 * - `rootLost`: the server says that the caller may not open the synced folder itself any more.
 * - `wasOneWay`: the first plans after a change to two-way. Local deletes and renames from the one-way time
 *   meant nothing, so undo them.
 * - `firstSend`: the first two-way sync into a folder that already holds files.
 * - `lastDay`: { deletes, sends }, files of the last 24 hours. `confirmed`: asks that the user accepted.
 * - `fetched`: cloud bytes that were downloaded only to compare them. `refused`: keys of refused actions.
 * - `denied`: ids of items that the caller may not write. `unsure`: paths to leave alone.
 * - `skippedFileIds`: file ids of the local entries with a skipped name. They are not in `local`.
 */
export function plan_sync(input) {
	const { base, cloud, local, twoWay, conflict_name, park_name } = input;
	const fetched = input.fetched ?? new Map();
	const refused = input.refused ?? new Map();
	const denied = input.denied ?? new Set();
	const confirmed = new Set(input.confirmed ?? []);
	const lastDay = input.lastDay ?? { deletes: 0, sends: 0 };
	const fold = input.caseSensitive ? (text) => text : (text) => text.toLowerCase();
	const unsure = new Set((input.unsure ?? []).map(fold));

	const records = [];
	const diskActions = [];
	const cloudActions = [];
	const notes = [];
	const asks = [];
	// These wait for an answer when there are too many of them. All other actions go on.
	const saves = [];
	const newItems = [];

	// Folder path to its entries by folded name.
	const folders = new Map([["", new Map()]]);
	for (const entry of local) {
		const parent = parent_of(entry.path);
		if (!folders.has(parent)) folders.set(parent, new Map());
		folders.get(parent).set(fold(name_of(entry.path)), entry);
		if (entry.kind === "folder" && !folders.has(entry.path)) folders.set(entry.path, new Map());
	}

	function entry_at(path) {
		return folders.get(parent_of(path))?.get(fold(name_of(path)));
	}

	// An unsure path covers everything below it.
	function is_unsure(path) {
		if (unsure.size === 0) return false;
		for (let current = path; ; current = parent_of(current)) {
			if (unsure.has(fold(current))) return true;
			if (current === "") return false;
		}
	}

	// ---- Which local entry is which item ----

	const rowsIn = new Map();
	for (const row of base.values()) {
		if (!row.here) continue;
		const { parentId } = row.localPlace ?? row;
		if (!rowsIn.has(parentId)) rowsIn.set(parentId, []);
		rowsIn.get(parentId).push(row);
	}

	const at = new Map();
	const owner = new Map();
	const missing = [];
	const seen = new Set();
	const expected = new Map();

	function match(row, entry) {
		at.set(row.id, entry);
		owner.set(entry.path, row.id);
	}

	const diskFolderIds = new Set();
	for (const entry of local) if (entry.kind === "folder" && entry.fileId != null) diskFolderIds.add(entry.fileId);
	const knownFolderIds = new Set();
	for (const row of base.values()) {
		if (row.here && row.kind === "folder" && row.fileId != null) knownFolderIds.add(row.fileId);
	}

	// The path holds another known folder, or this folder is somewhere else. Trust the ids then: private
	// files must not land in an open folder because two folders changed their names.
	function is_other_folder(row, entry) {
		if (row.kind !== "folder" || row.fileId == null || entry.fileId == null) return false;
		return entry.fileId !== row.fileId && (diskFolderIds.has(row.fileId) || knownFolderIds.has(entry.fileId));
	}

	// Look at the path first. An item whose path still holds something of the same kind is that item, also
	// with a new file id, because many programs replace a file when they save it.
	function walk(folderId, folderPath) {
		const queue = [[folderId, folderPath]];
		for (const [id, path] of queue) {
			for (const row of rowsIn.get(id) ?? []) {
				if (seen.has(row.id)) continue;
				seen.add(row.id);
				const { name } = row.localPlace ?? row;
				const entry = entry_at(join_path(path, name));
				expected.set(row.id, join_path(path, name));
				if (entry && entry.kind === row.kind && !owner.has(entry.path) && !is_other_folder(row, entry)) {
					match(row, entry);
					if (row.kind === "folder") queue.push([row.id, entry.path]);
				} else {
					missing.push(row);
				}
			}
		}
	}
	walk(null, "");

	// Then look for the file id of an item that is not at its path. Its bytes can be new too: the user
	// renamed and changed it.
	const byFileId = new Map();
	for (const entry of local) {
		if (entry.fileId != null && !owner.has(entry.path)) byFileId.set(entry.fileId, entry);
	}

	function find_moved(row) {
		for (const fileId of [row.fileId, row.writing?.fileId]) {
			const entry = fileId == null ? undefined : byFileId.get(fileId);
			if (entry?.kind === row.kind && !owner.has(entry.path)) return entry;
		}
		return undefined;
	}

	// The list grows: a folder that is found again is walked, a lost folder passes its items on.
	function find_moved_folders() {
		for (let index = 0; index < missing.length; index++) {
			const row = missing[index];
			if (row.kind !== "folder" || at.has(row.id)) continue;
			const entry = find_moved(row);
			if (entry) {
				match(row, entry);
				walk(row.id, entry.path);
				continue;
			}
			for (const child of rowsIn.get(row.id) ?? []) {
				if (seen.has(child.id)) continue;
				seen.add(child.id);
				missing.push(child);
			}
		}
	}
	find_moved_folders();

	// A row can be cut off from the tree when its folder has no row any more. Nobody deleted that file
	// on purpose, so never send such an item to the Trash.
	const cutOff = new Set();
	for (const row of base.values()) {
		if (!row.here || seen.has(row.id)) continue;
		seen.add(row.id);
		cutOff.add(row.id);
		missing.push(row);
	}
	if (cutOff.size > 0) find_moved_folders();
	for (const row of missing) {
		if (row.kind !== "file" || at.has(row.id)) continue;
		const entry = find_moved(row);
		if (entry) match(row, entry);
	}

	// The user can put a file over another known file. Then two rows have its file id. Clear the id of the old
	// row while the path still tells which one is right.
	const idOfFile = new Map();
	for (const [id, entry] of at) if (entry.fileId != null) idOfFile.set(entry.fileId, id);
	for (const row of base.values()) {
		const id = row.fileId == null ? undefined : idOfFile.get(row.fileId);
		if (id !== undefined && id !== row.id && row.here)
			records.push({ do: "settle", id: row.id, patch: { fileId: null } });
	}

	// Leave an item alone while its place on the disk is not sure: a folder that cannot be read, a file
	// that somebody is writing, or a file that is missing for the first time.
	const held = new Set();
	for (const [id, entry] of at) {
		if (entry.busy || is_unsure(entry.path) || (expected.has(id) && is_unsure(expected.get(id)))) held.add(id);
	}
	for (const row of base.values()) if (row.skipped) held.add(row.id);
	for (const row of missing) {
		if (at.has(row.id)) continue;
		const parentId = (row.localPlace ?? row).parentId;
		// The user can rename a file to a skipped name. That is no delete.
		const isSkipped = row.fileId != null && input.skippedFileIds?.has(row.fileId);
		if (isSkipped || held.has(parentId) || (expected.has(row.id) && is_unsure(expected.get(row.id)))) held.add(row.id);
	}

	function is_changed(id) {
		const { hash } = at.get(id);
		const row = base.get(id);
		return hash !== row.localHash && hash !== row.writing?.hash;
	}

	function entry_held(entry) {
		return Boolean(entry.busy) || is_unsure(entry.path);
	}

	// Folders that exist only here, with a known or a busy item somewhere inside.
	const notAlone = new Set();
	for (const entry of local) {
		if (!owner.has(entry.path) && !entry_held(entry)) continue;
		for (let path = parent_of(entry.path); path !== "" && !owner.has(path); path = parent_of(path)) notAlone.add(path);
	}

	// ---- Where each item stands in the cloud ----

	// One item owns each name in a cloud folder. On a disk that ignores upper and lower case, two items
	// can want one name. The one that is there already wins, then one that is on the disk, then the
	// lowest id. The other one is not on this disk.
	const named = new Map();
	const inside = new Map();
	const clashing = new Set();
	for (const item of cloud.values()) {
		if (item.state === "trash" || item.state === "away") continue;
		if (!inside.has(item.parentId)) {
			inside.set(item.parentId, []);
			named.set(item.parentId, new Map());
		}
		inside.get(item.parentId).push(item);
		const names = named.get(item.parentId);
		const key = fold(item.name);
		const other = names.get(key);
		if (other === undefined) {
			names.set(key, item.id);
			continue;
		}
		const order = name_rank(item) - name_rank(cloud.get(other));
		const wins = order < 0 || (order === 0 && item.id < other);
		if (wins) names.set(key, item.id);
		clashing.add(wins ? other : item.id);
	}

	function name_rank(item) {
		if (item.hidden || item.state === "locked") return 3;
		const entry = at.get(item.id);
		if (!entry) return 2;
		const folder = parent_of(entry.path);
		const there =
			(folder === "" ? null : owner.get(folder)) === item.parentId && fold(name_of(entry.path)) === fold(item.name);
		return there ? 0 : 1;
	}

	// "ready", "pending", "trash" or "away". "away" is the careful answer: the caller may have lost
	// access, so nothing of the item may stay here or be sent again.
	const standings = new Map([[null, input.rootLost ? "away" : "ready"]]);
	function standing(id) {
		const known = standings.get(id);
		if (known) return known;
		// Two answers from different moments can put two folders inside each other. Wait for the next one.
		standings.set(id, "unclear");
		const item = cloud.get(id);
		const parent = item ? standing(item.parentId) : "away";
		let result;
		if (!item || item.state === "away" || item.state === "locked" || item.hidden || clashing.has(id)) result = "away";
		else if (parent === "away" || parent === "unclear") result = parent;
		// A folder that is made again is open for everybody who can open its parent. So nothing from a
		// restricted folder in the Trash may be sent again. A restore in the app keeps its list of people.
		else if (item.state === "trash" && item.restricted) result = "away";
		else if (item.state === "trash" || parent === "trash") result = "trash";
		else result = item.state;
		standings.set(id, result);
		return result;
	}

	function sends(item) {
		return twoWay && !item.readOnly && !denied.has(item.id);
	}

	function sends_place(item) {
		return sends(item) && !input.wasOneWay;
	}

	function is_inside_cloud(id, folderId) {
		for (let current = id; current != null; current = cloud.get(current)?.parentId) {
			if (current === folderId) return true;
		}
		return false;
	}

	// ---- Places ----

	// What to do with the place of an item that is on the disk and visible in the cloud:
	// "stay", "settle" (only the row is old), "rename" (use the cloud's place), "move" (send this place),
	// "keep-name" (the cloud refuses this name), or "wait".
	const placeWishes = new Map();
	function place_wish(id) {
		const known = placeWishes.get(id);
		if (known) return known;
		// Items that wait for each other's names in a circle cannot all move in the cloud. Put them back.
		placeWishes.set(id, { go: "rename" });
		const wish = decide_place(id);
		placeWishes.set(id, wish);
		return wish;
	}

	function decide_place(id) {
		const row = base.get(id);
		const item = cloud.get(id);
		const path = at.get(id).path;
		const folder = parent_of(path);
		// Undefined for a folder that the cloud does not have.
		const parentId = folder === "" ? null : owner.get(folder);
		const name = name_of(path);
		if (parentId === item.parentId && name === item.name) {
			return { go: same_place(row, item) && !row.localPlace ? "stay" : "settle" };
		}

		if (!same_place(row, item) || row.localPlace?.parked) return { go: "rename" };
		if (parentId === item.parentId && fold(name) === fold(item.name)) return { go: "stay" };
		if (!sends_place(item)) return { go: "rename" };

		// The user moved it into a folder that exists only here. That folder must be sent first.
		if (parentId === undefined) return { go: way_to_cloud(folder) === "soon" ? "wait" : "rename" };
		if (standing(parentId) !== "ready" || is_inside_cloud(parentId, id)) return { go: "rename" };

		const other = named.get(parentId)?.get(fold(name));
		const taken = other !== undefined && other !== id;
		if (taken && !gives_name(other)) return { go: "rename" };
		const action = { do: "move", id, path, parentId, name, fileId: at.get(id).fileId };
		const note = at.get(id).badName ?? (refused.has(action_key(action)) ? "refused" : undefined);
		if (note) {
			// Remember this place, so that the item is found here also after a program replaced the file.
			const place = { parentId, name };
			return row.localPlace && same_place(row.localPlace, place) ? { go: "stay", note } : { go: "keep-name", place };
		}
		return taken ? { go: "wait" } : { go: "move", action };
	}

	// True when our own cloud actions will free the name of this item.
	function gives_name(id) {
		if (held.has(id)) return true;
		if (standing(id) !== "ready") return false;
		const wish = at.has(id) ? place_wish(id).go : missing_wish(id);
		return wish === "move" || wish === "trash" || wish === "wait";
	}

	// Sync was about to take away this item, or a folder above it that is not here.
	function is_leaving(row) {
		const above = new Set();
		for (let current = row; current && !above.has(current);) {
			if (current.leaving) return true;
			above.add(current);
			const { parentId } = current.localPlace ?? current;
			current = parentId === null || at.has(parentId) ? undefined : base.get(parentId);
		}
		return false;
	}

	// What to do with a visible item that is not on the disk: "again" (write it), "trash" (the user
	// deleted it here), "refused", or "wait".
	const missingWishes = new Map();
	function missing_wish(id) {
		const known = missingWishes.get(id);
		if (known) return known;
		missingWishes.set(id, "again");
		const wish = decide_missing(id);
		missingWishes.set(id, wish);
		return wish;
	}

	function decide_missing(id) {
		const row = base.get(id);
		const item = cloud.get(id);
		if (held.has(id)) return "wait";
		if (!row?.here || is_leaving(row) || cutOff.has(id)) return "again";
		if (!sends_place(item) || item.version !== row.version || !same_place(row, item)) return "again";
		// After "delete, then Undo" the folder would come back as an open one. Delete it in the app.
		if (item.restricted) return "again";
		if (refused.has(action_key({ do: "trash", id }))) return "refused";
		if (item.kind === "file") return "trash";

		// Delete a folder only when everything inside is known, unchanged and deleted here too.
		let wish = "trash";
		for (const child of inside.get(id) ?? []) {
			let next = "again";
			if (held.has(child.id)) next = "wait";
			else if (standing(child.id) !== "ready") next = "again";
			else if (!at.has(child.id)) next = missing_wish(child.id);
			else if (["move", "wait"].includes(place_wish(child.id).go)) next = "wait";
			if (next === "again" || next === "refused") return "again";
			if (next === "wait") wish = "wait";
		}
		return wish;
	}

	function can_send(entry) {
		if (entry.badName || entry.problem) return false;
		const kind = entry.kind === "folder" ? "send-folder" : "send-new";
		return !refused.has(action_key({ do: kind, path: entry.path, hash: entry.hash }));
	}

	// Can something inside this local folder reach the cloud? "ready", "soon" or "never".
	const ways = new Map();
	function way_to_cloud(folder) {
		if (folder === "") return "ready";
		const known = ways.get(folder);
		if (known) return known;
		const id = owner.get(folder);
		let way;
		if (id === undefined) {
			const parentId = parent_of(folder) === "" ? null : owner.get(parent_of(folder));
			const other = parentId === undefined ? undefined : named.get(parentId)?.get(fold(name_of(folder)));
			// The user can put a folder into a new folder that has its old name. The cloud cannot do that move.
			const isTaken = other !== undefined && (at.has(other) ? !gives_name(other) : standing(other) !== "ready");
			const goes = twoWay && can_send(entry_at(folder)) && !isTaken;
			way = goes && way_to_cloud(parent_of(folder)) !== "never" ? "soon" : "never";
		} else if (held.has(id)) {
			way = "soon";
		} else if (standing(id) === "trash") {
			way = ["send", "wait"].includes(gone_folder_wish(id)) ? "soon" : "never";
		} else {
			way = standing(id) === "ready" ? "ready" : "never";
		}
		ways.set(folder, way);
		return way;
	}

	// What to do with a folder that is on the disk and gone in the cloud: "remove" (it is empty), "send"
	// (it holds new files, so make it again), "kept" (something must stay here), or "wait".
	function gone_folder_wish(id) {
		const entry = at.get(id);
		let send = false;
		let kept = Boolean(entry.skippedInside);
		for (const child of folders.get(entry.path)?.values() ?? []) {
			const childId = owner.get(child.path);
			if (childId === undefined) {
				if (standing(id) === "away" || entry_held(child)) return "wait";
				if (twoWay && can_send(child)) send = true;
				else kept = true;
				continue;
			}
			if (held.has(childId) || standing(childId) !== "trash") return "wait";
			if (child.kind === "folder") {
				if (gone_folder_wish(childId) !== "kept") return "wait";
				kept = true;
			} else {
				if (twoWay || !is_changed(childId)) return "wait";
				kept = true;
			}
		}
		return send ? "send" : kept ? "kept" : "remove";
	}

	// ---- Paths ----

	function folder_path(id) {
		return id === null ? "" : at.get(id)?.path;
	}

	// Items that sync expects at a path where they are not any more. While such a row is there, a new item
	// at this path would be taken for the old one.
	const expecting = new Map();
	for (const [id, path] of expected) {
		if (at.has(id) && fold(at.get(id).path) === fold(path)) continue;
		if (!expecting.has(fold(path))) expecting.set(fold(path), []);
		expecting.get(fold(path)).push(id);
	}

	// True for an item that is gone in the cloud and stays here, because of a local edit.
	function is_kept(id) {
		const entry = at.get(id);
		if (!entry || standing(id) !== "trash") return false;
		if (entry.kind === "folder") return gone_folder_wish(id) === "kept";
		return !twoWay && is_changed(id);
	}

	function place_here(entry) {
		let folder = parent_of(entry.path);
		while (folder !== "" && !owner.has(folder)) folder = parent_of(folder);
		if (folder === "") return { parentId: null, name: entry.path };
		return { parentId: owner.get(folder), name: entry.path.slice(folder.length + 1) };
	}

	// Correct those rows first. True when the path has no such row.
	const corrected = new Set();
	function nobody_expects(path, id) {
		let nobody = true;
		for (const other of expecting.get(fold(path)) ?? []) {
			if (other === id) continue;
			nobody = false;
			if (corrected.has(other) || held.has(other)) continue;
			const entry = at.get(other);
			let patch;
			if (entry) patch = { localPlace: place_here(entry) };
			else if (cloud.has(other) && missing_wish(other) === "again") patch = { here: false, localPlace: null };
			if (!patch) continue;
			corrected.add(other);
			records.push({ do: "settle", id: other, patch });
		}
		return nobody;
	}

	// Look at a path that an item wants: `free`, taken by `entry` (`other` is its item), or not now.
	function claim(path, id) {
		if (is_unsure(path)) return {};
		const entry = entry_at(path);
		if (!entry) return nobody_expects(path, id) ? { free: true } : {};
		const other = owner.get(entry.path);
		if (other === id) return { free: true };
		if (other === undefined) return entry_held(entry) ? {} : { entry };
		if (held.has(other)) return {};
		// An item that only stays because of a local edit gives its name away.
		return is_kept(other) ? { entry, other } : { waitsFor: other };
	}

	// What the caller must find on the disk before it moves something or takes it away: the bytes of a file,
	// the file id of a folder.
	function check(entry) {
		return { kind: entry.kind, expect: entry.hash, fileId: entry.fileId };
	}

	const newNames = new Set();
	function set_aside(entry, id, forget) {
		const folder = parent_of(entry.path);
		const parentId = folder === "" ? null : owner.get(folder);
		const row = base.get(id);
		const oldName = row?.localPlace?.parked ? row.name : name_of(entry.path);
		for (let attempt = 0; ; attempt++) {
			const name = conflict_name(oldName, entry.kind, attempt);
			const to = join_path(folder, name);
			if (folders.get(folder).has(fold(name)) || newNames.has(fold(to))) continue;
			if (parentId !== undefined && named.get(parentId)?.has(fold(name))) continue;
			newNames.add(fold(to));
			diskActions.push({ do: "set-aside", id, from: entry.path, to, ...check(entry), forget });
			return;
		}
	}

	// The item at a wanted path, and the item that wants it.
	const waitsFor = new Map();

	// ---- Items that sync knows ----

	for (const [id, row] of base) {
		if (held.has(id)) continue;
		const state = standing(id);
		if (state === "unclear") continue;
		const entry = at.get(id);

		if (state === "trash" || state === "away") {
			if (!entry) {
				records.push({ do: "forget", id });
			} else if (entry.kind === "folder") {
				const wish = gone_folder_wish(id);
				if (wish === "remove") diskActions.push({ do: "remove-folder", id, path: entry.path, ...check(entry) });
				// Never leave or send a name that only parking made.
				else if (wish !== "wait" && row.localPlace?.parked) set_aside(entry, id, true);
				else if (wish === "send") records.push({ do: "forget", id });
				else if (wish === "kept") notes.push({ why: "folder-kept", id, path: entry.path });
			} else if (!is_changed(id)) {
				// "Replace" in the app puts the old file in the Trash and uploads a new one to its path. Keep
				// the old bytes until the new ones are ready. Only the word "Trash" allows this: without it
				// the caller may have lost access.
				const folder = parent_of(entry.path);
				const parentId = folder === "" ? null : owner.get(folder);
				const next = parentId === undefined ? undefined : named.get(parentId)?.get(fold(name_of(entry.path)));
				if (state === "trash" && next !== undefined && standing(next) === "pending") {
					notes.push({ why: "pending", id: next, path: entry.path });
				} else {
					diskActions.push({ do: "remove", id, path: entry.path, ...check(entry) });
				}
			} else if (state === "away") {
				diskActions.push({ do: "to-safety", id, path: entry.path, ...check(entry) });
			} else if (row.localPlace?.parked) {
				set_aside(entry, id, true);
			} else if (twoWay) {
				// An edit wins over a delete. Without its row the file is new, and new files are sent.
				records.push({ do: "forget", id });
			} else {
				notes.push({ why: "edited-in-trash", id, path: entry.path });
			}
			continue;
		}

		if (!entry) continue;
		const item = cloud.get(id);
		const path = entry.path;

		if (row.writing) {
			const { version, hash } = row.writing;
			const written = { version, cloudHash: hash, localHash: hash, fileId: entry.fileId, leaving: false };
			const patch = entry.hash === hash ? { ...written, writing: null } : { writing: null };
			records.push({ do: "settle", id, patch });
			continue;
		}

		const wish = place_wish(id);
		if (wish.note) notes.push({ why: wish.note, id, path });
		if (wish.go === "settle") {
			const { parentId, name } = item;
			records.push({ do: "settle", id, patch: { parentId, name, localPlace: null, leaving: false } });
			continue;
		}
		if (wish.go === "keep-name") {
			records.push({ do: "settle", id, patch: { localPlace: wish.place, leaving: false } });
			continue;
		}
		if (wish.go === "move") {
			cloudActions.push(wish.action);
			continue;
		}
		if (wish.go === "rename") {
			const folder = folder_path(item.parentId);
			// A folder cannot go into itself. The folder that it wants to enter moves out first.
			const possible = folder !== undefined && folder !== path && !folder.startsWith(path + "/");
			const to = possible ? join_path(folder, item.name) : undefined;
			const spot = possible ? claim(to, id) : {};
			if (spot.free) {
				diskActions.push({ do: "rename", id, from: path, to, ...check(entry) });
				continue;
			}
			if (spot.entry) {
				set_aside(spot.entry, spot.other, true);
				continue;
			}
			if (spot.waitsFor !== undefined) waitsFor.set(spot.waitsFor, id);
		}

		if (entry.kind === "file" && item.state === "ready") {
			const changedThere = item.version !== row.version;
			const changedHere = entry.hash !== row.localHash;
			if (changedThere && !changedHere) {
				diskActions.push({ do: "write", id, path, version: item.version, expect: entry.hash });
				continue;
			}
			if (changedThere && changedHere) {
				const bytes = fetched.get(id);
				if (bytes?.version !== item.version) {
					diskActions.push({ do: "fetch", id, path, version: item.version });
				} else if (row.sending != null && row.sending === bytes.hash) {
					// Sync stopped after its own save. The cloud has our earlier bytes, so this is no conflict.
					const patch = { version: item.version, cloudHash: bytes.hash, localHash: bytes.hash, sending: null };
					records.push({ do: "settle", id, patch });
				} else if (same_bytes(entry, bytes.hash)) {
					const patch = { version: item.version, cloudHash: bytes.hash, localHash: entry.hash, fileId: entry.fileId };
					records.push({ do: "settle", id, patch });
				} else {
					set_aside(entry, id, false);
				}
				continue;
			}
			if (changedHere) {
				if (same_bytes(entry, row.cloudHash)) {
					records.push({ do: "settle", id, patch: { localHash: entry.hash, fileId: entry.fileId } });
					continue;
				}
				const action = {
					do: "save",
					id,
					path,
					hash: entry.hash,
					sending: entry.textHash ?? entry.hash,
					version: row.version,
				};
				if (!sends(item)) {
					notes.push({ why: item.readOnly ? "read-only" : denied.has(id) ? "refused" : "changed-here", id, path });
				} else if (entry.problem || refused.has(action_key(action))) {
					notes.push({ why: entry.problem ?? "refused", id, path });
				} else {
					saves.push(action);
					continue;
				}
			}
		}

		if (row.leaving || (entry.fileId ?? null) !== (row.fileId ?? null)) {
			records.push({ do: "settle", id, patch: { fileId: entry.fileId, leaving: false } });
		}
	}

	// ---- Cloud items that are not on the disk ----

	const trashes = [];
	let trashedFiles = 0;
	for (const [id, item] of cloud) {
		if (at.has(id) || held.has(id)) continue;
		const state = standing(id);
		if (state !== "ready") {
			if (clashing.has(id)) notes.push({ why: "name-clash", id });
			else if (item.hidden) notes.push({ why: item.hidden, id });
			else if (item.state === "locked") notes.push({ why: "locked", id });
			else if (state === "pending") notes.push({ why: "pending", id });
			continue;
		}

		const wish = missing_wish(id);
		if (wish === "wait") continue;
		if (wish === "refused") {
			notes.push({ why: "refused", id });
			continue;
		}
		if (wish === "trash") {
			if (item.kind === "file") trashedFiles++;
			const parentWish = item.parentId === null || at.has(item.parentId) ? null : missing_wish(item.parentId);
			// One call for the whole folder, so that the Trash has one entry.
			if (parentWish !== "trash" && parentWish !== "wait") {
				trashes.push({ do: "trash", id, kind: item.kind, version: item.version });
			}
			continue;
		}

		const folder = folder_path(item.parentId);
		if (folder === undefined) continue;
		const path = join_path(folder, item.name);
		const spot = claim(path, id);
		if (spot.free) {
			if (item.kind === "folder") diskActions.push({ do: "make-folder", id, path });
			else diskActions.push({ do: "write", id, path, version: item.version, expect: null });
		} else if (spot.entry && spot.entry.kind === item.kind) {
			const join = { do: "join", id, path: spot.entry.path, kind: item.kind, instead: spot.other };
			const bytes = fetched.get(id);
			if (item.kind === "folder") {
				records.push({ ...join, fileId: spot.entry.fileId });
			} else if (bytes?.version !== item.version) {
				diskActions.push({ do: "fetch", id, path, version: item.version });
			} else if (same_bytes(spot.entry, bytes.hash)) {
				const { hash, fileId } = spot.entry;
				records.push({ ...join, version: item.version, cloudHash: bytes.hash, localHash: hash, fileId });
			} else {
				set_aside(spot.entry, spot.other, true);
			}
		} else if (spot.entry) {
			set_aside(spot.entry, spot.other, true);
		} else if (spot.waitsFor !== undefined) {
			waitsFor.set(spot.waitsFor, id);
		}
	}

	// A lost drive or a wrong command can look like many deletes. Count the whole day, because a tool can
	// delete a few files in each round.
	let knownFiles = lastDay.deletes;
	for (const row of base.values()) if (row.kind === "file") knownFiles++;
	const deletes = lastDay.deletes + trashedFiles;
	const isMassDelete =
		deletes > MASS_DELETE_FILES || (knownFiles >= MASS_DELETE_SHARE_FROM && deletes * 2 > knownFiles);
	if (trashedFiles > 0 && isMassDelete && !confirmed.has("mass-delete"))
		asks.push({ ask: "mass-delete", files: deletes });
	else cloudActions.push(...trashes);

	// ---- Entries that exist only here ----

	for (const entry of local) {
		if (owner.has(entry.path) || entry_held(entry)) continue;
		const { path } = entry;
		const folder = parent_of(path);
		const parentId = folder === "" ? null : owner.get(folder);
		if (parentId === undefined) {
			if (way_to_cloud(folder) === "never") notes.push({ why: "only-here", path });
			continue;
		}
		if (held.has(parentId)) continue;
		const state = standing(parentId);
		if (state === "away") {
			// The owner may have moved or locked this folder. Making it again would open it for others.
			if (!notAlone.has(path)) {
				diskActions.push({ do: "to-safety", id: undefined, path, ...check(entry) });
			}
			continue;
		}
		const other = named.get(parentId)?.get(fold(name_of(path)));
		if (state === "trash" || !twoWay) {
			notes.push({ why: "only-here", path });
		} else if (state !== "ready") {
			continue;
		} else if (other !== undefined) {
			// A file that is new on both sides is handled with the cloud item above.
			if (standing(other) !== "ready" || at.has(other)) notes.push({ why: "name-taken", path });
		} else if (!can_send(entry)) {
			notes.push({ why: entry.badName ?? entry.problem ?? "refused", path });
		} else {
			const place = { path, parentId, name: name_of(path), fileId: entry.fileId };
			if (entry.kind === "folder") newItems.push({ do: "send-folder", ...place });
			else newItems.push({ do: "send-new", ...place, hash: entry.hash });
		}
	}

	// Without a base, sync cannot tell a new file from one that was deleted or locked long ago.
	const newFiles = newItems.filter((action) => action.do === "send-new").length;
	const isFirst = Boolean(input.firstSend) && newItems.length > 0 && !confirmed.has("first-send");
	const sentFiles = lastDay.sends + saves.length + newFiles;
	const isMany = saves.length + newFiles > 0 && sentFiles > MANY_SENDS_FILES && !confirmed.has("many-sends");
	if (isFirst) asks.push({ ask: "first-send", files: newFiles });
	if (isMany) asks.push({ ask: "many-sends", files: sentFiles });
	if (!isMany) cloudActions.push(...saves);
	if (!isMany && !isFirst) cloudActions.push(...newItems);

	// Items that want each other's paths in a circle: give one of them a free name for a moment. Do it
	// only when nothing else can run, because any other action can open the circle.
	if (records.length + diskActions.length + cloudActions.length === 0) {
		const parked = new Set();
		for (const [there, wants] of waitsFor) {
			// An item can want the path of the folder that it is in. Then this item goes out first.
			const isInside = at.get(wants)?.path.startsWith(at.get(there).path + "/");
			const id = isInside ? wants : there;
			const entry = at.get(id);
			if (parked.has(id) || held.has(id) || base.get(id).localPlace?.parked) continue;
			// A folder that is gone in the cloud can hold an item that wants to go into the folder with its name.
			const isGone = ["trash", "away"].includes(standing(id)) && entry.kind === "folder";
			if (!isGone && (!["ready", "pending"].includes(standing(id)) || place_wish(id).go !== "rename")) continue;
			parked.add(id);
			diskActions.push({ do: "park", id, from: entry.path, to: park_name(id), ...check(entry) });
		}
	}

	// Do not change a row that this plan deletes.
	const forgotten = new Set(records.filter((record) => record.do === "forget").map((record) => record.id));
	const kept = records.filter((record) => record.do !== "settle" || !forgotten.has(record.id));
	return { actions: [...kept, ...without_old_paths(diskActions, cloudActions)], notes, asks };
}

/**
 * A folder that moves changes the paths below it. Leave out the later actions that would use an old path.
 * The next plan has them with the new path.
 */
function without_old_paths(diskActions, cloudActions) {
	// Files that must leave go first, so that a full disk or a slow download cannot keep them here.
	const leaves = (action) => ["remove", "remove-folder", "to-safety"].includes(action.do);
	diskActions = [...diskActions.filter(leaves), ...diskActions.filter((action) => !leaves(action))];
	const moves = (action) =>
		action.kind === "folder" && ["rename", "park", "set-aside", "to-safety"].includes(action.do);
	const ordered = [...diskActions.filter(moves), ...diskActions.filter((action) => !moves(action)), ...cloudActions];
	const moved = new Set();
	if (!ordered.some(moves)) return ordered;

	return ordered.filter((action) => {
		const paths = [action.path, action.from, action.to].filter((path) => path !== undefined);
		for (const path of paths) {
			for (let current = path; current !== ""; current = parent_of(current)) {
				if (moved.has(current)) return false;
			}
		}
		if (moves(action)) for (const path of paths) moved.add(path);
		return true;
	});
}

const placed = { here: true, leaving: false, localPlace: null, writing: null, sending: null, skipped: false };

/**
 * The changes to save before an action runs. Each change is `{ in: "base" | "cloud", id, row }`, and
 * `row: null` deletes it.
 *
 * If sync stops after it took a file away, the missing file must not look like a delete by the user. If it
 * stops after it wrote a file, that file must not look like a new one.
 *
 * Call it for a `write` after the download and before the file goes to its path. `bytes` is then
 * { version, hash, fileId } of the downloaded file.
 */
export function before_action(action, base, cloud, bytes) {
	const row = action.id === undefined ? undefined : base.get(action.id);
	if (action.do === "make-folder" || (action.do === "write" && action.expect === null)) {
		const { id, kind, parentId, name } = cloud.get(action.id);
		const unknown = { version: null, cloudHash: null, localHash: null, fileId: bytes?.fileId ?? null };
		const place = { id, kind, parentId, name, ...unknown, ...placed };
		return [{ in: "base", id, row: { ...place, leaving: true, writing: bytes ?? null } }];
	}
	if (!row) return [];
	if (action.do === "write") return [{ in: "base", id: row.id, row: { ...row, leaving: true, writing: bytes } }];
	// Save the file id too. A program can have replaced the file since the last sync, and after a stop only
	// this id finds the file at its new path.
	const fileId = action.fileId ?? row.fileId;
	if (action.do === "park") {
		const localPlace = { parentId: null, name: action.to, parked: true };
		return [{ in: "base", id: row.id, row: { ...row, fileId, leaving: true, localPlace } }];
	}
	// Somebody can restore an item from the Trash before the next round. Then it must not go there a second time.
	if (["rename", "set-aside", "remove", "remove-folder", "to-safety", "trash"].includes(action.do)) {
		return [{ in: "base", id: row.id, row: { ...row, fileId, leaving: true } }];
	}
	if (action.do === "save") return [{ in: "base", id: row.id, row: { ...row, sending: action.sending } }];
	return [];
}

/**
 * The changes to save after an action worked. `done` holds what only the work can tell: the new file id,
 * and the id, version and hash that the server answered.
 */
export function after_action(action, done, base, cloud) {
	const { id } = action;
	const row = base.get(id);
	const item = cloud.get(id);
	const base_row = (value) => ({ in: "base", id: value.id, row: value });
	const cloud_row = (value) => ({ in: "cloud", id: value.id, row: value });
	const forget = (gone) => ({ in: "base", id: gone, row: null });

	switch (action.do) {
		case "forget":
		case "remove":
		case "remove-folder":
			return [forget(id)];
		case "to-safety":
			return row ? [forget(id)] : [];
		case "settle":
			return [base_row({ ...row, ...action.patch })];
		case "join": {
			const { version = null, cloudHash = null, localHash = null, fileId } = action;
			const { kind, parentId, name } = item;
			const joined = base_row({ id, kind, parentId, name, version, cloudHash, localHash, fileId, ...placed });
			return action.instead === undefined ? [joined] : [forget(action.instead), joined];
		}
		case "make-folder": {
			const { kind, parentId, name } = item;
			const bytes = { version: item.version ?? null, cloudHash: null, localHash: null };
			return [base_row({ id, kind, parentId, name, ...bytes, fileId: done.fileId, ...placed })];
		}
		case "write": {
			// The server can answer with newer bytes than the plan asked for. Save the version of these bytes.
			const bytes = { version: done.version, cloudHash: done.hash, localHash: done.hash, fileId: done.fileId };
			const { kind, parentId, name } = item;
			const written =
				action.expect === null
					? { id, kind, parentId, name, ...bytes, ...placed }
					: { ...row, ...bytes, leaving: false, writing: null, sending: null };
			return [base_row(written), cloud_row({ ...item, version: done.version })];
		}
		case "fetch":
			// The caller keeps the hash in `fetched`. Newer bytes than the plan asked for are the new cloud version.
			return [cloud_row({ ...item, version: done.version })];
		case "rename":
			return [base_row({ ...row, parentId: item.parentId, name: item.name, ...placed })];
		case "park":
			return [];
		case "set-aside":
			if (!row) return [];
			return action.forget ? [forget(id)] : [base_row({ ...row, here: false, leaving: false, localPlace: null })];
		case "save":
			return [
				base_row({ ...row, version: done.version, cloudHash: done.hash, localHash: action.hash, sending: null }),
				cloud_row({ ...item, version: done.version }),
			];
		case "send-new":
		case "send-folder": {
			const kind = action.do === "send-new" ? "file" : "folder";
			const { parentId, name, fileId } = action;
			const version = done.version ?? null;
			const bytes = { version, cloudHash: done.hash ?? null, localHash: action.hash ?? null };
			return [
				base_row({ id: done.id, kind, parentId, name, ...bytes, fileId, ...placed }),
				cloud_row({
					id: done.id,
					kind,
					parentId,
					name,
					state: "ready",
					version,
					readOnly: false,
					restricted: false,
					hidden: null,
				}),
			];
		}
		case "move": {
			const { parentId, name } = action;
			return [base_row({ ...row, parentId, name, ...placed }), cloud_row({ ...item, parentId, name })];
		}
		case "trash":
			// The items inside follow with the next plan: their folder is in the Trash now.
			return [forget(id), cloud_row({ ...item, state: "trash" })];
		default:
			return [];
	}
}
