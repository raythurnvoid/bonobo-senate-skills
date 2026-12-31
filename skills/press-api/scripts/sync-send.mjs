// The cloud side of a two-way sync: send some local changes, and say for each one what became of it.
//
// Three rules hold for every call that changes something:
// - It asks the server to refuse the change when another person can open the workspace, or when the item is in a private
//   space (`unsharedOnly`). The server decides this at the moment of the change. An answer from before is not enough:
//   somebody can share a folder just now.
// - Look at the file here and at the item in the cloud right before it, and send only what the plan saw.
// - When its answer is lost, never send it again. Nobody knows if it ran. The caller reads the cloud and plans again.
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stat } from "./download-files.mjs";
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
// How long to wait for the end of a job.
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
 * `{ done }` for `after_action`, `{ error }` for a problem on this disk or with the upload, or an answer of `outcome_of`. The
 * caller did not send an action without an outcome: the server refused the whole call because of another one, or there
 * was no room.
 *
 * It saves the rows of `before_action` itself. For an action that did not run, the old rows are back at the end.
 */
export function open_sender({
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
}) {
	const { base, cloud } = state;

	/**
	 * The path of a cloud item in the workspace. Null is the synced folder.
	 */
	function path_of(id) {
		if (id === rootId) return source;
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
	async function change(route, body, can_retry) {
		for (let attempt = 1; ; attempt++) {
			await check_selection();
			const result = await post(route, { ...body, unsharedOnly: true }).catch(() => null);
			if (result?.status === 401) throw failure(route, "unauthenticated", "The key does not work any more.", 401);
			if (result?.json?.errorCode !== "rate_limited" || attempt === MAX_ATTEMPTS) {
				return result === null || result.status >= 500 ? null : result;
			}
			await sleep(Math.ceil(result.json.retryAfterMs ?? 2000));
			if (can_retry && !can_retry(await check_selection())) return result;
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
		// Count submitted files before Trash can outlive the client. A protected folder must be empty.
		const targets = actions.filter((action) => action.do === "trash" && action.kind === "file").map(({ id }) => id);
		const files = targets.length;
		const previous = state.about.get("sent") ?? null;
		if (files) changes.push(...sent_counts(0, files, targets));
		state.save(changes);
		return (outcomes) => {
			const undo = [];
			let counted = 0;
			for (const action of actions) {
				const { done, lost, job } = outcomes.get(action) ?? {};
				// Keep the leaving marker when someone could have restored this item.
				if (job && (RUNNING.includes(job.status) || job.progress?.completed || job.progress?.skipped)) {
					// A partial job can include folders. Count at most the files we submitted.
					counted = RUNNING.includes(job.status) ? files : Math.min(files, job.progress.completed);
				} else if (!done && !lost) undo.push(...old.get(action));
				else if (action.kind === "file") counted++;
			}
			if (counted < files) {
				if (counted) undo.push(...sent_counts(0, counted, targets, previous ?? []));
				else undo.push({ in: "about", id: "sent", row: previous });
			}
			state.save(undo);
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
				outcomes.set(action, {
					done: {
						id: item.nodeId,
						version: item.contentVersion,
						revision: item.revision,
						syncedPath: answer.path,
						hash,
					},
				});
			} else {
				outcomes.set(action, error ? outcome_of(error) : { lost: true });
			}
		}
		return end(outcomes);
	}

	async function send_uploads(actions) {
		const outcomes = new Map();
		const files = await open_files(actions, outcomes);
		if (files.size === 0) return outcomes;

		const sent = [...files.keys()];
		const paths = new Map(sent.map((action) => [action, new_path(action)]));
		const bodies = sent.map((action) => ({
			path: paths.get(action),
			contentType: content_type(action.name),
			size: files.get(action).size,
			...folder_of(action),
		}));
		const route = "files/upload-stages";
		const result = await change(route, { files: bodies, overwrite: "fail", skipProcessing: true });
		if (!result?.ok) {
			if (result?.status === 404 || result?.status === 405) {
				throw failure(route, "upload_unsupported", "The server does not support private uploads.");
			}
			return refuse(outcomes, paths, result);
		}
		const stages = result.json?.stages;
		if (!Array.isArray(stages) || stages.length !== sent.length) {
			throw failure(route, "invalid_response", "Incomplete answer about uploads.");
		}
		const ids = new Set();
		const links = stages.map(({ path, stageId, uploadUrl, headers }, index) => {
			if (
				typeof path !== "string" ||
				path.toLowerCase() !== bodies[index].path.toLowerCase() ||
				typeof stageId !== "string" ||
				!stageId ||
				ids.has(stageId) ||
				headers?.["If-None-Match"] !== "*"
			) {
				throw failure(route, "invalid_response", "Wrong answer about an upload.");
			}
			ids.add(stageId);
			return storage_url(origin, uploadUrl);
		});

		const queue = [...sent.entries()];
		const published = new Map();
		async function work() {
			for (let next = queue.shift(); next; next = queue.shift()) {
				const [index, action] = next;
				const { stageId, headers } = stages[index];
				const error = await put(links[index], headers, files.get(action), action.path);
				if (error) {
					outcomes.set(action, { error });
					continue;
				}
				const answer = await change(route, { stageId });
				const file = answer?.json?.published;
				if (!answer?.ok) {
					outcomes.set(action, answer ? outcome_of(answer.json ?? {}) : { lost: true });
				} else if (file?.path !== stages[index].path || !file.nodeId || !file.revision) {
					outcomes.set(action, { lost: true });
				} else {
					published.set(action, file);
				}
			}
		}
		const workers = await Promise.allSettled(
			Array.from({ length: UPLOADS }, () =>
				work().catch((error) => {
					queue.length = 0;
					throw error;
				}),
			),
		);
		for (const worker of workers) if (worker.status === "rejected") throw worker.reason;

		const saved = await look([...published.values()].map(({ path }) => path));
		for (const [action, file] of published) {
			const item = saved.get(file.path);
			if (
				item?.status === "ready" &&
				item.nodeId === file.nodeId &&
				item.revision === file.revision &&
				item.contentVersion
			) {
				outcomes.set(action, {
					done: {
						id: item.nodeId,
						version: item.contentVersion,
						revision: item.revision,
						syncedPath: file.path,
						hash: action.hash,
					},
				});
			} else {
				outcomes.set(action, { lost: true });
			}
		}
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
	 * Someone may already have restored or renamed an item. Only the job knows what ran.
	 */
	async function finish_job({ jobId, refused = [] }, paths, outcomes) {
		let job = null;
		// A replay can say isDone even for a failed job.
		const deadline = Date.now() + RESULT_MS;
		for (let delay = 1000; jobId; delay = Math.min(delay * 2, 10_000)) {
			job = await request("files/jobs/get", { jobId });
			const left = deadline - Date.now();
			if (!RUNNING.includes(job?.status) || left <= 0) break;
			await sleep(Math.min(delay, left));
		}
		const incomplete = job && (job.status !== "succeeded" || job.progress?.skipped);
		for (const [action, path] of paths) {
			const error = [...refused, ...(job?.refused ?? [])].find((each) => each.path === path);
			if (error) {
				const isRefused = action.do === "trash" || ["not_found", "conflict"].includes(error.errorCode);
				const outcome = isRefused ? { refused: error.errorCode } : outcome_of(error);
				if (incomplete) outcome.job = job;
				outcomes.set(action, outcome);
			} else if (incomplete) outcomes.set(action, { job });
			else if (job?.status === "succeeded") outcomes.set(action, { done: {} });
			else if (action.do === "move") outcomes.set(action, { lost: true });
			// A refused protected request started no job. Leave its other targets for a later sync.
			else outcomes.set(action, { refused: "batch_refused" });
		}
		return outcomes;
	}

	async function move(actions) {
		const outcomes = new Map();
		// In one job a selected folder covers its children. Move a child out in a separate request.
		const selected = new Set(actions.map(({ id }) => id));
		const here = actions.filter((action) => {
			const item = cloud.get(action.id);
			for (let id = item.parentId; id !== null; id = cloud.get(id).parentId) {
				if (selected.has(id)) return false;
			}
			return check_here(action, item.kind, outcomes);
		});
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
		const into = cloud.get(first.id).name === first.name;
		const to = into ? folder : new_path(first);
		const from = [...paths.values()];
		const moveIntent = {
			sourceNodeIds: [...paths.keys()].map((action) => action.id),
			parentNodeId: folder === "/" ? "root" : (parentId ?? rootId),
			kind: into ? "into" : "rename",
		};
		const result = await change("files/move", { from, to, moveIntent, onConflict: "error", requestId: randomUUID() });
		if (result?.json?.errorCode === "conflict") {
			for (const action of paths.keys()) outcomes.set(action, { refused: "conflict" });
			return outcomes;
		}
		if (!result?.ok) return refuse(outcomes, paths, result);
		return finish_job(result.json, paths, outcomes);
	}

	async function trash(actions) {
		const outcomes = new Map();
		const started = await check_selection();
		// Deleting a sibling changes the immediate folder, even when the root time stays the same.
		const parents = new Map();
		for (const action of actions) {
			if (!action.path?.includes("/")) continue;
			let folder = path.dirname(path.join(place.root, action.path));
			while (folder !== place.root && !parents.has(folder)) {
				const entry = stat(folder);
				parents.set(folder, entry?.ctimeMs);
				if (entry) break;
				folder = path.dirname(folder);
			}
		}
		function unchanged(stamp) {
			if (stamp !== started) return false;
			for (const [folder, time] of parents) if (stat(folder)?.ctimeMs !== time) return false;
			return true;
		}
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
			const row = base.get(id);
			if (!row?.here || item?.nodeId !== id || row.kind !== kind || item.kind !== kind) {
				outcomes.set(action, { refused: "target_changed" });
			} else if (
				kind === "file" &&
				(!row.revision ||
					!row.syncedPath ||
					(row.syncedPath === path_of(id) && row.revision !== item.revision) ||
					row.version !== version ||
					item.contentVersion !== version)
			) {
				outcomes.set(action, { refused: row.revision ? "target_changed" : "missing_revision" });
			} else paths.set(action, path_of(id));
		}
		if (paths.size === 0) return outcomes;

		// More names can disappear while we check the online revisions.
		if (!unchanged(await check_selection())) throw changed(place.root);
		const targets = [...paths].map(([{ id, kind }, path]) => {
			// An earlier server rejects this field instead of moving a whole tree to Trash.
			if (kind === "folder") return { path, nodeId: id, emptyOnly: true };
			const { revision, syncedPath } = base.get(id);
			return {
				path,
				nodeId: id,
				expectedRevision: revision,
				...(syncedPath === path ? {} : { revisionPath: syncedPath }),
			};
		});
		const end = begin([...paths.keys()]);
		const result = await change(
			"files/delete",
			{ paths: targets, requestId: randomUUID() },
			(stamp) =>
				unchanged(stamp) &&
				[...paths.keys()].every(
					({ path, kind, there }) => path === undefined || file_id_at(place, path, kind) === there,
				),
		);
		if (["invalid_input", "update_required", "conflict"].includes(result?.json?.errorCode)) {
			for (const action of paths.keys()) outcomes.set(action, { refused: result.json.errorCode });
			return end(outcomes);
		}
		if (!result?.ok) return end(refuse(outcomes, paths, result));
		return end(await finish_job(result.json, paths, outcomes));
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

	return { send };
}
