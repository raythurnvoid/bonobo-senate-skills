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
// Run the actions in the order of the list, and plan again when one of them does not fit any more. The user can
// change the disk after the plan. So look at the disk again right before each action:
// - `kind`, `expect` (the hash of a file) and `fileId`: what must be at `path` or `from`. `expect: null`: nothing.
// - `folderFileId`: the file id of the folder that the action writes into. When the user swaps two folders, a path
//   leads to another folder, and a private file could land in an open one.
// An id that is null is not checked: that is the synced folder itself, or a disk without file ids.
// - `there`: only for "trash". The file id of another entry that has the path of the deleted item now, or null. When
//   something else of the same `kind` is there, the user took the delete back.
//
// Row of `base`:
//   { id, kind, parentId, name, version, cloudHash, localHash, fileId, here, leaving, localPlace, writing, sending, skipped,
//     own }
//   - `parentId` is null for an item directly inside the synced folder.
//   - The two hashes can differ: the server changes line ends and removes a byte order mark.
//   - `here`: the item was on the disk after the last sync. Only then a missing file means "deleted here".
//   - `leaving`: an action of sync on this item has started, and its result is not saved. What changed on the
//     disk is then our own work.
//   - `writing`: { version, hash, fileId } of the cloud bytes that sync was about to put on the disk. If sync
//     stops after that, the file must not look like a new file of the user. It also has an `id` when these are the bytes
//     of another item: the new file that takes the place of this one.
//   - `sending`: hash of the bytes that sync was about to save in the cloud.
//   - `skipped`: the user skips this name now, or the name of a folder that it is in, in the cloud or here. Leave the
//     item alone on both sides.
//   - `own`: the user made these bytes, and the cloud has the same ones. When the synced folder is lost, the file stays.
//   - `localPlace`: { parentId, name, parked, aside } when the item is at another place on this disk. The name is
//     a path when the item is inside a folder that exists only here. With `parked` or `aside`, sync gave this name and
//     not the user, so it is never sent.
//
// Item of `cloud`:
//   { id, kind, parentId, name, state, version, readOnly, restricted, hidden }
//   - `state` is "ready", "pending" (still uploading), "locked", "trash", or "away" (gone, reason unknown).
//   - `restricted`: this folder has its own list of people.
//   - `hidden`: why this name cannot be on this disk (it is skipped or not safe), or null. The notes show it.
//
// Entry of `local`:
//   { path, kind, hash, textHash, fileId, busy, badName, problem, skippedInside }
//   - `path` is relative to the synced folder, with "/" between names.
//   - `fileId` is null where the disk has no safe file ids. Do not use two-way there.
//   - `textHash` is the hash after the text changes that the server makes.
//   - `busy`: the file is not quiet yet. `badName`: the cloud refuses the name. `problem`: it cannot be sent.
//     The last two are a reason for the notes, or null.
//   - `skippedInside`: this folder holds an entry with a skipped name.
//
// The answer is { actions, notes, asks }.
// - `actions`, in this order:
//   - only rows change: "forget", "settle", "join" (a new cloud item and a local entry are the same).
//   - on the disk: "make-folder", "write", "rename", "park" (a free name for a moment), "set-aside" (a conflict
//     copy), "remove", "remove-folder", "to-safety", "fetch" (download only to compare).
//   - a question: "check-trash" (is this item in the Trash? Put the answer in `inTrash` and plan again). Only files
//     that must leave go before it.
//   - in the cloud: "save", "send-new", "send-folder", "move", "trash".
// - `notes`: { why, id, path }, what stays different. `why` is "changed-here", "read-only", "refused", "pending",
//   "locked", "only-here", "name-taken", "name-clash", "edited-in-trash", "folder-kept", "skipped", "waiting" (for the place
//   of an item that the caller leaves alone), "not-downloaded" (the old file is still at the path of this new one), or the
//   reason in `hidden`, `badName` or `problem`.
// - `asks`: { ask, files }. "mass-delete", "first-send" and "many-sends" wait until the user accepts them.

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
 * - `twoWay`: also send local changes. `caseSensitive`: "a.md" and "A.md" are two files on this disk.
 * - `conflict_name`: the name of a conflict copy, another one for each `attempt`. `park_name`: a free name.
 * - `rootLost`: the server says that the caller may not open the synced folder itself any more.
 * - `wasOneWay`: the first plans after a change to two-way. Local deletes and renames from the one-way time
 *   meant nothing, so undo them. Keep it until a plan has no actions while no file is busy or missing for the
 *   first time: until then a local delete is not in the plan yet.
 * - `firstSend`: the first two-way sync into a folder that already holds files.
 * - `lastDay`: { deletes, sends }, files of the last 24 hours. `confirmed`: asks that the user accepted.
 * - `fetched`: cloud bytes that were downloaded only to compare them. `refused`: keys of refused actions.
 * - `inTrash`: the answers for "check-trash", by id. True only when the server said that the item is in the Trash or
 *   deleted for ever.
 * - `denied`: ids of items that the caller may not write. `unsure`: paths to leave alone.
 * - `skippedFileIds`: file ids of the local entries with a skipped name. They are not in `local`.
 * - `is_left`: true for an action that already failed in this round. The plan must work without it. Actions that only
 *   change a row are never left.
 */
export function plan_sync(input) {
	const { base, cloud, local, twoWay, conflict_name, park_name } = input;
	const fetched = input.fetched ?? new Map();
	const refused = input.refused ?? new Map();
	const inTrash = input.inTrash ?? new Map();
	const denied = input.denied ?? new Set();
	const confirmed = new Set(input.confirmed ?? []);
	const lastDay = input.lastDay ?? { deletes: 0, sends: 0 };
	const is_left = input.is_left ?? (() => false);
	const fold = input.caseSensitive ? (text) => text : (text) => text.toLowerCase();
	const unsure = new Set((input.unsure ?? []).map(fold));

	const rowActions = [];
	const diskActions = [];
	const cloudActions = [];
	const notes = [];
	const asks = [];
	// These wait for an answer when there are too many of them, and new items also on the first two-way sync. All
	// other actions go on.
	const saves = [];
	const newItems = [];

	// Folded folder path to its entries by folded name.
	const folders = new Map([["", new Map()]]);
	for (const entry of local) {
		const path = fold(entry.path);
		const parent = parent_of(path);
		if (!folders.has(parent)) folders.set(parent, new Map());
		folders.get(parent).set(name_of(path), entry);
		if (entry.kind === "folder" && !folders.has(path)) folders.set(path, new Map());
	}

	function entry_at(path) {
		return folders.get(fold(parent_of(path)))?.get(fold(name_of(path)));
	}

	// An unsure path covers everything below it.
	function is_unsure(path) {
		if (unsure.size === 0) return false;
		for (let current = path; ; current = parent_of(current)) {
			if (unsure.has(fold(current))) return true;
			if (current === "") return false;
		}
	}

	// Which local entry is which item.

	const rowsIn = new Map();
	for (const row of base.values()) {
		if (!row.here) continue;
		const { parentId } = row.localPlace ?? row;
		if (!rowsIn.has(parentId)) rowsIn.set(parentId, []);
		rowsIn.get(parentId).push(row);
	}

	// Item id to its local entry, and the path of an entry to its item id.
	const at = new Map();
	const owner = new Map();
	// Item id to the path where the last sync left it.
	const expected = new Map();
	// Rows that are not at their path. Some of them are found again by their file id.
	const missing = [];
	const seen = new Set();

	function match(row, entry) {
		at.set(row.id, entry);
		owner.set(entry.path, row.id);
	}

	const diskIds = new Set(input.skippedFileIds);
	for (const entry of local) if (entry.fileId != null) diskIds.add(entry.fileId);
	// Also of an item that is about to come back: its old file can be at the path of another item.
	const knownIds = new Set();
	// Each file that is here, as its id and its bytes.
	const ownBytes = new Set();
	for (const row of base.values()) {
		if (row.fileId == null) continue;
		knownIds.add(row.fileId);
		if (row.here) ownBytes.add(row.fileId + " " + row.localHash);
	}

	// "trash" or "away" when the item is gone in the cloud. `standing` below knows more, but it needs to know first
	// which entry is which item. An item with a skipped name is not here, so it counts as "away", but not with `isSkipped`.
	function gone_as(id, isSkipped = false) {
		const above = new Set();
		let result;
		let isRestricted = false;
		for (let current = id; current !== null && !above.has(current); current = cloud.get(current).parentId) {
			const item = cloud.get(current);
			if (!item || (item.hidden && !isSkipped) || !["ready", "pending", "trash"].includes(item.state)) return "away";
			isRestricted ||= item.restricted;
			if (item.state === "trash") result = isRestricted ? "away" : "trash";
			if (result === "away") return result;
			above.add(current);
		}
		return result;
	}

	// The path of this row can hold something else now.
	function is_other_entry(row, entry) {
		const { fileId, hash } = entry;
		if (fileId != null && fileId === row.fileId) return false;
		const isKnown = knownIds.has(fileId);
		const isElsewhere = diskIds.has(row.fileId);
		// The path holds another known folder, or this folder is somewhere else. Trust the ids then: private
		// files must not land in an open folder because two folders changed their names.
		if (row.kind === "folder") return isKnown || isElsewhere;

		if (hash === row.writing?.hash || !(isKnown || row.leaving)) return false;
		const gone = gone_as(row.id);
		// The user put another file that sync knows at the path of a file that is gone. When it has the unchanged bytes of
		// the file that is gone, it must go like that one. But two files can have the same bytes from the start.
		if (gone && isKnown && (hash !== row.localHash || ownBytes.has(fileId + " " + hash))) return true;
		// What is at the path of a lost file can be an edit of it, so it must go too.
		if (gone === "away") return false;
		// Sync stopped. It had moved the file already, or the new file did not arrive.
		return row.leaving && (isElsewhere || (row.localHash === null && (isKnown || fileId == null)));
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
				if (entry && entry.kind === row.kind && !owner.has(entry.path) && !is_other_entry(row, entry)) {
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
				if (expected.has(row.id)) {
					expected.set(child.id, join_path(expected.get(row.id), (child.localPlace ?? child).name));
				}
				missing.push(child);
			}
		}
	}
	find_moved_folders();

	// A row can be cut off from the tree: its folder has no row any more, or two folders change places and each row
	// names the other one as its folder. Nobody deleted these items on purpose, so never send them to the Trash.
	const cutOff = new Set();
	for (const row of base.values()) if (row.here && !seen.has(row.id)) cutOff.add(row.id);
	// Folders first. A file is looked for at its path when its folder is found again.
	for (const kind of cutOff.size > 0 ? ["folder", "file"] : []) {
		for (const id of cutOff) {
			if (seen.has(id) || base.get(id).kind !== kind) continue;
			seen.add(id);
			missing.push(base.get(id));
		}
		find_moved_folders();
	}
	for (const row of missing) {
		if (row.kind !== "file" || at.has(row.id)) continue;
		const entry = find_moved(row);
		if (entry) match(row, entry);
	}

	// Leave an item alone while its place on the disk is not sure: a folder that cannot be read, a file
	// that somebody is writing, or a file that is missing for the first time.
	const held = new Set();
	// The ones that stay on hold until the user changes the skipped names.
	const leftAlone = new Set();
	for (const [id, entry] of at) {
		// It was found again at another place, but a link has its old one. In two-way that could be sent as a move. In
		// one-way nothing is sent, and a file whose access is lost must not stay because of the link.
		const isOldPlaceUnsure = twoWay && expected.has(id) && is_unsure(expected.get(id));
		if (entry_held(entry) || isOldPlaceUnsure) held.add(id);
	}
	for (const row of base.values()) {
		if (!row.skipped) continue;
		held.add(row.id);
		leftAlone.add(row.id);
	}
	for (const row of missing) {
		if (at.has(row.id)) continue;
		const parentId = (row.localPlace ?? row).parentId;
		// The user can rename a file to a skipped name. In two-way that must not count as a delete.
		const isSkipped = twoWay && row.fileId != null && input.skippedFileIds?.has(row.fileId);
		if (isSkipped && !row.skipped) notes.push({ why: "skipped", id: row.id });
		if (isSkipped || leftAlone.has(parentId)) leftAlone.add(row.id);
		if (isSkipped || held.has(parentId) || (expected.has(row.id) && is_unsure(expected.get(row.id)))) held.add(row.id);
	}

	function is_changed(id, { hash } = at.get(id)) {
		const row = base.get(id);
		return hash !== row.localHash && hash !== row.writing?.hash;
	}

	// Folders with an unsure path somewhere below, for example a link. The scan does not list that path.
	const unsureInside = new Set();
	for (const path of unsure) {
		for (let folder = parent_of(path); folder !== ""; folder = parent_of(folder)) unsureInside.add(folder);
	}

	function entry_held(entry) {
		return entry.busy || is_unsure(entry.path);
	}

	// Folders that exist only here, with a known or a busy item somewhere inside.
	const notAlone = new Set();
	for (const entry of local) {
		if (!owner.has(entry.path) && !entry_held(entry)) continue;
		for (let path = parent_of(entry.path); path !== "" && !owner.has(path); path = parent_of(path)) notAlone.add(path);
	}

	// The id of the cloud folder that holds this path. Null for the synced folder, undefined for a folder that
	// exists only here.
	function folder_id(path) {
		const folder = parent_of(path);
		return folder === "" ? null : owner.get(folder);
	}

	// The cloud item that owns this path.
	function cloud_id_at(path) {
		return named.get(folder_id(path))?.get(fold(name_of(path)));
	}

	// Where each item stands in the cloud.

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
		const there = folder_id(entry.path) === item.parentId && fold(name_of(entry.path)) === fold(item.name);
		return there ? 0 : 1;
	}

	// "ready", "pending", "trash", "away" or "unclear". "away" is the careful answer: the caller may have lost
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
		// The server marks the items inside a deleted folder a little later than the folder.
		else if ((item.state === "trash" || parent === "trash") && item.restricted) result = "away";
		else if (item.state === "trash" || parent === "trash") {
			// Sync can make it again at its place here. The owner can have moved it into a restricted folder before the
			// delete, and here more people could read it.
			const opens = twoWay && at.has(id) && would_open(id, at.get(id).path);
			result = opens ? "away" : "trash";
		} else result = item.state;
		standings.set(id, result);
		return result;
	}

	// Files with the id of a lost file at another place: the user renamed that file and wrote a new one with its name, or
	// put it over another file. Or it is a conflict copy, and the access was lost before the new version was here. These
	// bytes must go too. Only the row of the lost file can tell, so the row stays until its copy is gone.
	//
	// The same for a file that went into a restricted folder. Its bytes would be sent as a new file or as the next version
	// of an open file, and more people could read them.
	const copyById = new Map();
	for (const entry of local) {
		if (entry.kind !== "file" || entry.fileId == null) continue;
		// Two hard links have one id. Each one belongs to its own row.
		if (base.get(owner.get(entry.path))?.fileId !== entry.fileId) copyById.set(entry.fileId, entry);
	}
	const lostCopies = new Map();
	const lostPaths = new Set();
	for (const [id, row] of base) {
		if (row.kind !== "file" || (standing(id) !== "away" && !twoWay)) continue;
		if (leftAlone.has(id) && gone_as(id, true) !== "away") continue;
		const copy = copyById.get(row.fileId) ?? copyById.get(row.writing?.fileId);
		if (!copy || copy === at.get(id) || lostPaths.has(copy.path)) continue;
		if (standing(id) !== "away" && !would_open(id, copy.path)) continue;
		lostCopies.set(id, copy);
		lostPaths.add(copy.path);
		// A new folder around it must not go to the safety folder with this copy inside.
		for (let path = parent_of(copy.path); path !== "" && !owner.has(path); path = parent_of(path)) notAlone.add(path);
	}

	// The user can put a file over another known file. Then two rows have its file id. Clear the id of the old
	// row while the path still tells which one is right. Two hard links have one id, so both rows are right.
	const idOfFile = new Map();
	for (const [id, entry] of at) if (entry.fileId != null) idOfFile.set(entry.fileId, id);
	for (const row of base.values()) {
		const id = row.fileId == null ? undefined : idOfFile.get(row.fileId);
		const isOld = id !== undefined && id !== row.id && at.get(row.id)?.fileId !== row.fileId;
		if (isOld && row.here && !lostCopies.has(row.id))
			rowActions.push({ do: "settle", id: row.id, patch: { fileId: null } });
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

	// The owner moved the item into a restricted folder. True when a new file at this path would be outside of it, where
	// more people can read it.
	function would_open(id, path) {
		const above = new Set();
		let area = id;
		while (area != null && !above.has(area) && !cloud.get(area)?.restricted) {
			above.add(area);
			area = cloud.get(area)?.parentId;
		}
		if (!cloud.get(area)?.restricted) return false;
		const { parentId } = place_here({ path });
		return !is_inside_cloud(parentId, area);
	}

	// Places.

	// What to do with the place of an item that is on the disk and visible in the cloud:
	// "stay", "settle" (only the row is old), "rename" (use the cloud's place), "move" (send this place),
	// "keep-name" (the cloud refuses this name), or "wait".
	const placeWishes = new Map();
	function place_wish(id) {
		const known = placeWishes.get(id);
		if (known) return known;
		// Many items can wait for each other's names, for example 5,000 photos that all got the next number. Decide
		// from the end of such a chain: from this side the calls would go too deep.
		const chain = [];
		for (let next = id; next !== undefined && !placeWishes.has(next); next = name_holder(next)) {
			// Items that wait in a circle cannot all move in the cloud. Put them back.
			placeWishes.set(next, { go: "rename" });
			chain.push(next);
		}
		for (const each of chain.reverse()) placeWishes.set(each, decide_place(each));
		return placeWishes.get(id);
	}

	// The other item that has the wanted name in the cloud, when its own wish decides if the name becomes free.
	function name_holder(id) {
		const other = cloud_id_at(at.get(id).path);
		if (other === undefined || other === id || !at.has(other) || held.has(other)) return undefined;
		return standing(other) === "ready" ? other : undefined;
	}

	function decide_place(id) {
		const row = base.get(id);
		const item = cloud.get(id);
		const path = at.get(id).path;
		const parentId = folder_id(path);
		const name = name_of(path);
		if (parentId === item.parentId && name === item.name) {
			return { go: same_place(row, item) && !row.localPlace ? "stay" : "settle" };
		}

		// Sync moved it, or it stopped before a move was saved. This is no rename by the user.
		const isOurMove = row.leaving && fold(expected.get(id) ?? "") !== fold(path);
		const { parked, aside } = row.localPlace ?? {};
		if (!same_place(row, item) || parked || aside || isOurMove) return { go: "rename" };
		if (parentId === item.parentId && fold(name) === fold(item.name)) return { go: "stay" };
		if (!sends_place(item)) return { go: "rename" };

		// Remember a place that the cloud refuses, so that the item is found here also after a program replaced the file.
		const keep = (place, note) =>
			row.localPlace && same_place(row.localPlace, place) ? { go: "stay", note } : { go: "keep-name", place };

		// The user moved it into a folder that exists only here. That folder must be sent first.
		if (parentId === undefined) {
			if (can_reach_cloud(parent_of(path))) return { go: "wait" };
			const here = place_here(at.get(id));
			// Somebody can have moved the folder around it into this one. Then it cannot stay in there.
			const canStay = is_in_refused_folder(path) && !is_inside_cloud(here.parentId, id);
			return canStay ? keep(here, "only-here") : { go: "rename" };
		}
		if (standing(parentId) !== "ready") return { go: "rename" };
		if (is_inside_cloud(parentId, id)) return { go: moves_out(parentId, id) ? "wait" : "rename" };

		const other = cloud_id_at(path);
		const taken = other !== undefined && other !== id;
		if (taken && !gives_name(other)) return { go: "rename" };
		const action = { do: "move", id, path, parentId, name, fileId: at.get(id).fileId };
		const note = at.get(id).badName ?? (refused.has(action_key(action)) ? "refused" : undefined);
		if (note) return keep({ parentId, name }, note);
		return taken ? { go: "wait" } : { go: "move", action };
	}

	// The user turned two folders inside out. True when the inner one, or a folder around it, leaves first.
	function moves_out(innerId, id) {
		for (let current = innerId; current !== id; current = cloud.get(current).parentId) {
			if (at.has(current) && ["move", "wait"].includes(place_wish(current).go)) return true;
		}
		return false;
	}

	// True when the name of this item can still become free: our own cloud actions free it, or its place on the disk
	// is not sure yet.
	function gives_name(id) {
		if (held.has(id)) return !leftAlone.has(id);
		if (standing(id) !== "ready") return false;
		const wish = at.has(id) ? place_wish(id).go : missing_wish(id);
		return wish === "move" || wish === "trash" || wish === "wait";
	}

	// The missing file is no delete by the user: sync was about to take away this item or a folder above it, or
	// somebody moved that folder in the cloud. An item comes back together with its folder.
	function comes_back(row) {
		const above = new Set();
		for (let current = row; current && !above.has(current);) {
			const item = cloud.get(current.id);
			if (current.leaving || (item && !same_place(current, item))) return true;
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
		if (!row?.here || comes_back(row) || cutOff.has(id)) return "again";
		if (!sends_place(item) || item.version !== row.version) return "again";
		// After "delete, then Undo" the folder would come back as an open one. Delete it in the app.
		if (item.restricted) return "again";
		if (refused.has(action_key({ do: "trash", id }))) return "refused";
		if (item.kind === "file") return "trash";

		// Delete a folder only when everything inside is known, unchanged and deleted here too.
		let wish = "trash";
		for (const child of inside.get(id) ?? []) {
			let next = "again";
			// A skipped item stays in the cloud, so its folder stays too.
			if (base.get(child.id)?.skipped) next = "again";
			else if (held.has(child.id)) next = "wait";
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

	// Can something inside this local folder reach the cloud, now or after other actions?
	const reachable = new Map();
	function can_reach_cloud(folder) {
		if (folder === "") return true;
		const known = reachable.get(folder);
		if (known !== undefined) return known;
		const id = owner.get(folder);
		let can;
		if (id === undefined) {
			const other = cloud_id_at(folder);
			// The user can put a folder into a new folder that has its old name. The cloud cannot do that move.
			const isTaken = other !== undefined && (at.has(other) ? !gives_name(other) : standing(other) !== "ready");
			const goes = twoWay && can_send(entry_at(folder)) && !isTaken;
			can = goes && can_reach_cloud(parent_of(folder));
		} else if (held.has(id)) {
			can = true;
		} else if (standing(id) === "trash") {
			can = ["send", "wait"].includes(gone_folder_wish(id));
		} else {
			can = standing(id) === "ready";
		}
		reachable.set(folder, can);
		return can;
	}

	// True below a folder that exists only here because the cloud refuses it, for example "New folder" on Windows.
	function is_in_refused_folder(path) {
		let isRefused = false;
		let folder = parent_of(path);
		for (; folder !== "" && !owner.has(folder); folder = parent_of(folder)) {
			if (!can_send(entry_at(folder))) isRefused = true;
		}
		return isRefused && (folder === "" || standing(owner.get(folder)) === "ready");
	}

	// What to do with a folder that is on the disk and gone in the cloud: "remove" (it is empty), "send"
	// (it holds new files, so make it again), "kept" (something must stay here), or "wait".
	function gone_folder_wish(id) {
		const entry = at.get(id);
		let send = false;
		let kept = entry.skippedInside || unsureInside.has(fold(entry.path));
		for (const child of folders.get(fold(entry.path))?.values() ?? []) {
			const childId = owner.get(child.path);
			if (childId === undefined) {
				if (standing(id) === "away" || entry_held(child) || lostPaths.has(child.path)) return "wait";
				if (twoWay && can_send(child)) send = true;
				else kept = true;
				continue;
			}
			// The user skips its name in the cloud. It stays, like a file with a skipped name here.
			if (base.get(childId).skipped) {
				kept = true;
				continue;
			}
			if (held.has(childId)) return "wait";
			// The caller can lose a folder inside, and it can have something that must stay here.
			const canStay = child.kind === "folder" ? ["trash", "away"] : ["trash"];
			if (!canStay.includes(standing(childId))) return "wait";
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

	// Paths.

	function folder_path(id) {
		return id === null ? "" : at.get(id)?.path;
	}

	function folder_file_id(path) {
		return entry_at(parent_of(path))?.fileId ?? null;
	}

	// Items that sync expects at a path where they are not any more. While such a row is there, a new item
	// at this path would be taken for the old one.
	const expecting = new Map();
	for (const [id, path] of expected) {
		if (at.has(id) && fold(at.get(id).path) === fold(path)) continue;
		if (!expecting.has(fold(path))) expecting.set(fold(path), []);
		expecting.get(fold(path)).push(id);
	}

	// True for an item that is gone in the cloud and stays here: an edited file, or a folder that holds something
	// that must stay.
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

	// Correct the rows that still expect this path. True when there is none.
	function nobody_expects(path, id) {
		let nobody = true;
		for (const other of expecting.get(fold(path)) ?? []) {
			if (other === id) continue;
			nobody = false;
			if (held.has(other)) continue;
			const entry = at.get(other);
			let patch;
			// When sync moved it and stopped, the name is not a wish of the user.
			if (entry) patch = { localPlace: { ...place_here(entry), aside: base.get(other).leaving } };
			else if (cloud.has(other) && missing_wish(other) === "again") patch = { here: false, localPlace: null };
			if (!patch) continue;
			rowActions.push({ do: "settle", id: other, patch });
		}
		return nobody;
	}

	// Paths that this plan sets aside.
	const asidePaths = new Set();

	// Look at a path that an item wants: `free`, taken by `entry` (`other` is its item), `waitsFor` the item that
	// is there, `skipped` when that one is left alone, or empty: not now.
	function claim(path, id) {
		if (is_unsure(path)) return {};
		const entry = entry_at(path);
		if (!entry) {
			if (nobody_expects(path, id)) return { free: true };
			return { skipped: expecting.get(fold(path)).some((other) => leftAlone.has(other)) };
		}
		if (asidePaths.has(entry.path) || lostPaths.has(entry.path)) return {};
		const other = owner.get(entry.path);
		if (other === id) return { free: true };
		if (other === undefined) return entry_held(entry) ? {} : { entry };
		if (held.has(other)) return { skipped: leftAlone.has(other) };
		// An item that only stays because of a local edit gives its name away.
		return is_kept(other) ? { entry, other } : { waitsFor: other };
	}

	// What the caller must find on the disk before it moves something or takes it away.
	function must_find(entry) {
		return { kind: entry.kind, expect: entry.hash, fileId: entry.fileId };
	}

	// The id of the new cloud file that takes the place of this one, which is gone in the cloud. Undefined when there is
	// none that this disk can have.
	function new_file_for(id) {
		const { path } = at.get(id);
		const next = cloud_id_at(path);
		// The user can move a file over another one in the app. Its bytes are here already, so it only gets a new name.
		if (next === undefined || at.has(next) || held.has(next)) return undefined;
		const { kind, name } = cloud.get(next);
		const isFile = kind === "file" && name === name_of(path);
		return isFile && ["ready", "pending"].includes(standing(next)) ? next : undefined;
	}

	const newNames = new Set();
	function set_aside(entry, id, forget) {
		// An edited file in the Trash can leave a parked name and also be in the way of another item.
		if (asidePaths.has(entry.path)) return;
		asidePaths.add(entry.path);
		const folder = parent_of(entry.path);
		const row = base.get(id);
		const oldName = row?.localPlace?.parked ? row.name : name_of(entry.path);
		for (let attempt = 0; ; attempt++) {
			const name = conflict_name(oldName, entry.kind, attempt);
			const to = join_path(folder, name);
			if (folders.get(fold(folder)).has(fold(name)) || newNames.has(fold(to))) continue;
			if (cloud_id_at(to) !== undefined) continue;
			newNames.add(fold(to));
			const action = { do: "set-aside", id, from: entry.path, to, ...must_find(entry), forget };
			// Without its row, a folder that must stay here would be sent as a new folder. When the caller lost access
			// to it, the files inside with a skipped name would follow later, into a folder that is open for others.
			const isKept = entry.kind === "folder" && id !== undefined && gone_folder_wish(id) === "kept";
			if (isKept) action.localPlace = { ...place_here({ path: to }), aside: true };
			diskActions.push(action);
			return;
		}
	}

	// The item at a wanted path, and the item that wants it.
	const wantedBy = new Map();
	// Items that want a path or a folder that is on hold.
	const stuck = new Set();
	// Items that want to go into a folder that is not here.
	const homeless = new Set();
	// New files that wait for an answer about the old file at their path, or that take its place.
	const replacing = new Set();

	// Items that sync knows.

	for (const [id, row] of base) {
		const copy = lostCopies.get(id);
		if (held.has(id) && !(copy && leftAlone.has(id))) continue;
		const state = standing(id);
		if (state === "unclear") continue;
		const entry = at.get(id);

		if (copy) {
			const other = owner.get(copy.path);
			if (entry_held(copy) || held.has(other)) continue;
			// The file of another item is under this copy. Forget that it was here, and it comes back.
			if (other !== undefined) rowActions.push({ do: "settle", id: other, patch: notHere });
			else {
				const what = is_changed(id, copy) ? "to-safety" : "remove";
				diskActions.push({ do: what, path: copy.path, ...must_find(copy) });
			}
			continue;
		}
		if (entry && lostPaths.has(entry.path)) continue;

		const isGone = state === "trash" || state === "away";
		// Sync stopped right after it put a new file over this one, and now there is a third one, or this one is back. The
		// caller may have lost access to the new file, so its bytes must go.
		const isOther = entry && row.writing?.id && entry.hash === row.writing.hash && entry.hash !== row.localHash;
		if (isOther && !(isGone && new_file_for(id) === row.writing.id)) {
			diskActions.push({ do: "remove", id, path: entry.path, ...must_find(entry) });
			continue;
		}

		if (isGone) {
			if (!entry) {
				rowActions.push({ do: "forget", id });
			} else if (entry.kind === "folder") {
				const wish = gone_folder_wish(id);
				if (wish === "remove") diskActions.push({ do: "remove-folder", id, path: entry.path, ...must_find(entry) });
				// Never leave or send a name that only parking made.
				else if (wish !== "wait" && row.localPlace?.parked) set_aside(entry, id, true);
				else if (wish === "send") rowActions.push({ do: "forget", id });
				else if (wish === "kept") notes.push({ why: "folder-kept", id, path: entry.path });
				// A file that the user had before the first sync can be the only one, so it is no copy.
			} else if (!is_changed(id) && !(input.rootLost && row.own)) {
				// "Replace" in the app puts the old file in the Trash and uploads a new one to its path. Keep the old file until
				// the new one is loaded. Only the word "Trash" allows this: without it the caller may have lost access.
				const next = new_file_for(id);
				const isTrash = state === "trash" || inTrash.get(id);
				const { path } = entry;
				if (next === undefined || isTrash === false) {
					diskActions.push({ do: "remove", id, path, ...must_find(entry) });
					continue;
				}
				replacing.add(next);
				const { version } = cloud.get(next);
				const { hash: expect, fileId } = entry;
				const folderFileId = folder_file_id(path);
				const write = { do: "write", id: next, path, version, expect, fileId, folderFileId, instead: id };
				if (isTrash === undefined) diskActions.push({ do: "check-trash", id, path });
				else if (standing(next) === "pending") notes.push({ why: "pending", id: next, path });
				else if (is_left(write)) notes.push({ why: "not-downloaded", id: next, path });
				else diskActions.push(write);
			} else if (state === "away") {
				diskActions.push({ do: "to-safety", id, path: entry.path, ...must_find(entry) });
			} else if (row.localPlace?.parked) {
				set_aside(entry, id, true);
			} else if (twoWay) {
				// An edit wins over a delete. Without its row the file is new, and new files are sent.
				rowActions.push({ do: "forget", id });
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
			rowActions.push({ do: "settle", id, patch });
			continue;
		}

		const wish = place_wish(id);
		if (wish.note) notes.push({ why: wish.note, id, path });
		if (wish.go === "settle") {
			const { parentId, name } = item;
			rowActions.push({ do: "settle", id, patch: { parentId, name, localPlace: null, leaving: false } });
			continue;
		}
		if (wish.go === "keep-name") {
			rowActions.push({ do: "settle", id, patch: { localPlace: wish.place, leaving: false } });
			continue;
		}
		if (wish.go === "move") {
			cloudActions.push(wish.action);
			continue;
		}
		if (wish.go === "rename") {
			const folder = folder_path(item.parentId);
			// A folder cannot go into itself. The folder that it wants to enter moves out first.
			const possible = folder !== undefined && !folder.startsWith(path + "/");
			const to = possible ? join_path(folder, item.name) : undefined;
			const spot = possible ? claim(to, id) : {};
			if (spot.free) {
				diskActions.push({ do: "rename", id, from: path, to, ...must_find(entry), folderFileId: folder_file_id(to) });
				continue;
			}
			if (spot.entry) {
				set_aside(spot.entry, spot.other, true);
				continue;
			}
			if (spot.waitsFor !== undefined) wantedBy.set(spot.waitsFor, id);
			else if (possible) stuck.add(id);
			else homeless.add(id);
			if (row.localPlace?.parked || spot.skipped) notes.push({ why: "name-taken", id, path });
		}

		if (entry.kind === "file" && item.state === "ready") {
			const changedThere = item.version !== row.version;
			const changedHere = entry.hash !== row.localHash;
			// With `sending`, the new cloud version can be our own save. The user can have taken that edit back.
			if (changedThere && !changedHere && row.sending == null) {
				const { hash: expect, fileId } = entry;
				const folderFileId = folder_file_id(path);
				diskActions.push({ do: "write", id, path, version: item.version, expect, fileId, folderFileId });
				continue;
			}
			if (changedThere) {
				const bytes = fetched.get(id);
				if (bytes?.version !== item.version) {
					diskActions.push({ do: "fetch", id, path, version: item.version });
				} else if (row.sending != null && row.sending === bytes.hash) {
					// Sync stopped after its own save. The cloud has our earlier bytes, so this is no conflict.
					const patch = { version: item.version, cloudHash: bytes.hash, localHash: bytes.hash, sending: null };
					rowActions.push({ do: "settle", id, patch });
				} else if (same_bytes(entry, bytes.hash)) {
					const { hash: localHash, fileId } = entry;
					const patch = { version: item.version, cloudHash: bytes.hash, localHash, fileId, own: true };
					rowActions.push({ do: "settle", id, patch });
				} else if (changedHere) {
					set_aside(entry, id, false);
				} else {
					rowActions.push({ do: "settle", id, patch: { sending: null } });
				}
				continue;
			}
			if (changedHere) {
				if (same_bytes(entry, row.cloudHash)) {
					rowActions.push({ do: "settle", id, patch: { localHash: entry.hash, fileId: entry.fileId } });
					continue;
				}
				const action = {
					do: "save",
					id,
					path,
					hash: entry.hash,
					fileId: entry.fileId,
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

		// The cloud still has the old version, so a save that was cut off did not arrive.
		const isUnsent = row.sending != null && item.state === "ready";
		// Sync stopped after it moved the item, and the cloud has another place for it now. Or the user renamed a file with
		// a free name. Keep in the row where it is, and that this place is no wish of the user.
		const isElsewhere = (row.leaving || row.localPlace?.parked) && expected.get(id) !== path;
		if (row.leaving || isElsewhere || isUnsent || (entry.fileId ?? null) !== (row.fileId ?? null)) {
			const localPlace = isElsewhere ? { ...place_here(entry), aside: true } : row.localPlace;
			const sending = isUnsent ? null : row.sending;
			rowActions.push({ do: "settle", id, patch: { fileId: entry.fileId, leaving: false, localPlace, sending } });
		}
	}

	// Cloud items that are not on the disk.

	const trashes = [];
	let trashedFiles = 0;
	for (const [id, item] of cloud) {
		const old = base.get(id);
		if (old?.skipped) {
			// It is another one in the cloud now, or the user gave it a name here that is not skipped.
			const here = at.get(id)?.path;
			if (!item.hidden && !(same_place(old, item) && old.version === item.version)) notes.push({ why: "skipped", id });
			else if (here !== undefined && here !== expected.get(id)) notes.push({ why: "skipped", id, path: here });
		}
		if (at.has(id) || held.has(id) || replacing.has(id)) continue;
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
				const path = expected.get(id);
				const there = (path !== undefined && entry_at(path)?.fileId) || null;
				trashes.push({ do: "trash", id, kind: item.kind, version: item.version, path, there });
			}
			continue;
		}

		// Save this before the folder is here again. Then its files would look deleted by the user.
		const row = base.get(id);
		if (row?.here && (comes_back(row) || cutOff.has(id))) {
			rowActions.push({ do: "settle", id, patch: notHere });
			continue;
		}

		const folder = folder_path(item.parentId);
		if (folder === undefined) continue;
		const path = join_path(folder, item.name);
		const spot = claim(path, id);
		if (spot.free) {
			const folderFileId = folder_file_id(path);
			if (item.kind === "folder") diskActions.push({ do: "make-folder", id, path, folderFileId });
			else diskActions.push({ do: "write", id, path, version: item.version, expect: null, folderFileId });
		} else if (spot.entry && spot.entry.kind === item.kind) {
			const join = { do: "join", id, path: spot.entry.path, kind: item.kind, instead: spot.other };
			const bytes = fetched.get(id);
			if (item.kind === "folder") {
				rowActions.push({ ...join, fileId: spot.entry.fileId });
			} else if (bytes?.version !== item.version) {
				diskActions.push({ do: "fetch", id, path, version: item.version });
			} else if (same_bytes(spot.entry, bytes.hash)) {
				const { hash, fileId } = spot.entry;
				rowActions.push({ ...join, version: item.version, cloudHash: bytes.hash, localHash: hash, fileId });
			} else {
				set_aside(spot.entry, spot.other, true);
			}
		} else if (spot.entry) {
			set_aside(spot.entry, spot.other, true);
		} else if (spot.waitsFor !== undefined) {
			wantedBy.set(spot.waitsFor, id);
		} else {
			if (spot.skipped) notes.push({ why: "name-taken", id, path });
			stuck.add(id);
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

	// Entries that exist only here.

	for (const entry of local) {
		if (owner.has(entry.path) || entry_held(entry) || lostPaths.has(entry.path)) continue;
		const { path } = entry;
		const parentId = folder_id(path);
		if (parentId === undefined) {
			if (!can_reach_cloud(parent_of(path))) notes.push({ why: "only-here", path });
			continue;
		}
		if (held.has(parentId)) continue;
		const state = standing(parentId);
		if (state === "away") {
			// The owner may have moved or locked this folder. Making it again would open it for others.
			if (!notAlone.has(path)) {
				diskActions.push({ do: "to-safety", path, ...must_find(entry) });
			}
			continue;
		}
		const other = cloud_id_at(path);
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

	// Take out the actions that already failed in this round, before the rest is put in order. A folder that cannot get
	// its new name keeps its old path, so the paths below it are right. And files that change their names with each
	// other must not wait for a file that has nothing to do with them.
	let going = diskActions.filter((action) => !is_left(action));
	// Ask before anything else: a file whose access is lost must not wait for the downloads.
	const hasQuestion = going.some((action) => action.do === "check-trash");
	if (hasQuestion) going = going.filter((action) => leaves(action) || action.do === "check-trash");

	// A rename frees its old path for the next file. Plan the whole chain now, so that 500 photos with new numbers
	// do not need 500 plans. The list grows while this loop runs. When a folder moves, `without_old_paths` can leave
	// out one rename of a chain, and the next one would find its path taken. The next plan has the chain then.
	const chained = going.some(moves_folder) ? [] : going;
	for (const action of chained) {
		if (action.do !== "rename" || action.kind !== "file") continue;
		const id = wantedBy.get(action.id);
		const entry = at.get(id);
		if (entry?.kind !== "file") continue;
		const item = cloud.get(id);
		// A file with new bytes has another action in this plan.
		if (entry.hash !== base.get(id).localHash || item.version !== base.get(id).version) continue;
		const to = join_path(parent_of(action.from), item.name);
		const next = { do: "rename", id, from: entry.path, to, ...must_find(entry), folderFileId: folder_file_id(to) };
		// This one keeps its path, so the chain ends here.
		if (!is_left(next)) going.push(next);
	}

	const has_failed = (id) => is_left({ do: "park", id });

	// True when the item waits for something on hold: at its wanted path, or for a folder that it goes into and that is
	// not here yet. When it is parked then, it keeps the parked name.
	const waitsFor = new Map([...wantedBy].map(([there, wants]) => [wants, there]));
	function is_stuck(id) {
		const seen = new Set();
		for (let each = id; each != null && !seen.has(each);) {
			if (held.has(each) || stuck.has(each) || has_failed(each)) return true;
			seen.add(each);
			const parentId = cloud.get(each)?.parentId;
			each = waitsFor.get(each) ?? (at.has(parentId) ? null : parentId);
		}
		return false;
	}

	// Name each item that waits for a stuck one. Otherwise nobody could see why it does not change. The caller names the
	// ones that failed.
	const noted = new Set(notes.map((note) => note.id));
	for (const id of new Set([...wantedBy.values(), ...stuck, ...homeless])) {
		if (!noted.has(id) && !has_failed(id) && is_stuck(id)) notes.push({ why: "waiting", id, path: at.get(id)?.path });
	}

	// Sync can stop after it saved the parked name and before it gave it. Or the user moved the parked item.
	function is_parked(id) {
		return Boolean(base.get(id).localPlace?.parked) && expected.get(id) === at.get(id).path;
	}

	// Items that want each other's paths in a circle: give one of them a free name for a moment. Do it
	// only when nothing else can run, because any other action can open the circle.
	if (rowActions.length + going.length + cloudActions.length === 0) {
		const parked = new Set();
		for (const [there, wants] of wantedBy) {
			// An item can want the path of the folder that it is in. Then this item goes out first.
			const isInside = at.get(wants)?.path.startsWith(at.get(there).path + "/");
			const id = isInside ? wants : there;
			const entry = at.get(id);
			if (parked.has(id) || held.has(id) || is_parked(id)) continue;
			// A folder that is gone in the cloud can hold an item that wants to go into the folder with its name.
			const isGone = ["trash", "away"].includes(standing(id));
			// Park only an item that goes to another place itself. An "unclear" item waits for the next answer.
			if (!isGone && (!["ready", "pending"].includes(standing(id)) || place_wish(id).go !== "rename")) continue;
			if (!isGone && is_stuck(id)) continue;
			const action = { do: "park", id, from: entry.path, to: park_name(id), ...must_find(entry) };
			if (is_left(action)) continue;
			parked.add(id);
			going.push(action);
		}
	}

	// Do not change a row that this plan deletes.
	const forgotten = new Set(rowActions.filter((action) => action.do === "forget").map((action) => action.id));
	const kept = rowActions.filter((action) => action.do !== "settle" || !forgotten.has(action.id));
	return { actions: [...kept, ...without_old_paths(going, cloudActions)], notes, asks };
}

function leaves(action) {
	return ["remove", "remove-folder", "to-safety"].includes(action.do);
}

function moves_folder(action) {
	return action.kind === "folder" && ["rename", "park", "set-aside", "to-safety"].includes(action.do);
}

/**
 * A folder that moves changes the paths below it. Leave out the later actions that would use an old path.
 * The next plan has them with the new path.
 */
function without_old_paths(diskActions, cloudActions) {
	// Files that must leave go before downloads, so that a full disk or a slow download cannot keep them here.
	diskActions = [...diskActions.filter(leaves), ...diskActions.filter((action) => !leaves(action))];
	const stays = (action) => !moves_folder(action);
	const ordered = [...diskActions.filter(moves_folder), ...diskActions.filter(stays), ...cloudActions];
	const moved = new Set();
	if (!ordered.some(moves_folder)) return ordered;

	return ordered.filter((action) => {
		// A file that must leave can be below this folder, and it must not wait for the downloads. When the folder is stuck,
		// the next plan leaves it alone and has the downloads.
		if (action.do === "write" || action.do === "fetch") return false;
		const paths = [action.path, action.from, action.to].filter((path) => path !== undefined);
		for (const path of paths) {
			for (let current = path; current !== ""; current = parent_of(current)) {
				if (moved.has(current)) return false;
			}
		}
		if (moves_folder(action)) for (const path of paths) moved.add(path);
		return true;
	});
}

const notHere = { here: false, leaving: false, localPlace: null, writing: null };
const placed = { here: true, leaving: false, localPlace: null, writing: null, sending: null, skipped: false };

/**
 * The changes to save before an action runs. Each change is `{ in: "base" | "cloud", id, row }`, and
 * `row: null` deletes it.
 *
 * If sync stops after it took a file away, the missing file must not look like a delete by the user. If it
 * stops after it wrote a file, that file must not look like a new one.
 *
 * When it is sure that the action did nothing (the server refused it, or the disk had changed), save the old rows
 * again. Otherwise a refused delete looks like our own work, and the file comes back.
 *
 * Call it for a `write` after the download and before the file goes to its path. `bytes` is then
 * { version, hash, fileId } of the downloaded file.
 */
export function before_action(action, base, cloud, bytes) {
	if (action.do === "write" && action.instead !== undefined) {
		// Keep the row of the old file until the new one is there. After a stop, the next plan must know both.
		const old = base.get(action.instead);
		// Save what is on the disk now. After an earlier stop, the row does not know these bytes.
		const here = { localHash: action.expect, fileId: action.fileId ?? old.fileId };
		return [{ in: "base", id: old.id, row: { ...old, ...here, leaving: true, writing: { ...bytes, id: action.id } } }];
	}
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
		case "remove-folder":
			return [forget(id)];
		case "remove":
		case "to-safety":
			return row ? [forget(id)] : [];
		case "settle":
			return [base_row({ ...row, ...action.patch })];
		case "join": {
			const { version = null, cloudHash = null, localHash = null, fileId } = action;
			const { kind, parentId, name } = item;
			const bytes = { version, cloudHash, localHash, fileId, own: true };
			const joined = base_row({ id, kind, parentId, name, ...bytes, ...placed });
			if (action.instead === undefined) return [joined];
			// What was in the old folder is in this one now. Without this, an edit in there would look like a new file.
			const changes = [forget(action.instead), joined];
			for (const each of base.values()) {
				const { parentId, name, parked = false } = each.localPlace ?? each;
				if (!each.here || parentId !== action.instead) continue;
				changes.push(base_row({ ...each, localPlace: { parentId: id, name, parked, aside: true } }));
			}
			return changes;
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
			const isNew = action.expect === null || action.instead !== undefined;
			const written = isNew
				? { id, kind, parentId, name, ...bytes, ...placed }
				: { ...row, ...bytes, leaving: false, writing: null, sending: null, own: false };
			const old = action.instead === undefined ? [] : [forget(action.instead)];
			return [...old, base_row(written), cloud_row({ ...item, version: done.version })];
		}
		case "fetch":
			// The caller keeps the hash in `fetched`. Newer bytes than the plan asked for are the new cloud version.
			return [cloud_row({ ...item, version: done.version })];
		case "rename":
			return [base_row({ ...row, parentId: item.parentId, name: item.name, ...placed, sending: row.sending })];
		case "park":
			return [];
		case "set-aside":
			if (!row) return [];
			if (action.localPlace) return [base_row({ ...row, leaving: false, localPlace: action.localPlace })];
			return action.forget ? [forget(id)] : [base_row({ ...row, here: false, leaving: false, localPlace: null })];
		case "save": {
			// A program can have replaced the file, and the user can rename it before the next plan.
			const bytes = { version: done.version, cloudHash: done.hash, localHash: action.hash, fileId: action.fileId };
			return [base_row({ ...row, ...bytes, sending: null }), cloud_row({ ...item, version: done.version })];
		}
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
			const moved = base_row({ ...row, parentId, name, ...placed, sending: row.sending });
			return [moved, cloud_row({ ...item, parentId, name })];
		}
		case "trash":
			// The items inside follow with the next plan: their folder is in the Trash now.
			return [forget(id), cloud_row({ ...item, state: "trash" })];
		default:
			throw new Error(`Unknown action ${action.do}`);
	}
}
