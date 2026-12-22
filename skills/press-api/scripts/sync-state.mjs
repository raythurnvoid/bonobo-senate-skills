// The saved state of one synced folder. Keep all SQL here: `node:sqlite` is not marked stable yet.
//
// Every table is also in memory, because the planner needs all of it. A change goes to the disk first. So a
// stop at any moment leaves the state from before or after the change, never half of it.

import { problem } from "./download-files.mjs";

const FORMAT = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

// - `about`: facts about the sync, for example who syncs which folder.
// - `base`, `cloud`: the rows and items of `sync-plan.mjs`.
// - `cursors`: the place in the change feed for each followed area.
// - `refused`: the server's reason for each refused action. `denied`: items that the caller may not write.
// - `looks`: what the last scan saw at each path, with the hash of the file.
// - `sent`: how many files were deleted and sent, to stop a mass change.
const TABLES = ["about", "base", "cloud", "cursors", "refused", "denied", "looks"];

async function open_database(file) {
	const sqlite = await import("node:sqlite").catch(() => null);
	// Node 26 calls the class `Database`.
	const Database = sqlite?.Database ?? sqlite?.DatabaseSync;
	if (!Database) throw problem("old_node", "Sync needs Node.js 22.13 or newer. This is " + process.version + ".");
	return new Database(file);
}

/**
 * Open the state file, or make a new one. Only the process that holds the lock of the synced folder may
 * open it.
 */
export async function open_state(file) {
	const database = await open_database(file);
	const maps = {};
	const statements = {};
	let addSent;
	let sent;

	function in_transaction(work) {
		database.exec("BEGIN IMMEDIATE");
		try {
			work();
			database.exec("COMMIT");
		} catch (error) {
			// On a full disk SQLite has ended the transaction already.
			if (database.isTransaction !== false) database.exec("ROLLBACK");
			throw error;
		}
	}

	/**
	 * Save changes of any tables together. Each change is `{ in, id, row }`, and `row: null` deletes it.
	 */
	function save(changes) {
		if (changes.length === 0) return;
		in_transaction(() => {
			for (const change of changes) {
				const { put, remove } = statements[change.in];
				if (change.row === null) remove.run(change.id);
				else put.run(change.id, JSON.stringify(change.row));
			}
		});
		for (const change of changes) {
			if (change.row === null) maps[change.in].delete(change.id);
			else maps[change.in].set(change.id, change.row);
		}
	}

	try {
		const { user_version: format } = database.prepare("PRAGMA user_version").get();
		if (format !== 0 && format !== FORMAT) {
			throw problem("invalid_state", "Another version of this program wrote the sync state. Update the program.");
		}
		// Wait for the disk at each commit. A row says what sync is about to do with a file, so it must be
		// on the disk before the file changes.
		database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
		if (format === 0) {
			in_transaction(() => {
				for (const table of TABLES) {
					database.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, row TEXT NOT NULL) WITHOUT ROWID`);
				}
				database.exec("CREATE TABLE sent (at INTEGER NOT NULL, deletes INTEGER NOT NULL, sends INTEGER NOT NULL)");
				database.exec(`PRAGMA user_version = ${FORMAT}`);
			});
		}
		for (const table of TABLES) {
			const rows = database.prepare(`SELECT id, row FROM ${table}`).iterate();
			maps[table] = new Map();
			for (const { id, row } of rows) maps[table].set(id, JSON.parse(row));
			statements[table] = {
				put: database.prepare(`INSERT OR REPLACE INTO ${table} (id, row) VALUES (?, ?)`),
				remove: database.prepare(`DELETE FROM ${table} WHERE id = ?`),
			};
		}
		addSent = database.prepare("INSERT INTO sent (at, deletes, sends) VALUES (?, ?, ?)");
		sent = database.prepare("SELECT at, deletes, sends FROM sent").all();
	} catch (error) {
		database.close();
		if (error.code !== "ERR_SQLITE_ERROR" && !(error instanceof SyntaxError)) throw error;
		throw problem("invalid_state", "The sync state cannot be read: " + error.message);
	}

	return {
		...maps,
		save,

		/** Count files that went to the Trash or were sent. */
		add_sent(at, { deletes = 0, sends = 0 }) {
			in_transaction(() => {
				database.prepare("DELETE FROM sent WHERE at <= ?").run(at - DAY_MS);
				addSent.run(at, deletes, sends);
			});
			sent = [...sent.filter((row) => row.at > at - DAY_MS), { at, deletes, sends }];
		},

		/** The counts of the last 24 hours. */
		last_day(now) {
			const total = { deletes: 0, sends: 0 };
			for (const row of sent) {
				if (row.at <= now - DAY_MS) continue;
				total.deletes += row.deletes;
				total.sends += row.sends;
			}
			return total;
		},

		close() {
			database.close();
		},
	};
}
