// The cloud side of a two-way sync: send some local changes, and say for each one what became of it.
//
// Three rules hold for every call that changes something:
// - It asks the server to refuse the change when another person can open the workspace (`unsharedOnly`). The server
//   decides this at the moment of the change. An answer from before is not enough: somebody can share a folder just now.
// - Look at the file here and at the item in the cloud right before it, and send only what the plan saw.
// - When its answer is lost, never send it again. Nobody knows if it ran. The caller reads the cloud and plans again.
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { failure, MAX_ATTEMPTS, storage_url } from "./download.mjs";
import { changed, file_id_at, is_text_name, open_to_send } from "./sync-files.mjs";
import { before_action } from "./sync-plan.mjs";

const SENDS = ["save", "send-new", "send-folder", "move", "trash"];

// The server takes at most 20 files or new folders in one call, and 100 paths in a look, a move or a delete.
const GROUP_SIZE = 20;
const PATHS_SIZE = 100;
// The server takes at most 8,000,000 bytes in one `files/write-many`. Send less, so that a slow line can do it in time.
const TEXTS_BYTES = 2_000_000;
const UPLOADS = 4;
// An upload that stands still must not hold the round for ever. This is enough for a line with 20 KB in a second.
const UPLOAD_MS = 60_000;
const UPLOAD_BYTES_PER_MS = 20;
// The server takes the bytes of an upload for 15 minutes, and looks at them a moment later. After this time it never will.
const UPLOAD_OVER_MS = 60 * 60_000;
// How long to wait for the end of a job, or until an upload is ready.
const RESULT_MS = 60_000;
const RUNNING = ["queued", "running", "stopping", "awaiting_input"];

export function is_send(action) {
	return SENDS.includes(action.do);
}

/**
 * How an action goes to the server: "text", "upload", or its own name. The server can refuse all uploads and still take
 * text.
 */
export function send_kind(action) {
	if (action.do === "save") return "text";
	if (action.do === "send-new") return is_text_name(action.name) ? "text" : "upload";
	return action.do;
}

/**
 * What a refusal means for one action:
 * - `stop`: no action of this kind can work now.
 * - `busy`: it can work in a moment.
 * - `again`: the cloud is not as the plan saw it. Read it again.
 * - `lost`: nobody knows if the change ran. With a `code`, the server could not do this one now, but it does answer.
 * - `refused`: the same action would be refused again.
 */
function outcome_of({ errorCode: code = "unknown", reason }) {
	switch (code) {
		case "shared":
			return { stop: "all", code, reason };
		case "insufficient_funds":
			return { stop: "text", code };
		case "storage_full":
		case "plan_required":
			return { stop: "upload", code };
		case "not_ready":
		case "move_busy":
		case "path_busy":
		case "transfer_busy":
		case "file_busy":
		case "file_not_latest":
			return { busy: code };
		case "file_exists":
		case "file_changed":
		case "stale_write":
		case "conflict":
		case "not_found":
			return { again: true, code };
		case "storage_failure":
		case "storage_unavailable":
		case "internal_error":
			return { lost: true, code };
		default:
			return { refused: code };
	}
}

/**
 * `send(actions)` sends the first actions of the list that fit in one call. The answer is a map from action to outcome:
 * `{ done }` for `after_action`, `{ error }` for a problem on this disk or with the upload, `{ pending }` for an upload
 * that is not ready yet, or an answer of `outcome_of`. An error with `isInCloud`: an empty file is in the cloud now. The
 * caller did not send an action without an outcome: the server refused the whole call because of another one, or there
 * was no room.
 *
 * It saves the rows of `before_action` itself. For an action that did not run, the old rows are back at the end.
 */
export function open_sender({ origin, state, place, source, rootId, request, post, content_type }) {
	const { base, cloud } = state;

	/**
	 * The path of a cloud item in the workspace. Null is the synced folder.
	 */
	function path_of(id) {
		const names = [];
		for (let item = cloud.get(id); item; item = cloud.get(item.parentId)) names.unshift(item.name);
		return "/" + [source.slice(1), ...names].filter(Boolean).join("/");
	}
	const new_path = ({ parentId, name }) => (path_of(parentId) + "/" + name).replace("//", "/");
	/**
	 * Tell the server which folder a new path must lead to. The top of a workspace has no id.
	 */
	const folder_of = ({ parentId }) =>
		parentId === null && source === "/" ? {} : { expectedParentNodeId: parentId ?? rootId };

	/**
	 * Ask for a change. The answer is null when nobody knows if it ran. "Too many calls" did nothing, so it can wait and
	 * go again.
	 */
	async function change(route, body) {
		for (let attempt = 1; ; attempt++) {
			const result = await post(route, { ...body, unsharedOnly: true }).catch(() => null);
			if (result?.status === 401) throw failure(route, "unauthenticated", "The key does not work any more.", 401);
			if (result?.json?.errorCode !== "rate_limited" || attempt === MAX_ATTEMPTS) {
				return result === null || result.status >= 500 ? null : result;
			}
			await sleep(Math.ceil(result.json.retryAfterMs ?? 2000));
		}
	}

	/**
	 * Give each action its outcome when the server refused the whole call. It names a path when only that one is wrong.
	 */
	function refuse(outcomes, paths, result) {
		const outcome = result === null ? { lost: true } : outcome_of(result.json ?? {});
		const wrong = [...paths].filter(([, path]) => path === result?.json?.path);
		for (const [action] of wrong.length > 0 && !outcome.stop ? wrong : paths) outcomes.set(action, outcome);
		return outcomes;
	}

	/**
	 * Ask what is at these paths now. The answer is a map from path to item. The item is null when nothing is there.
	 */
	async function look(paths) {
		const items = new Map();
		for (let start = 0; start < paths.length; start += PATHS_SIZE) {
			const some = paths.slice(start, start + PATHS_SIZE);
			const answers = (await request("files/stat", { paths: some }))?.items;
			if (answers?.length !== some.length) {
				throw failure("files/stat", "invalid_response", "Incomplete answer about paths.");
			}
			for (const [index, { status, item }] of answers.entries()) {
				// The answer for a path in a locked folder has no item.
				items.set(some[index], status === "missing" ? null : (item ?? {}));
			}
		}
		return items;
	}

	/**
	 * Save that these actions start. Call the answer with the outcomes: it puts the old rows of the others back.
	 */
	function begin(actions) {
		const old = new Map();
		const changes = [];
		for (const action of actions) {
			const rows = before_action(action, base, cloud);
			changes.push(...rows);
			old.set(
				action,
				rows.map((change) => ({ ...change, row: state[change.in].get(change.id) ?? null })),
			);
		}
		state.save(changes);
		return (outcomes) => {
			const over = actions.filter((action) => !outcomes.get(action)?.done && !outcomes.get(action)?.lost);
			state.save(over.flatMap((action) => old.get(action)));
			return outcomes;
		};
	}

	async function open_files(actions, outcomes) {
		const files = new Map();
		for (const action of actions) {
			await open_to_send(place, action).then(
				(file) => files.set(action, file),
				(error) => outcomes.set(action, { error }),
			);
		}
		return files;
	}

	async function send_texts(actions) {
		const outcomes = new Map();
		const files = await open_files(actions, outcomes);
		const is_save = (action) => action.do === "save";
		const now = await look([...files.keys()].filter(is_save).map(({ id }) => path_of(id)));
		const paths = new Map();
		const texts = new Map();
		let bytes = 0;
		for (const [action, file] of files) {
			const path = is_save(action) ? path_of(action.id) : new_path(action);
			// A new file needs no look: the server refuses it when its name is taken, or its folder is another one now.
			const item = now.get(path);
			if (is_save(action) && (item?.nodeId !== action.id || item.contentVersion !== action.version)) {
				outcomes.set(action, { again: true });
				continue;
			}
			// A PDF or an image. The server would make a new file for it, with a new id.
			if (is_save(action) && !item.editableText) {
				outcomes.set(action, { refused: "stored_file" });
				continue;
			}
			let content;
			try {
				// This leaves out a byte order mark, like the server.
				content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
			} catch (error) {
				outcomes.set(action, error instanceof TypeError ? { refused: "not_text" } : { error: changed(action.path) });
				continue;
			}
			const size = Buffer.byteLength(JSON.stringify(content));
			if (paths.size > 0 && bytes + size > TEXTS_BYTES) break;
			bytes += size;
			paths.set(action, path);
			// The server changes the line ends.
			const hash = createHash("sha256").update(content.replace(/\r\n?/gu, "\n")).digest("hex");
			const guard = is_save(action) ? { expectedRevision: item.revision } : { overwrite: "fail", ...folder_of(action) };
			texts.set(action, { hash, body: { path, content, ...guard } });
		}
		if (paths.size === 0) return outcomes;

		const end = begin([...paths.keys()]);
		const bodies = [...texts.values()].map(({ body }) => body);
		const result = await change("files/write-many", { files: bodies, skipIfUnchanged: true });
		if (!result?.ok) return end(refuse(outcomes, paths, result));

		// The server writes some names in upper case, for example `README.md` for a local `readme.md`.
		const by_path = (list) => new Map((list ?? []).map((each) => [String(each?.path).toLowerCase(), each]));
		const written = by_path(result.json?.written);
		const errors = by_path(result.json?.errors);
		const saved = await look([...written.values()].map(({ path }) => path));
		for (const [action, path] of paths) {
			const answer = written.get(path.toLowerCase());
			const error = errors.get(path.toLowerCase());
			const item = saved.get(answer?.path);
			// Another program can save the file right after us. Then nobody knows which version has our bytes.
			if (answer && item?.nodeId === answer.nodeId && item.revision === answer.revision) {
				const { hash } = texts.get(action);
				outcomes.set(action, { done: { id: item.nodeId, version: item.contentVersion, hash } });
			} else {
				outcomes.set(action, error ? outcome_of(error) : { lost: true });
			}
		}
		return end(outcomes);
	}

	/**
	 * Remember which uploads run. The server makes the file before its bytes come. When sync stops in between, an empty
	 * file stays in the cloud for days, and it is in the way of the real one. See `cut_uploads`.
	 */
	function save_uploads(update) {
		const row = update(state.about.get("uploads") ?? []);
		state.save([{ in: "about", id: "uploads", row: row.length > 0 ? row : null }]);
	}
	const is_same = (a, b) => a.parentId === b.parentId && a.name === b.name;
	const forget_uploads = (gone) =>
		save_uploads((uploads) => uploads.filter((upload) => !gone.some((action) => is_same(upload, action))));
	const note_upload = (action, facts) =>
		save_uploads((uploads) => uploads.map((upload) => (is_same(upload, action) ? { ...upload, ...facts } : upload)));

	async function send_uploads(actions) {
		const outcomes = new Map();
		const files = await open_files(actions, outcomes);
		if (files.size === 0) return outcomes;

		const sent = [...files.keys()];
		const paths = new Map(sent.map((action) => [action, new_path(action)]));
		forget_uploads(sent);
		save_uploads((old) => [...old, ...sent.map(({ parentId, name }) => ({ parentId, name, id: null, sentAt: null }))]);
		const bodies = sent.map((action) => ({
			path: paths.get(action),
			contentType: content_type(action.name),
			size: files.get(action).size,
			...folder_of(action),
		}));
		const result = await change("files/upload-urls", { files: bodies, overwrite: "fail", skipProcessing: true });
		if (!result?.ok) {
			if (result) forget_uploads(sent);
			return refuse(outcomes, paths, result);
		}
		const targets = result.json?.files;
		if (targets?.length !== sent.length) {
			throw failure("files/upload-urls", "invalid_response", "Incomplete answer about uploads.");
		}
		const links = targets.map(({ uploadUrl }) => storage_url(origin, uploadUrl));
		for (const [index, action] of sent.entries()) note_upload(action, { id: targets[index].nodeId });

		const queue = [...sent.entries()];
		async function work() {
			for (let next = queue.shift(); next; next = queue.shift()) {
				const [index, action] = next;
				const error = await put(links[index], targets[index].headers, files.get(action), action.path);
				if (error) outcomes.set(action, { error, isInCloud: true });
				else note_upload(action, { sentAt: Date.now() });
			}
		}
		await Promise.all(Array.from({ length: UPLOADS }, work));

		for (let waited = 0; ; waited += 1000) {
			const waiting = sent.filter((action) => !outcomes.has(action));
			const now = await look(waiting.map((action) => paths.get(action)));
			for (const action of waiting) {
				const item = now.get(paths.get(action));
				const { nodeId: id } = targets[sent.indexOf(action)];
				// Somebody moved it or put it in the Trash.
				if (item?.nodeId !== id) outcomes.set(action, { again: true });
				else if (item.status === "ready") {
					outcomes.set(action, { done: { id, version: item.contentVersion, hash: action.hash } });
				} else if (waited >= RESULT_MS) outcomes.set(action, { pending: true });
			}
			if (outcomes.size >= actions.length) break;
			await sleep(1000);
		}
		forget_uploads(sent.filter((action) => outcomes.get(action).done || outcomes.get(action).again));
		return outcomes;
	}

	/**
	 * Send the bytes of one file to storage. The answer is the problem, or null. The link is a secret, so no message has
	 * it.
	 */
	async function put(url, headers, file, path) {
		for (let attempt = 1; ; attempt++) {
			const signal = AbortSignal.timeout(UPLOAD_MS + Math.ceil(file.size / UPLOAD_BYTES_PER_MS));
			const response = await fetch(url, { method: "PUT", headers, body: file, redirect: "error", signal }).catch(
				() => null,
			);
			await response?.body?.cancel().catch(() => {});
			if (response?.ok) return null;
			const isChanged = await file
				.slice(0, 1)
				.arrayBuffer()
				.then(
					() => false,
					() => true,
				);
			if (isChanged) return changed(path);
			if (attempt < 2 && (!response || response.status >= 500)) continue;
			return failure("upload", "upload_failed", "Storage did not take the file.", response?.status);
		}
	}

	/**
	 * Uploads that never got their bytes. The answer has one action for each, which takes the empty file away.
	 */
	function cut_uploads() {
		const actions = [];
		save_uploads((uploads) =>
			uploads.filter((upload) => {
				const is_it = (item) => (upload.id === null ? is_same(item, upload) : item.id === upload.id);
				const item = [...cloud.values()].find((each) => each.state === "pending" && is_it(each));
				if (!item) return false;
				const isCut = upload.sentAt === null || Date.now() - upload.sentAt > UPLOAD_OVER_MS;
				if (isCut)
					actions.push({ do: "trash", id: item.id, kind: "file", version: item.version, there: null, files: 0 });
				return true;
			}),
		);
		return actions;
	}

	/**
	 * The file or folder of this action must still be here.
	 */
	function check_here(action, kind, outcomes) {
		if (file_id_at(place, action.path, kind) === action.fileId) return true;
		outcomes.set(action, { error: changed(action.path) });
		return false;
	}

	async function send_folders(actions) {
		const outcomes = new Map();
		const paths = new Map(
			actions.filter((action) => check_here(action, "folder", outcomes)).map((action) => [action, new_path(action)]),
		);
		if (paths.size === 0) return outcomes;
		const result = await change("files/mkdir", { paths: [...paths.values()], ...folder_of(actions[0]) });
		if (!result?.ok) return refuse(outcomes, paths, result);
		for (const [index, action] of [...paths.keys()].entries()) {
			const { nodeId: id, created } = result.json?.items?.[index] ?? {};
			// Somebody else made it just now. The next plan joins the two folders.
			outcomes.set(action, created && id ? { done: { id } } : { again: true });
		}
		return outcomes;
	}

	/**
	 * Wait for the job of a move or a delete, and give each action its outcome. `look_done` looks which ones are done:
	 * a job can stop in the middle, and its list of refused items has only the first ones.
	 */
	async function finish_job({ jobId, isDone: isOver, refused = [] }, paths, outcomes, look_done) {
		let job = null;
		for (let waited = 0; jobId && !isOver; waited += 1000) {
			job = await request("files/jobs/get", { jobId });
			if (!RUNNING.includes(job?.status) || waited >= RESULT_MS) break;
			await sleep(1000);
		}
		const isDone = await look_done();
		for (const [action, path] of paths) {
			const error = [...refused, ...(job?.refused ?? [])].find((each) => each.path === path);
			if (isDone(action)) outcomes.set(action, { done: {} });
			else if (RUNNING.includes(job?.status)) outcomes.set(action, { lost: true });
			else outcomes.set(action, error ? outcome_of(error) : { again: true });
		}
		return outcomes;
	}

	async function move(actions) {
		const outcomes = new Map();
		const here = actions.filter((action) => check_here(action, cloud.get(action.id).kind, outcomes));
		if (here.length === 0) return outcomes;
		const { parentId } = here[0];
		const folder = path_of(parentId);
		const now = await look([
			...here.flatMap((action) => [path_of(action.id), new_path(action)]),
			// The top of a workspace has no answer.
			...(folder === "/" ? [] : [folder]),
		]);
		const isRightFolder = folder === "/" || now.get(folder)?.nodeId === (parentId ?? rootId);
		const paths = new Map();
		for (const action of here) {
			const path = path_of(action.id);
			// The server moves an item into a folder that is at its new path.
			const isFree = now.get(new_path(action)) === null || new_path(action).toLowerCase() === path.toLowerCase();
			if (isRightFolder && now.get(path)?.nodeId === action.id && isFree) paths.set(action, path);
			else outcomes.set(action, { again: true });
		}
		if (paths.size === 0) return outcomes;

		// Items that keep their names go into the folder together. An item with a new name goes alone.
		const [first] = paths.keys();
		const to = cloud.get(first.id).name === first.name ? folder : new_path(first);
		const from = [...paths.values()];
		const result = await change("files/move", { from, to, onConflict: "error", requestId: randomUUID() });
		if (!result?.ok) return refuse(outcomes, paths, result);
		return finish_job(result.json, paths, outcomes, async () => {
			const after = await look([...paths.keys()].map(new_path));
			return (action) => after.get(new_path(action))?.nodeId === action.id;
		});
	}

	/**
	 * True when everything in this folder is as the user saw it here. A new file of somebody else must not go to the Trash.
	 */
	async function is_known_folder(id) {
		const known = new Map([[id, true]]);
		function is_inside(each) {
			if (!known.has(each)) known.set(each, cloud.has(each) && is_inside(cloud.get(each).parentId));
			return known.get(each);
		}
		for (let cursor = null, isDone = false; !isDone;) {
			const page = await request("files/list", { path: path_of(id), recursive: true, limit: 100, cursor });
			if (!Array.isArray(page?.items) || (!page.isDone && !page.cursor)) {
				throw failure("files/list", "invalid_response", "Incomplete folder listing.");
			}
			for (const { nodeId, parentNodeId, name, kind, locked, contentVersion } of page.items) {
				const item = cloud.get(nodeId);
				const isSame = item?.parentId === parentNodeId && item.name === name && is_inside(nodeId);
				if (!isSame || locked || (kind === "file" && item.version !== contentVersion)) return false;
			}
			({ cursor, isDone } = page);
		}
		return true;
	}

	async function trash(actions) {
		const outcomes = new Map();
		const now = await look(actions.map(({ id }) => path_of(id)));
		const paths = new Map();
		for (const action of actions) {
			const { id, kind, version, there } = action;
			const fileId = action.path === undefined ? null : file_id_at(place, action.path, kind);
			if (fileId !== null && fileId !== there) {
				// The user took the delete back.
				outcomes.set(action, { error: changed(action.path) });
				continue;
			}
			const item = now.get(path_of(id));
			const isSame =
				item?.nodeId === id && (kind === "folder" ? await is_known_folder(id) : item.contentVersion === version);
			if (isSame) paths.set(action, path_of(id));
			else outcomes.set(action, { again: true });
		}
		if (paths.size === 0) return outcomes;

		const end = begin([...paths.keys()]);
		const result = await change("files/delete", { paths: [...paths.values()], requestId: randomUUID() });
		if (!result?.ok) return end(refuse(outcomes, paths, result));
		return end(
			await finish_job(result.json, paths, outcomes, async () => {
				const after = await look([...paths.values()]);
				return (action) => after.get(paths.get(action))?.nodeId !== action.id;
			}),
		);
	}

	const senders = { text: send_texts, upload: send_uploads, "send-folder": send_folders, move, trash };
	const is_rename = ({ id, name }) => cloud.get(id).name !== name;

	function send(actions) {
		const [first] = actions;
		const kind = send_kind(first);
		const group = actions.filter((action) => {
			if (action === first) return true;
			if (send_kind(action) !== kind) return false;
			if (kind === "send-folder") return action.parentId === first.parentId;
			if (kind === "move") return action.parentId === first.parentId && !is_rename(first) && !is_rename(action);
			return true;
		});
		return senders[kind](group.slice(0, ["move", "trash"].includes(kind) ? PATHS_SIZE : GROUP_SIZE));
	}

	return { send, cut_uploads };
}
