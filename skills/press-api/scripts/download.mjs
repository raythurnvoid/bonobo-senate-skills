import { setTimeout as sleep } from "node:timers/promises";
import { open_download } from "./download-files.mjs";

export const BATCH_SIZE = 20;
export const MAX_ATTEMPTS = 5;
const MS_PER_FILE = 500; // The bulk bucket refills at 120 files per minute.

export function failure(stage, code, message, status) {
	return Object.assign(new Error(message), { stage, code, status });
}

function network_detail(error) {
	const code = error?.cause?.cause?.code ?? error?.cause?.code ?? error?.cause?.name;
	return typeof code === "string" && /^(?:E[A-Z_]{2,24}|UND_ERR_[A-Z_]{1,32}|TimeoutError|AbortError)$/u.test(code)
		? " (" + code + ")"
		: "";
}

// Response bodies and fetch exceptions can quote a signed URL. Only keep known error codes.
function api_failure(route, result) {
	const codes = [
		"invalid_cursor",
		"listing_busy",
		"rate_limited",
		"not_found",
		"permission_denied",
		"unauthenticated",
		"invalid_input",
	];
	const code = codes.includes(result.json?.errorCode) ? result.json.errorCode : "api_error";
	return failure(route, code, "HTTP " + result.status + " (" + code + ")", result.status);
}

export function local_failure(error) {
	const code = typeof error.code === "string" && /^[A-Za-z_]{1,40}$/u.test(error.code) ? error.code : "local_error";
	// Our own problems have a code in lower case, and their message is safe to print.
	const isOwn = code === error.code && code === code.toLowerCase();
	return failure(
		code === "storage_interrupted" ? "storage GET" : "local file",
		code,
		isOwn ? error.message : "Local file operation failed (" + code + ").",
	);
}

/**
 * Check a link to storage and return it as a URL. No message has the link: it is a secret.
 */
export function storage_url(origin, link) {
	let url;
	try {
		url = new URL(link);
	} catch {
		throw failure("sign", "invalid_response", "Invalid storage link.");
	}
	const localTest = new URL(origin).protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
	if (url.username || url.password || (url.protocol !== "https:" && !(localTest && url.protocol === "http:"))) {
		throw failure("sign", "invalid_response", "Unsafe storage link.");
	}
	return url;
}

/**
 * Load one file from storage. `idleMs`: stop when nothing comes for this long. The error then has it as `waitedMs`.
 */
export async function transfer(origin, target, item, store, idleMs = 90_000) {
	const url = storage_url(origin, target.url);
	if (target.expiresAt <= Date.now()) throw failure("storage GET", "expired", "The download link expired.");

	// Stop a stalled connection while allowing a large file to take as long as it needs.
	const controller = new AbortController();
	const idle = setTimeout(() => controller.abort(), idleMs).unref();
	let response;
	try {
		response = await fetch(url, {
			redirect: "error",
			credentials: "omit",
			headers: { "Accept-Encoding": "identity" },
			signal: controller.signal,
		}).catch((error) => {
			throw failure("storage GET", "storage_interrupted", "Could not connect to storage" + network_detail(error) + ".");
		});
		if (response.status !== 200 || !response.body) {
			throw failure("storage GET", "storage_error", "Storage returned HTTP " + response.status + ".", response.status);
		}
		const length = response.headers.get("content-length");
		const body = response.body.pipeThrough(
			new TransformStream({
				transform(chunk, stream) {
					idle.refresh();
					stream.enqueue(chunk);
				},
			}),
		);
		return await store.save(
			item,
			body,
			length !== null && !response.headers.get("content-encoding") ? Number(length) : undefined,
		);
	} catch (error) {
		if (controller.signal.aborted) error.waitedMs = idleMs;
		throw error;
	} finally {
		clearTimeout(idle);
		controller.abort();
		await response?.body?.cancel().catch(() => {});
	}
}

/**
 * The requests for one source folder, with the pace of the download limit. `record` gets each failed try.
 * `report` counts the retries and gets the name of the workspace.
 */
export function open_source({ origin, source, post, record, report }) {
	let tokens = BATCH_SIZE;
	let lastCharge = Date.now();

	// The server also charges each refused ID. Share one clock across batches, splits and retries.
	async function pace(count) {
		const now = Date.now();
		tokens = Math.min(BATCH_SIZE, tokens + Math.max(0, now - lastCharge) / MS_PER_FILE);
		const wait = Math.ceil(Math.max(0, count - tokens) * MS_PER_FILE);
		if (wait) {
			process.stderr.write("Waiting " + Math.ceil(wait / 1000) + "s for the download limit.\n");
			await sleep(wait + 25);
		}
		lastCharge = Date.now();
		tokens = Math.max(0, Math.min(BATCH_SIZE, tokens + (lastCharge - now) / MS_PER_FILE) - count);
	}

	/**
	 * `serverTries`: how often to ask when the server answers 5xx.
	 */
	async function request(route, body, paths = [source], serverTries = MAX_ATTEMPTS) {
		for (let attempt = 1; ; attempt++) {
			if (route === "files/download-urls") await pace(body.fileNodeIds.length);
			let detail = "";
			const result = await post(route, body).catch((error) => {
				detail = network_detail(error);
				return null;
			});
			if (route === "files/download-urls") {
				// Count from the reply. Two requests can take different times to reach the server.
				lastCharge = Date.now();
				// A rate refusal spent no file slots. The server gives the wait for this batch.
				if (result?.status === 429) tokens = Math.min(BATCH_SIZE, tokens + body.fileNodeIds.length);
			}
			if (result?.ok) return result.json;
			const error = result
				? api_failure(route, result)
				: failure(route, "network_error", "Could not reach the API or read its answer" + detail + ".");
			const retry =
				result?.status >= 500
					? attempt < serverTries
					: attempt < MAX_ATTEMPTS && (!result || error.code === "rate_limited");
			const split = route === "files/download-urls" && result?.status === 403 && paths.length > 1;
			for (const path of paths) await record(error, path, attempt, retry || split);
			if (!retry) throw error;
			report.retries++;
			const wait = result?.json?.retryAfterMs;
			await sleep(Number.isFinite(wait) && wait >= 0 ? Math.ceil(wait) : 250 * 2 ** (attempt - 1));
		}
	}

	async function root_item(workspaceId, top = source) {
		if (source === "/") return { nodeId: workspaceId, kind: "folder" };
		const paths = top === source ? [source] : [source, top];
		const [stat, folder] = (await request("files/stat", { paths }))?.items ?? [];
		if (!stat) throw failure("files/stat", "invalid_response", "Incomplete answer about the source.");
		if (stat?.status === "denied" || stat?.item?.locked)
			throw failure("files/stat", "permission_denied", "Source is locked.", 403);
		if (stat.status !== "found" || !["file", "folder"].includes(stat.item?.kind) || !stat.item.nodeId) {
			throw failure("files/stat", "missing_folder", "Source was removed or is unavailable.");
		}
		return { ...stat.item, inPrivateSpace: (top === source ? stat : folder)?.item?.restricted === true };
	}

	async function root_id(workspaceId) {
		const item = await root_item(workspaceId);
		if (item.kind !== "folder") throw failure("files/stat", "missing_folder", "Source is not a folder.");
		return item.nodeId;
	}

	async function identify_key(scopes = ["files:list", "files:download"]) {
		const key = await request("auth/verify");
		if (!scopes.every((scope) => key?.scopes?.includes(scope))) {
			throw failure("auth/verify", "missing_scope", "This key needs the scopes " + scopes.join(", ") + ".", 403);
		}
		if (
			![key.organizationId, key.workspaceId, key.sponsorUserId].every((id) => typeof id === "string" && id) ||
			!(key.serviceAccountId === null || typeof key.serviceAccountId === "string")
		) {
			throw failure("auth/verify", "invalid_response", "The API did not return the key identity.");
		}
		report.workspace = key.organizationName + "/" + key.workspaceName;
		return {
			origin,
			organizationId: key.organizationId,
			workspaceId: key.workspaceId,
			sponsorUserId: key.sponsorUserId,
			serviceAccountId: key.serviceAccountId,
		};
	}

	async function identify() {
		const identity = await identify_key();
		return { ...identity, rootId: await root_id(identity.workspaceId) };
	}

	return { request, root_item, root_id, identify_key, identify };
}

export async function download_folder({ origin, source, destination, resume, post }) {
	let store;
	const report = {
		status: "running",
		source,
		destination,
		filesSeen: 0,
		saved: 0,
		verified: 0,
		bytes: 0,
		retries: 0,
		failed: 0,
		denied: 0,
		conflicts: 0,
	};
	let lastProgress = 0;
	const beforeCheckpoint = [];
	const { request, root_id, identify } = open_source({ origin, source, post, record, report });

	async function record(error, path, attempt, retry) {
		const entry = {
			time: new Date().toISOString(),
			path,
			stage: error.stage,
			attempt,
			code: error.code,
			...(error.status ? { status: error.status } : {}),
			message: error.message,
			retry,
		};
		process.stderr.write(JSON.stringify(entry) + "\n");
		error.recorded = true;
		if (store) await store.error(entry);
		else beforeCheckpoint.push(entry);
	}

	function count_error(error) {
		if ((error.stage === "files/download-urls" && error.status === 403) || error.code === "permission_denied")
			report.denied++;
		else if (["source_changed", "conflict", "unsafe_path", "EEXIST"].includes(error.code)) report.conflicts++;
		else report.failed++;
	}

	const list = (cursor) => request("files/list", { path: source, recursive: true, limit: 100, cursor });
	let identity;
	async function recheck_root(checkList = false) {
		if (JSON.stringify(identity) !== JSON.stringify(await identify())) {
			throw failure("source", "source_changed", "Source folder or workspace identity changed.");
		}
		if (checkList && source === "/") await list(null);
	}

	async function sign_and_save(batch) {
		let signed;
		try {
			signed = await request(
				"files/download-urls",
				{ fileNodeIds: batch.map(({ item }) => item.nodeId) },
				batch.map(({ item }) => item.path),
			);
		} catch (error) {
			if (error.status === 401 || error.code === "network_error" || error.code === "rate_limited") throw error;
			if (error.status === 403) {
				await recheck_root(true);
				if (batch.length > 1) {
					const half = Math.ceil(batch.length / 2);
					await sign_and_save(batch.slice(0, half));
					await sign_and_save(batch.slice(half));
					return;
				}
			}
			for (let index = 0; index < batch.length; index++) count_error(error);
			return;
		}
		// Refuse a broken batch before publishing bytes for an unexpected or ambiguous ID.
		const entries = new Map();
		for (const entry of [...(signed?.items ?? []), ...(signed?.errors ?? [])]) {
			if (entries.has(entry.fileNodeId)) throw failure("sign", "invalid_response", "Duplicate ID in download answer.");
			entries.set(entry.fileNodeId, entry);
		}
		if (
			signed?.truncated !== false ||
			entries.size !== batch.length ||
			batch.some(({ item }) => !entries.has(item.nodeId))
		) {
			for (const { item } of batch) {
				await record(failure("sign", "invalid_response", "Incomplete download batch."), item.path, 1, false);
				report.failed++;
			}
			return;
		}

		const queue = [...batch];
		const expired = [];
		const workers = await Promise.allSettled(
			Array.from({ length: Math.min(4, queue.length) }, async () => {
				for (let job = queue.shift(); job; job = queue.shift()) {
					const { item } = job;
					const target = entries.get(item.nodeId);
					if (!target.url || !Number.isFinite(target.expiresAt)) {
						const denied = target.errorCode === "permission_denied";
						const error = failure(
							"sign",
							denied ? "permission_denied" : target.errorCode === "not_found" ? "not_found" : "invalid_response",
							denied
								? "Permission denied."
								: target.errorCode === "not_found"
									? "File not found."
									: "Missing download link or expiry.",
						);
						await record(error, item.path, job.attempt, false);
						count_error(error);
						continue;
					}
					for (;;) {
						try {
							const bytes = await transfer(origin, target, item, store);
							report.bytes += bytes;
							report.saved++;
							if (Date.now() - lastProgress >= 1000) await progress();
							break;
						} catch (cause) {
							const error = cause.stage ? cause : local_failure(cause);
							const renew = error.code === "expired" || error.status === 401 || error.status === 403;
							const retry =
								job.attempt < MAX_ATTEMPTS &&
								(renew || error.code === "storage_interrupted" || error.status === 429 || error.status >= 500);
							await record(error, item.path, job.attempt, retry);
							if (["invalid_checkpoint", "ENOSPC"].includes(error.code)) throw error;
							if (!retry) {
								count_error(error);
								break;
							}
							report.retries++;
							await sleep(250 * 2 ** (job.attempt++ - 1));
							if (renew) {
								expired.push(job);
								break;
							}
						}
					}
				}
			}),
		);
		for (const result of workers) if (result.status === "rejected") throw result.reason;
		if (expired.length) await sign_and_save(expired);
	}

	async function progress() {
		lastProgress = Date.now();
		await store.progress(report);
		if (report.phase === "checking_previous_paths") {
			process.stderr.write("Checking previous paths: " + report.pathsChecked + " checked.\n");
			return;
		}
		process.stderr.write(
			report.filesSeen +
				" files seen, " +
				report.saved +
				" saved, " +
				report.verified +
				" verified, " +
				report.bytes +
				" bytes saved, " +
				report.retries +
				" retries.\n",
		);
	}

	try {
		identity = await identify();
		let cursor = null;
		for (;;) {
			const page = await list(cursor);
			// A first page has no cursor bound to the original folder. Check its identity again
			// before writing any rows in case another folder took the path during the request.
			if (cursor === null && (await root_id(identity.workspaceId)) !== identity.rootId) {
				throw failure("source", "source_changed", "The source folder changed while it was listed.");
			}
			if (!store) {
				process.stderr.write(
					JSON.stringify(report.workspace) +
						"  " +
						JSON.stringify(source) +
						" -> " +
						JSON.stringify(destination) +
						"\n",
				);
				store = await open_download(destination, { source, ...identity }, resume);
				report.errors = store.errors;
				for (const entry of beforeCheckpoint) await store.error(entry);
				await store.begin_scan();
				await progress();
			}
			if (!Array.isArray(page?.items) || typeof page.isDone !== "boolean" || (!page.isDone && !page.cursor)) {
				throw failure("files/list", "invalid_response", "Incomplete folder listing.");
			}
			const batch = [];
			for (const item of page.items) {
				let action;
				try {
					action = await store.inspect(item);
				} catch (cause) {
					const error = local_failure(cause);
					if (["invalid_checkpoint", "ENOSPC"].includes(error.code)) throw error;
					await record(error, item.path, 1, false);
					count_error(error);
					if (item.kind === "file") report.filesSeen++;
					continue;
				}
				if (action === "duplicate") continue;
				if (item.kind === "file") report.filesSeen++;
				if (action === "download") batch.push({ item, attempt: 1 });
				else if (action === "verified") report.verified++;
				else if (action === "denied" || action === "pending") {
					const error =
						action === "denied"
							? failure("list", "permission_denied", "Permission denied.")
							: failure("list", "pending", "Upload is still pending.");
					await record(error, item.path, 1, false);
					count_error(error);
				}
				if (batch.length === BATCH_SIZE) {
					await sign_and_save(batch.splice(0));
					await progress();
				}
			}
			if (batch.length) await sign_and_save(batch);
			await progress();
			if (page.isDone) break;
			cursor = page.cursor;
		}
		// Only a previous scan can have seen a path missing from this one.
		if (resume) {
			report.phase = "checking_previous_paths";
			report.pathsChecked = 0;
			await progress();
			for await (const { path, listed } of store.previous_paths()) {
				report.pathsChecked++;
				if (!listed) {
					await record(
						failure("list", "no_longer_listed", "Previously seen path is no longer listed."),
						path,
						1,
						false,
					);
					report.conflicts++;
				}
				if (Date.now() - lastProgress >= 5000) await progress();
			}
			delete report.phase;
		}
		report.status = report.failed || report.denied || report.conflicts ? "partial" : "complete";
		await store.progress(report);
		return { report, exitCode: report.status === "complete" ? 0 : 1 };
	} catch (cause) {
		const error = cause.stage ? cause : local_failure(cause);
		report.status = "partial";
		report.message = error.message;
		report.runError = { stage: error.stage, code: error.code, status: error.status, message: error.message };
		try {
			if (!error.recorded) await record(error, source, 1, false);
			if (store) await store.progress(report);
		} catch {
			report.checkpointUpdated = false;
			process.stderr.write("Could not update the local checkpoint. Check the destination and available space.\n");
		}
		return { report, exitCode: error.code === "network_error" ? 3 : 1 };
	} finally {
		await store?.close();
	}
}
