// The saved state of one synced folder. Keep all SQL here: `node:sqlite` is not marked stable yet.
//
// Every table is also in memory, because the planner needs all of it. A change goes to the disk first. So a
// stop at any moment leaves the state from before or after the change, never half of it.

import path from "node:path";
import { problem } from "./download-files.mjs";

const FORMAT = 1;
// Result codes of SQLite. The last 8 bits of an error say which one it is.
const SQLITE_BUSY = 5;
const SQLITE_FULL = 13;

// - `about`: facts about the sync, for example who syncs which folder.
// - `base`, `cloud`: the rows and items of `sync-plan.mjs`.
// - `looks`: what the last scan saw at each path, with the hash of the file.
const TABLES = ["about", "base", "cloud", "looks"];

async function open_database(file) {
	const sqlite = await import("node:sqlite").catch(() => null);
	// Node 26 calls the class `Database`.
	const Database = sqlite?.Database ?? sqlite?.DatabaseSync;
	if (!Database) throw problem("old_node", "Sync needs Node.js 22.13 or newer. This is " + process.version + ".");
	// SQLite cannot open a long Windows path without the `\\?\` in front.
	return new Database(path.toNamespacedPath(file));
}

/**
 * Open the state file, or make a new one. Only the process that holds the lock of the synced folder may
 * open it.
 */
export async function open_state(file) {
	const database = await open_database(file);
	const maps = {};
	const statements = {};

	function in_transaction(work) {
		database.exec("BEGIN IMMEDIATE");
		try {
			work();
			database.exec("COMMIT");
		} catch (error) {
			// On a full disk SQLite has ended the transaction already.
			if (database.isTransaction !== false) database.exec("ROLLBACK");
			throw (error.errcode & 255) === SQLITE_FULL ? problem("ENOSPC", error.message) : error;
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
		// The lock of the synced folder is a name on this computer. The same folder can also be open under its network
		// path, or on another computer. So let nobody else open this file.
		database.exec("PRAGMA locking_mode = EXCLUSIVE");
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
	} catch (error) {
		database.close();
		if (error.code !== "ERR_SQLITE_ERROR" && !(error instanceof SyntaxError)) throw error;
		if ((error.errcode & 255) === SQLITE_BUSY) throw problem("busy", "Another sync is writing this destination.");
		const help =
			" To start a new sync, first rename the folder of this file. Its folder safety can hold files of yours." +
			" A new two-way sync needs an empty folder, so use another path with --to. Then copy the changes that were not" +
			" sent yet into it.";
		throw problem("invalid_state", "The sync state cannot be read: " + file + " (" + error.message + ")." + help);
	}

	return {
		...maps,
		save,

		close() {
			database.close();
		},
	};
}
