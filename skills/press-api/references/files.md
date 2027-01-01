# Files

Use the [route index](route-index.md) for scopes and caller kinds, and [auth](auth.md) for callers other than a personal key. All routes are POST. Paths are workspace-relative and start with `/`.

Public reads select saved files for every caller, including short grants. Pending creates are missing until Save. Pending moves, replacements, and deletes do not change the saved path or content. Bash remains pending-aware.

## Sync and restart

Run the same command again when you want to sync. Each command runs once. Use Node 22.13 or later with SQLite. Use a disk with stable file IDs, such as NTFS, for two-way sync.

- Use `sync /notes --to ./notes` to follow a folder. One-way sync only downloads. A missing child can come back. For two-way sync start with `sync /notes --to ./notes --two-way` and an empty local folder.
- Use `sync /notes/a.md --to ./a.md --two-way` to follow just one existing online file. Give the full local file name. Choose a new path outside other syncs. You can use another local name. Siblings stay out. An editor can replace the file when saving. An online replacement with a different ID stops the round. Check the original file before you start again.
- Two-way sync needs a personal key with list, download and write access. Writes need a workspace in your personal organization that nobody else can open. Sync checks permissions when sending. Downloads can still work when a change is refused. The first run sets the mode. Leave out `--two-way` for one-way sync.
- Two-way sync does not read private spaces. A private space next to the synced folder changes nothing. A two-way sync of `/` stops with `private_space` while a private space is inside. Sync one open folder, or leave the space out with `--exclude <name>`. New `--exclude` names replace the old ones, and a name is skipped at every depth. If the folder already has copies from a private space, sync stops too: keep your changes and start again with a new empty folder. For a private space itself, or a folder in it, use a one-way sync.
- Two-way sync sends edits to editable text files. Save nonempty UTF-8 text up to 900,000 bytes. It cannot update a stored file such as a PDF. If both copies change, check the report. For a selected file, the online version takes the local name and your edit goes to `<local path>.bonobo-sync/safety`. Inside a folder, a conflict copy can also sync under a new name.
- Removing the selected local file or folder ends that sync when the client sees it missing. A different folder at the same path also stops it. The online item and its contents stay. Putting the old selection back or using `--yes` does not restart it. A file replaced between runs looks like a save.
- Inside a two-way folder, removing a child sends it to Trash. This includes the last child. Removing a nested folder sends known, unchanged children first and empty folders last. Another person's new or edited file can bring its folder back. Review partial results and run again. A large Move or Trash job can continue after the command exits.
- Only run sync while the disk is available. To remove the whole selection, stop scheduled runs and let the current round finish first. A recursive removal can pause while the selected folder still exists. That can look like ordinary child deletes. A job already sent can still finish.
- To start again, keep the old state and any unsent files. Rename the sibling `.bonobo-sync` folder, or pick a different destination. Run the first command again with an empty folder or an unused file path. Compare the old files and `safety` before copying your edits back. A fresh sync has no record of them.

See `help` for skipped names, the daily warnings and what happens when you lose access.

## Change a text file safely

Read the file, change it on your computer, and write it back only if nobody saved it in between. The helper CLI is [api.mjs](../scripts/api.mjs).

1. `read /Notes/plan.md --to plan.md`. The JSON it prints has the `revision`.
2. Change `plan.md`. Keep your copy until the write succeeds.
3. Write it back with that revision:
   - the whole file: `write /Notes/plan.md --from plan.md --if-revision <revision>`. The text must not be empty.
   - or one place: `edit /Notes/plan.md --old-file old.txt --new-file new.txt --if-revision <revision>`. To empty a file, use `edit` with the whole old text and an empty new file.
4. 409 `file_changed`: someone saved in between. Read again into another file, redo your change on the new text, and write with the new revision. Never send your old text over theirs.
5. 409 `file_not_latest`: someone is typing, and the saved text does not have their change yet. Wait a little, then read again.
6. 409 `file_busy` (only without a revision): wait, then read again.
7. 409 `file_needs_repair`, or a refusal such as Read-only or a folder at the path: stop. Running it again does not help. Fix the named problem in the app.
8. Exit 3 (the answer was lost): the change may be saved. Read the file again.
   - For `write`: change your text the way the server does (LF line endings, no leading BOM), then compare. Equal means done.
   - For `edit`: check that your change is there.
   - Otherwise go to step 4.

Without the CLI it is the same: read with `files/read` and keep `X-File-Revision`, then send it as `expectedRevision` to `files/write` or `files/edit`.

To create a file only when it is missing, send `overwrite: "fail"`: `call files/write '{"path":"/Notes/new.md","content":"# New\n","overwrite":"fail"}'`. Do not run `stat` and then a plain `write`: another writer can create the file in between, and your write replaces it. When the file is already there, the answer is 409 `file_exists`.

## Save into the same folder again and again

A save by path makes the folders that are missing. So think of a script that saves `/salaries/report.md` every night, and somebody renames, moves or deletes the folder `/salaries`. The next night the script makes a new folder `/salaries`, and it gets no error. If the old folder was a private space, the new one is not: everyone in the workspace can open it. **People who could not open the old folder can read the new files.**

For a script that saves again and again, send the id of the folder, or use a service account key that may write only in this folder.

**The id of the folder:**

1. Get the id once, when you set up the script: `stat /salaries` shows it as `nodeId`. Save it in the script.
2. Send it with each save: `write /salaries/report.md --from report.md --folder-id <nodeId>`. In the API the field is `expectedParentNodeId`, in `files/write`, `files/mkdir`, and each file of `files/write-many` and `files/upload-urls`.
3. When this folder is not at the path any more, the answer is 409 `stale_write`. That file is not saved, and no folder is made. `files/write-many` answers 200 and lists the file in `errors`, so check `errors` too. `files/upload-urls` refuses the whole call.
4. Then look for the new path: `ls / --recursive --all` shows the `nodeId` of each folder you can see. Change the path in the script. If the id is not there, the folder may be in the Trash, or you cannot see it any more: ask the person who changed it. Do not just leave out the id: that makes the open folder.

- It is the id of the folder **directly** above the file. For `/salaries/2026/report.md` it is the id of `/salaries/2026`. Make that folder first, with the id of `/salaries`: `mkdir /salaries/2026 --folder-id <id of /salaries>`. The answer has the `nodeId` of the new folder, also when it was there already.
- Do not ask for the id by path before each save. After a rename, another folder can have the old path, and you get its id.
- A file directly in `/` has no folder id. Leave the field out.
- `upload`, `touch`, and `mv` or `cp` with `--parents` do not send ids. For a script that runs again and again, use `write` or the API routes, and leave out `--parents`: then a missing folder is refused.

**The key of a service account:** make a service account, add it to this private space only, and make a key for it. After a rename, a save to the old path is refused with 403.

## Save only while nobody else can open the workspace

A sync or backup script can miss a new share or public link. Send `unsharedOnly: true` in `files/write-many`, `files/upload-stages`, `files/mkdir`, `files/move` and `files/delete`. The server checks at the moment of the change.

When it refuses, nothing is changed. The answer is 409 `shared` with a `reason`:

| `reason` | Meaning | What to do |
| --- | --- | --- |
| `not_personal` | The workspace is not in your personal organization, so other people can be invited | Use a key from a workspace of your personal organization |
| `public_link` | A file in the workspace has a public link | Turn the link off |
| `restricted_folder` | This item, or the folder it goes to, is in a private space | Use a folder outside private spaces |

- For `public_link`, the answer does not say which file has the link. For `restricted_folder`, the message names the item. Private spaces next to it do not matter.
- The server cannot see where a new text came from. So never read a private space and write to an open folder with the same script.
- 409 `not_ready` or `move_busy`: a folder above is moving to the Trash, or a move is running in the workspace. Wait a few seconds and send it again.
- `files/write-many` answers 200 and lists each refused file in `errors`, with its `reason`. `files/move` and `files/delete` refuse the whole request. If the workspace gets a public link, or the item goes into a private space, while their job runs, the job lists the item in `refused`, with `errorCode: "shared"` and no `reason`. When it is the destination of a move, the job fails and `errorMessage` says why.
- A Move checks again when saving. A delete checks again for each named item. Items already in Trash stay there.
- A plugin or a service account with access to the **whole** workspace does not count: you gave it this right.
- A later share can show a saved file. A protected upload stays private until completion.

## Read (`files/read`)

Read the saved bytes of a text or binary file, one page at a time. The CLI `read <path> [--to <file>]` follows every page for you.

- Body: `{ path, cursor: null }` for the first page. Only `path` and optional `cursor` are accepted. The server chooses the page size, up to 1,048,576 bytes.
- Success: raw bytes with `Content-Type: application/octet-stream` and `Cache-Control: no-store`, also for text or JSON files. Use `arrayBuffer()`, not `json()`.
- Headers: `X-File-Content-Type`, `X-File-Revision`, and `X-File-Size` describe the saved file. The revision is an opaque string: do not parse it. Send it as `expectedRevision` to change the file only if nobody changed it since.
- `X-File-Is-Latest` comes for every file. `false` means someone is typing in the file and the saved text does not have their changes yet; a conditional change is refused until it does. A stored (binary) file is always `true`.
- Pages: when `X-File-Next-Cursor` is present, send it unchanged with the same path for the next page. Stop when the header is absent. A short page alone does not mean the end. An empty file returns 200 with an empty body and no next cursor. A cursor may be up to 16 KiB; do not inspect, trim, or edit it.
- Editable text returns UTF-8 of the latest available saved version. It may lag the open editor. It is at most 900,000 bytes, so it always fits in one page. A bigger stored file comes in several pages. Over several pages, keep one `TextDecoder`, call `decode(bytes, { stream: true })` for each page, and call `decode()` once at the end. This keeps characters split between pages intact. Parse JSON or Markdown only after you have all the pages you need.
- Errors are JSON with `message` and `errorCode`. Locked path: 403. Missing file: 404. Bad cursor: 400 `invalid_cursor`. A changed saved version: 409 `file_changed`; drop the pages you have and start again with `cursor: null`. File size alone is never a 404. Access is checked again on every page.
- Scopes: saved editable text needs `files:read` or `files:download` for keys and short grants. Binary files need `files:download`; plugins keep their existing text-read scope.
- Short grants share an 8 MiB read budget in one `execute_code` run, across the current workspace and personal/home. Each page reserves its planned bytes before it reads them. Failed reads and retries are not refunded. Ordinary keys have the page cap and rate limits without that per-run budget. Short grants never mint signed download URLs.
- The CLI `call files/read` returns one page only. Its raw bytes go to stdout or `--out`; the file headers go to stderr as JSON. Follow the next cursor with another call. A preview client can stop after its first page and keep only the bytes it needs.

## Content search (`files/search`)

Run `search "release date" --folder /notes` to search saved, indexed text under a folder. Omit `--folder` to search the whole workspace. A personal key searches files its user can read. A service key searches files its service account can read. Both keys need `files:list` and `files:read`.

The CLI prints `{ items, searchedTop }`. Each item has a `path`, `snippet`, and `lineStart`. One file can match in several text chunks and appear more than once. When `searchedTop` is true, the index reached its limit of 1,024 matching chunks before folder and access checks. More files may match. Try more specific words.

For one API page, post `{ "query": "release date", "folderPath": "/notes" }`. Send the same query and folder with `cursor` set to the returned `nextCursor` until it is null. Even an empty page can have a next cursor. The CLI follows these pages for you.

## Field query (`files/query`)

Find files by one custom field, without reading every file. Run it with the generic command: `call files/query '<json body>'`. A personal key reads what its user can open. A service key reads what its service account can open. Both keys need `files:list` and `files:read`. Short grants in app `execute_code` cannot call this route.

A field is qualified: `metadata.status` for a field set in the app, `frontmatter.due` for a field in a Markdown file's frontmatter.

- Folder mode: `{ "mode": "folder", "path": "/projects", "field": "metadata.status", "match": { "eq": "open" } }` lists the files directly in the folder that have the field, in value order. It lists files only; list folders with `files/list`. `match` is `{ eq }` or `{ prefix }`; leave it out, or send `{ exists: true }`, to get every child with a value. Optional: `order: "asc" | "desc"`. Do not send `kind`: it answers `400 invalid_input`. Text values compare without case and accents. `eq` is strict by type: the number `850` and the text `"850"` are two values, and so are `true` and `"true"`. `prefix` matches text values only. A prefix must not end in a digit: add the next character (`2026-`, not `2026`).
- Search mode: `{ "mode": "search", "path": "/projects", "field": "metadata.status", "match": { "eq": "open" } }` searches the folder and everything below it. `match` is required: `{ eq }`, `{ prefix }`, `{ exists: true }`, or `{ range: { gte, gt, lte, lt } }` with numbers or ISO dates. `prefix` and `range` search the whole workspace: leave out `path`, and the caller must be able to open the workspace root. Search mode has its own order and takes no `order` or `kind`. A person can run 60 search pages per minute across all their keys and plugins. `prefix` and `range` can return a file again on a later page: dedupe by `nodeId`. Any save in the workspace ends open search cursors (`invalid_cursor`).
- `fields`: up to 12 more fields to return for each item, for example `["metadata.owner"]`. A field named twice comes back once.
- Success: `{ items, cursor, isDone }`. Items have `path`, `name`, `kind`, `nodeId`, `contentType`, `updatedAt`, `status`, `size`, `readOnly`, and `fields`. Each asked field is `{ value, isPreview }`; `value` is `null` when the item has no such field, and `isPreview` is true for a cut value or a list with more than one value. The route returns only items the caller can open.
- Pages: `limit` is at most 50. Keep every other field unchanged while you follow `cursor` (`limit` and `fields` may change). Stop when `isDone` is `true`. A page can be short or empty before the end.
- Errors are JSON with `message` and `errorCode`: 400 `invalid_input` or `invalid_cursor` (start again from the first page), 403 `permission_denied`, 404 `not_found`, 429 `rate_limited`, and 503 `listing_busy` or `search_unavailable` (retry the same page later).
- Order in folder mode: numbers by value, then `false`, then `true`, then text. `desc` is the exact reverse. A quoted number in frontmatter is text.

## List (`files/list`)

List the children of a folder, or everything below it.

- Body: `{ path, cursor: null, limit: 100 }`. Optional: `recursive`, `kind: "file" | "folder"`, `extension`, `contentTypePrefixes`, and `order: "asc" | "desc"`. `scanLimit` is accepted and ignored. The page size is at most 100.
- Order: without `recursive`, direct children in name order, or reverse name order with `order: "desc"`. A cursor works only with the order it was made for. With `recursive: true`, path order.
- Success: `{ items, cursor, isDone }`. Items have `path`, `name`, `kind`, `nodeId`, `contentType`, `updatedAt`, `status`, `size`, `locked`, `readOnly`, `contentVersion`, `restricted`, and `parentNodeId`. A file's status is `pending` until its upload is confirmed, then `ready`. Folders and locked items have `status: null`. Missing sizes are `null`. `readOnly` is the item's own flag, or `null` for a locked item. A parent's true flag does not make its child's field true.
- Versions: `contentVersion` changes each time the saved bytes of a file change, and stays the same after a rename or a move. It can also change while the bytes stay the same. Compare it only with an older value of the same `nodeId`, and only for equality. It is not a checksum. It is also not the `revision` of `read` and `write`: do not send it as `expectedRevision`. It is `null` for folders, locked items, and `pending` files.
- Folders: `restricted` is `true` for the top folder of a private space, `false` for every other folder, and `null` for files and locked items. A folder with `false` can still be inside a private space.
- Parent: `parentNodeId` is the ID of the folder that holds the item, or `null` at the top of the workspace. While a Trash or sharing job runs, that folder can be missing from the list.
- Pages: keep every other field unchanged while you follow `cursor`. Stop when `isDone` is `true`; the last page has `cursor: null`. A short page is not the end. Move and Rename can change what appears ahead of the cursor. An invalid cursor, a change of caller or root, or a recursive folder that is no longer safe to enter can end a listing. Report the partial result. A 503 `listing_busy` can be retried with the same cursor. Do not inspect or edit the sealed cursor.
- Filters: `extension: "md"` selects one extension. For type families, use `recursive: true` and 1 to 8 `contentTypePrefixes`, with no extension. Values are whole families such as `image/` or exact types such as `image/png`; `image/p` is an exact type, not a prefix search. Filters use indexes. Narrowing the output does not open locked folders.
- Locked items: list a readable folder to see its locked children. A locked row gives file facts, not content or custom fields. Recursive reads show a locked folder once and never enter it. A guest may get 403 for `/`; list the path of their space instead.
- Errors are JSON with `message` and `errorCode`. Missing folder or folder in Trash: 404 `not_found` (`Folder not found: <path>`). Locked folder or file, or any path below a locked folder: 403 `permission_denied` (`Permission denied: <path>`), also for a missing name below it. Readable file passed as a folder, or a bad body: 400 `invalid_input` (`Path must point to a folder: <path>`). Bad cursor: 400 `invalid_cursor`. A bad key: 401 `unauthenticated`. Too many requests: 429 `rate_limited`. Repeated changes during a page: 503 `listing_busy`.

## Check paths (`files/stat`)

Say for each path whether something is there. The CLI is `stat <path>... [--expect found|missing|denied]`.

- Body: `{ paths }`, 1 to 100 absolute paths, not `/`.
- Success: `{ items: [{ path, status, item? }] }`, in the order sent.
  - `found` comes with `item`, the same shape as a `list` item without `parentNodeId`, plus `revision` and `editableText`. A locked item in a readable folder is `found` with `locked: true`.
  - `revision` is the value for `expectedRevision` in `write` and `write-many`. `editableText` is `false` for a stored file, such as an image: a `write` would move it to Trash and make a new file. Both are `null` for a folder and for a locked item.
  - `denied` is a path inside a locked folder. It answers the same whether the name exists or not.
  - `missing` means nothing is there.

## Write (`files/write`)

Create or replace one editable text file. The CLI is `write <path> --from <file | -> [--if-revision <revision>] [--folder-id <node id>]`.

- Body: `{ path, content, overwrite?: "replace" | "fail", skipIfUnchanged?, nonCollaborative?, contentType?, expectedRevision?, expectedParentNodeId? }`.
- Success: `{ path, nodeId, contentType, revision, size, contentChanged, normalizations, usedEditorText }`, plus `unchanged: true` when nothing was saved. `revision` equals the `X-File-Revision` of the next read.
- Empty text is refused. Use [`touch`](#empty-files-filestouch) for new empty files.
- Save rule: the saved text is your text byte for byte, except that line endings become LF and a leading BOM is removed, like in the app's text editor. `normalizations` names each part of the rule that changed your text: `line_endings`, `bom_removed`, or `[]`. `contentChanged` is `true` when that list is not empty. A write always saves your own text, so `usedEditorText` is `false`. `skipIfUnchanged` compares the saved bytes, so a change in spacing or line breaks alone is saved.
- `expectedRevision` makes the write conditional. The file must exist and still have that revision. A changed, moved, replaced, or deleted file returns 409 `file_changed`, and nothing is created. A matching revision while someone's typing is not saved yet (`X-File-Is-Latest: false`) returns 409 `file_not_latest`; read again later. It cannot be combined with `overwrite: "fail"`.
- `expectedParentNodeId` is the node ID of the folder the file goes into. When that folder is not at the path any more, the write is refused with 409 `stale_write`. A wrong ID gets the same answer. With `overwrite: "fail"`, a file at the path answers `file_exists` first, also when the folder is another one. Without the ID, a missing folder is made again: see [save into the same folder again and again](#save-into-the-same-folder-again-and-again).
- Without `expectedRevision`, the server tries again by itself when someone types during the write, up to three times, then answers 409 `file_busy`.
- A file the app marks for repair returns 409 `file_needs_repair`. A locked path is refused before any revision check.
- Writes save directly. Filling an editable file keeps its node ID. Replacing a stored binary file moves the old node to Trash and creates a new one.
- `overwrite: "fail"` returns 409 `file_exists` (`A file already exists at this path`), also for a visible locked name. A folder at the path returns 409 `conflict`. Overwriting a locked file, or writing any name below a locked folder, returns 403. Read-only can still refuse an otherwise allowed write with 409 `read_only`.
- Type: an omitted type uses the new name's type hint; an existing editable file keeps its stored type. A requested type must be editable and match an existing editable target.
- `nonCollaborative: true` chooses saved-text storage for a new file; it does not change an existing file's mode. `skipIfUnchanged` can avoid a needless fill.
- Text saves need available credits and charge a file-save event when content is published.

## Write many (`files/write-many`)

Write up to 20 editable text files in one request.

- Body: `{ files: [{ path, content, overwrite?, nonCollaborative?, contentType?, expectedRevision?, expectedParentNodeId? }], skipIfUnchanged?, unsharedOnly? }`, at most 20 files and 8,000,000 request bytes. For `unsharedOnly`, see [save only while nobody else can open the workspace](#save-only-while-nobody-else-can-open-the-workspace).
- Success: `{ written: [...], errors: [{ path, message, errorCode, reason? }] }`. Each written item has the same fields as a `write` answer.
- The whole body is checked first. Then each file saves on its own: a failed file fails alone and is listed in `errors`. Each file follows the `write` rules.
- A lost credential (401) or a bad item (400) in the middle can stop the batch after earlier writes finished. Check what was saved before you send it again.

## Edit and append text

Change part of an existing editable text file (`files/edit`, `files/append`). The CLI is `edit` and `append`.

- `edit` body: `{ path, oldText, newText, expectedRevision?, force? }`. It replaces the one place where `oldText` matches.
- `append` body: `{ path, content, expectedRevision?, force? }`. It adds `content` at the end; it adds no newline.
- Both need an API key with `files:read` and `files:write`, and read and write access to the file.
- Success: the same fields as a `write` answer. Every byte outside the change stays as it was.

- The file must be an existing editable text file: a missing file is 404, a locked one 403, a folder or a stored file 400.
- `oldText` must not be empty. The match is literal, with no trimming or patterns. No match is 409 `text_not_found`. More than one match, also overlapping ones, is 409 `text_not_unique`: add text around it so it matches once. A refusal a save would give (a revoked key, no write access, Read-only, needs repair, or a stale `expectedRevision`) comes first, also before a 400 for a result over the size limit.
- `oldText` equal to `newText`, or an empty `content`, saves nothing and answers `unchanged: true`. An edit may leave the file empty.
- Text with a lone surrogate (not valid Unicode) is 400. The result follows the save rule of `write`.
- When someone is typing in the file, the change starts from their text in the editor, so the saved file has the editor's format. `usedEditorText: true` says so; read the file to check. `normalizations` names the save rules that changed the result. `contentChanged` is `true` when either one says the saved text differs.
- `expectedRevision`, retries, and `file_busy` work like in `write`. Without `expectedRevision`, sending an append again after a lost answer can add the text twice. Send `expectedRevision` when you may send the request again.

## Empty files (`files/touch`)

Create up to eight empty editable files.

- Body: `{ paths: [...] }`.
- No credit gate and no save charge.

## Make folders (`files/mkdir`)

Make folders, like `mkdir -p`.

- Body: `{ paths, expectedParentNodeId?, unsharedOnly? }`, 1 to 20 canonical folder paths with no repeats.
- `expectedParentNodeId` is the node ID of the folder that every path goes directly into. When that folder is not at the path any more, the answer is 409 `stale_write`, also when a folder is at the path already.
- It makes the missing folders above too. An existing folder answers `created: false`, also a locked one you can see in its folder.
- Success: `{ items: [{ path, nodeId, created }] }`.
- All or nothing: one refusal makes no folder and answers `{ message, errorCode, path }`: 403 `permission_denied`; 409 `file_exists` or `conflict` when a file is at the path or in the way, `read_only` for a Read-only folder, `move_busy` or `path_busy` while a Move or Trash job holds the path, `stale_write` for the folder ID, `shared` or `not_ready` for `unsharedOnly`; 400 `invalid_input` for a bad path or a name or path limit, or `too_many_folders`.
- Making folders needs no credits.

## Delete (`files/delete`)

Move files and folders to Trash, like `rm -r` with several paths.

- Send `{ paths, requestId, unsharedOnly? }` with 1 to 200 distinct absolute paths other than `/`. Ordinary deletes use strings. Split a longer list across calls. `requestId` works like in `move`.
- For `unsharedOnly: true`, use `{ path, nodeId, expectedRevision }` for a file. Keep its exact revision and absolute path when syncing. After a move, send the current path in `path` and the saved path in `revisionPath`. The server compares the same file at its current location. It never opens the earlier path.
- Only an empty folder can go to Trash this way. Send `{ path, nodeId, emptyOnly: true }`. An earlier server rejects this field. Never retry without the check. Even with force, `not_empty` leaves the folder and its remaining items online. Never turn a refusal into a list of child deletes.
- For a missing folder inside a two-way sync, each missing child needs its own saved identity and checks. Send only those independent removals. Check again before sending the empty folder. See [sync and restart](#sync-and-restart).
- A protected delete can return 409 `update_required` for an old client or `conflict` if a target changed. A server that expects strings rejects the objects. Stop in all three cases. Never retry with fewer checks. Keep all conditions on any retry.
- A key bound to a service account deletes only what the account itself may change.
- Ordinary requests move what they can and refuse each bad path alone. A protected request with a missing, locked or shared target starts no job. Later refusals can leave a job partly done. `restore` and the app Trash bring items back.
- Success: `{ jobId, isDone, refused: [{ path, message, errorCode }] }`. `refused` names missing paths (`not_found`), locked paths and paths inside a locked folder (`permission_denied`), and items the job refused, such as a read-only file inside a folder (`read_only`).
- A `null` `jobId` means nothing ran. A protected request can stop the whole group even when `refused` names only one path. A large job continues in the background when `isDone` is `false`.
- Use the job status and its completed count. A refusal can have a new path or no path. A file can be restored while you wait. A later path check cannot tell you what this job did. Never repeat a delete just because the item is back.
- For a lost reply, the same key, `requestId` and body return the original `jobId` and `refused` while the job record exists. Changing the body gives 409. A protected job can refuse every folder and still return a job ID. A request that started no job has no record. If the outcome or record is uncertain, check the current files and Trash first. A retry can delete a replacement at the same path.
- Read `jobs/get` for the final result, even when a retry says `isDone: true`. The first answer may not include later failures. The helper's `rm --wait` reads it and exits 1 for a failed job or any refused item.
- 429 means too many changes in a row; wait `retryAfterMs`.

## Trash (`files/trash/list`)

List the Trash of one folder, newest delete first, like Open Trash on a folder in the app.

- Body: `{ folderNodeId?, all?, cursor?, limit? }`. `limit` is 1 to 100 (default 100). While `cursor` in the answer is not `null`, call again with it.
- It needs `files:list`. A personal key works, and so does a key bound to a service account: that key acts as the account and sees only what the account may open. A guest gets 403.
- Without `folderNodeId` it lists the Trash of the workspace root. With it, the Trash of that folder: the deleted items whose folder is that folder. The folder must be live. A folder in Trash answers 409 `folder_in_trash`: restore it first. A folder you cannot open answers 403, a missing one 404, and a file 400.
- An item stays in the Trash of the folder it was in when it was deleted, also after that folder is renamed or moved. A new folder at the old path has its own, empty Trash.
- Success: `{ items: [{ path, name, kind, nodeId, contentType, updatedAt, size, locked, archiveOperationId, operationAt, changedBy, top }], cursor, isDone }`. `path` is the item's path in Trash. A later rename or move of its folder does not change it. `top` is always `true`.
- A folder lists only the items whose own folder was not deleted with them. Inside one delete they come by path, A to Z. To see what is inside a deleted folder, restore the folder.
- An item you cannot open is a locked row: `path` and `changedBy` are `null`, the other fields stay.
- `all: true` lists every deleted item of the workspace, with the path each item had when it was deleted. Only the organization owner's personal key may use it; any other key gets 403. Send `all` or `folderNodeId`, not both.
- `archiveOperationId` names one delete. Restoring a folder brings back only its descendants with the same id. Other items from that delete stay in Trash. `operationAt` is when that delete happened.
- `changedBy` is the user ID of who last changed the item, usually who deleted it.
- Plugin frames and runs also work with `workspace.files.read` and applied personal file consent. Guests and scheduled runs are refused; scheduled runs get `Scheduled plugin runs cannot use Trash yet.`. Service grants are refused. Plugins never get `all`.
- `areaNodeId` was removed: it answers 400. `files/trash/areas` answers 410 `gone`.
- A bad or old cursor, or a different active Move view, answers 400 with `errorCode: "invalid_cursor"`. Start again without a cursor.

## Restore (`files/restore`)

Bring back deleted items, like Restore in the app Trash.

This section is for keys. A plugin run with `workspace.files.restore` can restore too, and its frames and runs read those jobs with `jobs/get`. Plugin answers use other messages and paths; see the plugin SDK README. Plugin frames and service grants cannot restore.

- Body: `{ paths | nodes, onConflict?, requestId?, dryRun? }`. `paths` is 1 to 100 absolute paths of deleted items, with no repeats, not `/`. Split a longer list into several calls. `requestId` works like in `move`; it is required unless `dryRun` is `true`.
- `nodes` picks items from `files/trash/list` instead of paths: `[{ nodeId, archiveOperationId }]`, 1 to 100, with no repeated `nodeId`. Use it when several deleted items have one path. Send `paths` or `nodes`, not both.
- `dryRun: true` says what the restore would do and changes nothing: no file comes back and no job is saved. Send no `requestId`. Success: `{ dryRun: true, complete, refused, jobs }`, where each job has the `jobs/get` fields without `jobId` and `refusedCursor`, plus `hasMoreItems`. `hasMoreItems: true` means the job would rename or skip more items than its `renamed` and `refused` lists show. `complete: false` means a big delete did not finish in the preview, so its later results are not known.
- A personal key works, and so does a key bound to a service account: that key acts as the account in every step, so it brings back only what the account may change.
- Each path or node brings back that item and only its descendants with the same `archiveOperationId`. A file comes back alone. Other items from that delete stay in Trash. A descendant from another delete also stays in Trash. Each item comes back into the folder it was in when it was deleted, under that folder's name today. A restore never creates a folder. When that folder is still in Trash, the item is refused with `parent_in_trash`: restore the folder first. The message names the folder's path when you can open it. Selecting the folder in the same call works too, when the item went to Trash with it.
- Selecting a folder and an item inside it restores each item once. There is still one job per delete id. A job refusal names every original selection from that delete, including a covered child. It never adds unselected items.
- `onConflict` says what happens when an item with the same name is already there: `keep_both` (the default) restores it with a new name such as `notes-2.md`, and `skip` leaves it deleted. `jobs/get` names each item that got a new name or stayed deleted. A job stops with a message when Keep both finds no free name.
- Success: `{ jobIds, isDone, refused }`, where each refused item is `{ path, message, errorCode }` or, for `nodes`, `{ nodeId, path, message, errorCode }`. There is one job for each `delete` call the paths or nodes came from. Read each one with `jobs/get` (it needs `files:list`), also when `isDone` is `true`, because only the job names the items that came back with a new name or stayed in the Trash.
- `refused` names paths with no deleted item (`Not found`), paths of items that are not deleted (`Not in the Trash`), locked paths (`Permission denied`), paths deleted more than once (find the one you want in `files/trash/list` and restore it by `nodes`), and paths whose job could not start, with the reason.
- A refused node is `{ nodeId, path, message, errorCode }`. `not_found` and `permission_denied` have `path: null`. "This Trash item changed. List the Trash and pick it again." means the item was restored or deleted again since you listed it.
- A job that started but stopped partway (`Stopped partway: …`) keeps what it restored, and it is in `jobIds` too: read it to see what is still in the Trash. It can still be `stopping` for a short while, so `isDone` can be `false`; wait until `jobs/get` shows it finished. The other paths are still restored.
- The last job holds the request record. It can disappear before earlier jobs. The same key, `requestId` and body return the original `jobIds` only while that record exists. A changed body gives 409. If no job started, nothing was saved. If unsure, check the current files and Trash before deciding what to restore.
- 429 `rate_limited` means too many changes in a row; wait `retryAfterMs` and send the same request again.

## Move and copy (`files/move`, `files/copy`)

Move, rename, or copy, like `mv` and `cp -r`.

- Body: `{ from, to, onConflict?, requestId }`. `move` also takes `unsharedOnly` and `moveIntent`. `from` is 1 to 100 absolute paths with no repeats, not `/`. `requestId` is 1 to 64 characters that you choose, new for each new request.
- With `unsharedOnly: true`, send `moveIntent: { sourceNodeIds, parentNodeId, kind }` and use `onConflict: "error"`. Keep the original IDs in the order of `from`. For `kind: "into"`, `to` is the existing destination folder. For `kind: "rename"`, `to` is the exact new path of one item. Give the ID of the folder where the items will land. Use `"root"` only for the workspace root. A synced subfolder has its own ID.
- A new protected Move with paths alone gets 409 `update_required`. Older servers reject the new field. Update both sides. Never retry by dropping the IDs, guessing new ones or replacing a file. On a conflict, check the cloud and the local copy. An older job that could not verify the request stops before another save. Already saved changes stay in place. If you have a job ID, check `jobs/get` even when `isDone` is true. A finished job can have failed or stopped. The completed count alone does not identify which items moved. Large jobs continue after you close the client. A later sync picks up the changes.
- A key bound to a service account moves and copies only what the account itself may read and change. `copy` also needs `files:read` and `files:download`.
- When `to` is an existing folder (or `/`), the `from` paths go inside it. Otherwise `from` must be one path, or the answer is 400. Then `to` is its new path, which is also how to rename. A `to` that ends with `/` must be an existing folder, like in `mv`: 409 otherwise. A `from` path that ends with `/` must be a folder: a file there is refused alone with `Not a folder`.
- The folder above a new `to` path must exist: 409 otherwise. Make it with `mkdir` first. A file in the way is 409 too, a Read-only `to` or folder above is 409 `read_only`, and a locked `to` or folder above is 403. A new name must be clean, like in `write` and `upload-urls`: 400 says the name to use instead. A protected Move stops if a new name would change spelling. For example, use `README.md`. Ordinary Move and Copy can turn a free `readme.md` into `README.md`. An existing literal name keeps its spelling.
- A missing or locked `from` path is refused alone, like in `delete`, and the rest goes on. When nothing is left, `jobId` is `null`.
- `onConflict` says what happens when a file is already at the destination: `error` (the default for `move`) stops the job. Items already saved stay in place. `replace` (the default for `copy`) replaces that file, and `skip` keeps it. A copied folder merges into a folder of the same name. Moving a folder onto an existing folder is an error, or is skipped with `skip`.
- A move never makes an item public. A move into, out of, or between private spaces needs `files:permissions`, because each space has its own members. If the key lacks a required scope, the job lists that item in `refused` and moves the other items.
- Success: `{ jobId, isDone, refused: [{ path, message, errorCode }] }`. The job goes on in the background; read it with `jobs/get`.
- The same key, `requestId` and body return the original `jobId` only while the job record exists. Changing the body gives 409. If no job started, the server saved no record. If unsure, check the source, destination and Trash first. A repeat can move a replacement or overwrite a file.
- A person runs one move or copy at a time per workspace, including ones started in the app: a second one is 409 until the first ends.
- 429 `rate_limited` means too many changes in a row; wait `retryAfterMs` and send the same request again.

## Jobs (`files/jobs/get`)

Read a job that `delete`, `restore`, `move`, or `copy` started.

- Body: `{ jobId, cursor? }`.
- Success: `{ jobId, kind: "delete" | "restore" | "move" | "copy", status, progress, errorMessage, refused: [{ path, message, errorCode }] (a restore by `nodes` also has `nodeId`), renamed: [{ path, newPath }], refusedCursor }`.
- `queued`, `running` and `stopping` are active. A job ends with `succeeded`, `partial`, `failed`, `timed_out` or `canceled`. Check `progress.completed` and `errorMessage`. A job can stop after saving some items without listing any refusals.
- For a protected delete with saved targets, `jobs/get` shows a refused folder once at its published path, even while a Move finishes. If the key loses access, the path is `null` and the reason is `permission_denied`. The original delete reply can still name the path you submitted. Other jobs can keep earlier paths. A copy skips a locked item inside a copied folder and lists it with `Permission denied`.
- Follow `refusedCursor` until it is `null`. Send its value as `cursor` with the same `jobId`. Move, copy, restore and forced delete can return 100 job details at a time. The first page can also include early path refusals.
- A job that still runs can list more items later, so read it again after it ends.
- Restore jobs: the last job of a restore lists the paths and nodes the restore refused. `renamed` lists each item that Keep both brought back under a new name: `path` is where the item was when it was deleted, and `newPath` is where it came back. `refused` lists each item that `skip` left in the Trash, with the path it keeps there. A skip does not make the job `partial`. Move and Copy return an empty `renamed` list. Only Restore lists names it changed to keep both copies.
- When a restore job stops partway, its `refused` names each selected item still in Trash and one row for each branch the job left in Trash, at their current paths (`path: null` for a row you cannot read now). Follow `refusedCursor` to the end to see them all. These rows stay after you restore the item, so check the path before you act on a row. Fix the reason in `errorMessage`, then restore those items and the items inside them that were moved to Trash with them. Check the other paths you restored too. Unselected siblings stay in Trash and do not count as unfinished work. Successful jobs do not look for unfinished items.
- Only the original key can read the job. A different key gets 404 `Job not found`. Seven days after a job ends, history cleanup can start. Details can disappear before the job does. A missing job returns 404. The first reply and current job details can differ. If the outcome is unclear, history may have expired, or a job or details are missing, stop. Check the current files and Trash first. Compare item IDs before acting on a path again.
- If the key is revoked or loses a required scope, a Move stops before the next save. A protected delete checks each remaining named item. Items already in Trash stay there and the job can finish marking their children. A restore also stops if the key loses access.

## Private upload (`files/upload-stages`)

Use the same key with `files:write` throughout. If this route is missing, stop. Never fall back to a direct upload.

1. POST the same batch as below with `unsharedOnly: true`. The answer lists `stages` in order. Each has a path, stageId, uploadUrl and headers. No file or folder is created yet.
2. PUT each file with the exact returned headers and no API key. Keep the URL private.
3. POST `{ stageId, unsharedOnly: true }` to the same route for each completed PUT. Only this call can publish. It checks the original key, parent, version, byte count and sharing again. A success returns `published` with path, nodeId and revision. Check the saved file with `files/stat` before marking it sent.

On a lost answer, read the cloud again. A duplicate completion cannot publish twice. A refused save leaves the old file in place. Start again from a fresh read when safe. Unpublished stages expire after 24 hours. Old direct links can still accept bytes. Stop older clients and check unresolved uploads before resuming. Never delete a pending file by name to make space for a retry.

## Upload (`files/upload-urls`)

Upload files of any type through signed URLs. On a PC, the helper CLI in [setup](setup.md) does these steps for local files and folders.

- Send `{ files: [{ path, contentType, size, expectedParentNodeId? }], overwrite?, skipProcessing? }` for up to 20 files. This direct route rejects `unsharedOnly: true`.
- `expectedParentNodeId` works like in `write`, but one wrong folder refuses the whole request: no file is made, and `path` names the file. The request makes the files, before you send the bytes. So when somebody renames the folder after it, the file goes along, and your PUT still fills it there.
- Use the returned signed PUT URL and its required headers to send each complete file. Do not send the API key to that URL.
- Wait for list status `ready`; API acceptance is not proof that the bytes arrived.
- Uploads need a plan that supports them and available storage. Replacing a path changes its node ID. Editable text uploads convert unless processing is skipped.
- A signed PUT may remain usable until it expires after the key is revoked, so do not keep or share it.

## Download URLs (`files/download-urls`)

For a whole folder, use the [resumable download command](download.md).

Get temporary download links by node ID.

- Send `{ fileNodeIds, expiresInSeconds?, download?, savedOnly?, includeRevision? }`. Send at most 20 IDs to avoid clipping.
- With `savedOnly: true` and list access, an API key gets `savedLocation: { path, inPrivateSpace }` from the same read as the saved asset. Sync 1.16.0 needs a server that returns this field. Both modes list again if the path changed and stop if the same path changed between General and a private space. One-way sync can still read a private space selected from the start. A move after the server selected the bytes may appear on the next sync.
- For two-way sync use a personal key with list, download and write access. Set `savedOnly` and `includeRevision` to true. Keep `revision` and `revisionPath` together with the downloaded copy. A move can change the path after listing. If either field is missing, keep the file out of automatic deletes.
- Success: `items`, `errors`, and `truncated`. Each item has its authorized URL and file facts. Maximum URL life is 900 seconds. `download: true` asks for attachment download.
- Without `savedOnly`, the server first saves text that somebody is typing, and that makes a new version. `savedOnly: true` gives the last saved bytes and changes nothing. Use it for a copy that you refresh often.
- `contentVersion` of an item is the version of exactly the bytes behind its URL, the same value as in `list`.
- Check every per-ID error. A locked file or folder says `Permission denied`. An item in the Trash, a missing or `pending` file, and a folder say `Not found`.
- URLs are temporary credentials. Do not publish or log them. Files scope checks remain separate from AI transcript access.

## Read-only flag (`files/read-only/get`, `files/read-only/set`)

The local Read-only flag stops normal changes to one item.

- `files/read-only/get` takes `{ nodeId }` or `{ path }` and returns `{ nodeId, readOnly, canEdit }`. It needs `files:read`.
- `files/read-only/set` takes `{ nodeId, readOnly }` or `{ path, readOnly }`, where `readOnly` is a boolean, and returns `{ nodeId }`. Path lookup and the flag write happen together, so a moved item cannot leave a stale target.
- Supply exactly one target. A path starts with `/` and cannot be the workspace root. Bad bodies and paths are 400. A denied path or a name below a locked folder is 403; a missing name in a readable place is 404. ID requests keep 404 for missing or unavailable items.
- CLI: `readonly get <path>`, `readonly set <path>`, and `readonly clear <path>`. Set and clear do not need a separate stat call or `files:list` scope.
- Setting or clearing the flag needs `files:read-only` and current Can edit on the target. A scope alone grants no file access.
- A folder's flag also guards its direct child list, but not content deeper inside. It is separate from sharing.
- Supported machine writes may send explicit `force: true` with `files:read-only` to pass the flag check. CLI `rm --force` sends it for a move to Trash. Force never grants access or clears the flag.

## Public flag (`files/public/set`)

Turn the Public flag of a file on or off. A public image or video file can show inside public link pages.

- Body: `{ nodeId, public }`, where `public` is a boolean. Success: `{ nodeId, public }`.
- It needs `files:publish` and a personal key. Only files have the flag; a folder gets 400. It never opens the file by ID.
- Both On and Off need edit permission on the file, and On also needs read. A scope alone is insufficient.
- A move into another space turns the flag off. A copy starts off.
- Repeating the current value changes nothing.
- Errors: 400: bad body, or a folder. 401: the key or its membership is unavailable. 404: missing, in Trash, or not editable by the key's user, or not readable for On. 409 (turning on only): the item is being moved, or an access change of the item or a folder above is still running; retry later. 429: too many Sharing changes; wait `retryAfterMs`. 403: other refusals.
- There is no public API to turn "Anyone with the link" share links on or off or retrieve their link tokens. That is separate from `public/set`.

## Names and limits

- Names have at most 255 characters; new paths have at most 1,024. One action can add at most 32 new folders per path. Upload batches also limit distinct folder prefixes to 64. Split requests or use a nearer existing folder when a limit refuses a path.
- Conventional names such as `AGENTS.md` and `SKILL.md` are normalized at creation. Reads keep exact saved paths.

## Plugin writes

Plugin conditional writes, folder access, and sealed uploads have extra fields and retry rules. Read [plugin runtime](plugin-runtime.md) before using them.
