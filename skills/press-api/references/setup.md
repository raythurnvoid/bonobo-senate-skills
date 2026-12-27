# PC setup and the helper script

This guide is for a terminal on a PC. Inside the app, use the hidden grants in [auth](auth.md) instead. The helper script there has no key and does not apply.

The helper is [api.mjs](../scripts/api.mjs). It needs Node 22 or newer and has no dependencies. Run it by its path inside this skill folder, for example `node <skill folder>/scripts/api.mjs status`.

Run `help` to list every command. `--help` after any command prints the same list.

Progress goes to stderr. Folder downloads print one JSON result on stdout. Exit codes: 0 ok, 1 the API refused something or a copy was incomplete, 2 usage error, 3 cannot reach the API or lost its answer, 4 no API key is set up. See [folder downloads](download.md) to start, inspect, or resume a copy.

## 1. Check for a key

Run `status` first. It prints where the key came from, the API origin, and the result of `/api/v1/auth/verify` (organization and workspace names and IDs, scopes). It never prints the key. It also reads the public skill index at `<origin>/.well-known/agent-skills/index.json`, without the key, and prints the press-api version that API serves as `servedVersion` (`null` when it cannot read it). When the versions differ, `status` reports both on stderr. It suggests a local update only when the API serves a newer version. The index lists a zip of the skill and its sha256 digest.

- Exit 0: the key works. Check that its scopes cover the task, then go on.
- Exit 4: no key is set up. Go to step 2.
- Exit 1 with `HTTP 401`: the key does not work, for example because it was revoked. Go to step 2 for a new key. Any other exit 1 (a 429 or a server error) passes with time.
- Exit 3: the API cannot be reached. The key may be fine, so do not ask for a new one. Check the network and the sandbox note in step 3.
- No exit code: the script did not start. For example `node` is not found, the run says "Access is denied", or the key file cannot be read. The agent's sandbox blocks the script, so this says nothing about the key. Tell the user to give the session full access, or to allow Node, the network, and the `~/.config/bonobo-senate` folder. Do not work around it.

The script reads `T3_API_KEY` and `T3_API_ORIGIN` when `T3_API_KEY` is set. The origin must use `https`, except for a local server. Otherwise it reads `~/.config/bonobo-senate/credentials.json` (or `$XDG_CONFIG_HOME/bonobo-senate/credentials.json`). The key lives there, outside this skill folder, so a skill update cannot delete it and a copy of the skill cannot carry it. Do not print, copy, or move that file. You may read the key into a variable inside the command that uses it, as [upload](upload.md) shows, but only to send a request. Do not open the file to check whether a key exists: `status` is the only check. Never put the key in chat, in a command line, or in a file you write.

## 2. Create a key (the user does this)

Do this only when the user asks for setup. No API route creates a key: only a signed-in user can, on the app's API keys page. Tell the user:

1. Open the workspace in the app, then open **API keys** (`/w/<organization>/<workspace>/api-keys`).
2. Create a personal key (not one bound to a service account) with only the scopes the task needs: `files:list` for `ls`, `stat`, `trash`, and `job`; `files:read` for `read` of text, `edit`, `append`, and `cp`; `files:write` for `write`, `edit`, `append`, `upload`, `mkdir`, `rm`, `restore`, `mv`, and `cp`; `files:download` for `read` of binary files, download URLs, and `cp`. For a script that saves into one folder again and again, see [Files](files.md#save-into-the-same-folder-again-and-again).
3. Copy the key. The page shows it only once.
4. Copy the API origin from the "Use an API key" section of the same page (the `T3_API_ORIGIN` value). It is not the app website address.

A key works in one workspace only. Another workspace needs its own key.

If the user asks you to create the key for them, and you can control their signed-in browser, you may do these steps there. Never print the key or write it to a file: copy it with the page's copy button, pipe the clipboard into `login` (step 3), then clear the clipboard.

## 3. Save the key (the user does this)

The user runs `login` in their own terminal, so the key never passes through the agent:

```sh
node <skill folder>/scripts/api.mjs login --origin <api origin>
```

It asks for the key with a hidden prompt, checks it with `/api/v1/auth/verify`, and saves it only when it works. Where the hidden prompt does not work (Git Bash in mintty, for example), pipe the key from the clipboard instead: `Get-Clipboard | node ... login --origin <api origin>` in PowerShell, `cat /dev/clipboard | node ...` in Git Bash, or `pbpaste | node ...` on macOS.

If you can open a terminal tab that the user types into, you may start the command there and let the user paste. Do not ask the user to send you the key. Run `status` again when the user is done.

In a sandbox with a network allowlist (for example the Claude Code sandbox), the API origin's host must be allowed. `upload` also sends the file bytes to a storage host (a `*.r2.cloudflarestorage.com` name), so allow that host too. When it is blocked, each file fails with `Upload PUT failed: 0 cannot reach <host>: ...` and the file stays `pending`. A later `upload` with `--skip-existing` sends it again. The Codex sandbox blocks the network by default, so the user must turn network access on for the session. If requests fail with exit 3, tell the user. Do not move the key somewhere else to work around it.

## 4. Call a route

```sh
node <skill folder>/scripts/api.mjs call files/list '{"path":"/","cursor":null,"limit":100}'
```

`call <route> [json | -]` sends one POST to a route from the [route index](route-index.md). Use `-` to read the JSON body from stdin, which avoids shell quoting problems. With no body, it sends none (`auth/verify` needs none).

In Windows PowerShell 5.1, do not pass JSON as an argument: it removes the double quotes inside it before the script sees it. Use `--body-file <file>` with a UTF-8 JSON file. A pipe with `-` also works for plain ASCII, but PowerShell 5.1 turns other characters (such as `é`) into `?` in a pipe unless you first run `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`.

- Success: the JSON response goes to stdout. A raw byte response (`files/read`) goes to stdout unchanged, or to a file with `--out <file>`, and its `X-File-*` headers (type, revision, size, next cursor) go to stderr as JSON. Each call reads one page; follow the next cursor until it is absent. Use `--out` in Windows PowerShell 5.1: its `>` turns bytes into text.
- Failure: `HTTP <status>: <message>` and the JSON error body go to stderr, with exit 1. On 429 `rate_limited`, `call` waits `retryAfterMs` and tries again, up to 5 times.

## 5. Upload files and folders

```sh
node <skill folder>/scripts/api.mjs upload ./photos ./notes.md --to /Inbox --dry-run
node <skill folder>/scripts/api.mjs upload ./photos ./notes.md --to /Inbox
```

In Git Bash on Windows, set `MSYS_NO_PATHCONV=1` first. Otherwise Git Bash turns `--to /Inbox` into a Windows path such as `C:/Program Files/Git/Inbox`, and the script refuses it. Then write local paths as `C:/...`, not `/c/...`.

The script does not rename files. The server refuses a name that is not clean, for example one that starts with `_` or has a capital letter. Clean the names first, as [upload](upload.md) step 2 shows. A local folder keeps its own name under `--to`, like `cp -R`: `./photos/a.png` becomes `/Inbox/photos/a.png`. Missing folders are created. A script that runs again and again needs [more care](files.md#save-into-the-same-folder-again-and-again). Run `--dry-run` first: it prints every target path, type, and size, and sends nothing.

Hidden files and folders (names that start with `.`, such as `.git` and `.env`) are skipped; the output counts them in `skippedHidden`. Add `--include-hidden` to send them. Symbolic links are never followed; they are listed in `skipped`.

The script follows the upload steps in [Files](files.md): `upload-urls` in batches of 20, then one PUT per file, tried once more after a network or storage error. It waits and retries when rate limited. A batch that would add more than 64 folders is sent in smaller parts. When the server refuses one file by path (a name clash with `--overwrite fail`, a locked folder), it reports that file and goes on with the rest. A refusal that hits every file (a bad key, a plan without uploads, full storage) stops the run, and every file left is reported with that reason.

The output is `{ uploaded: [{ local, path, nodeId }], skipped, skippedHidden, failed: [{ local, path, message }] }`. Exit 1 means at least one file failed. To resume a stopped upload, run it again with `--skip-existing`: it asks `files/stat` first and sends only the paths that do not exist yet. Empty files are refused, because an upload needs at least 1 byte; use `files/touch` for an empty text file. `--overwrite replace` is the default. `--skip-processing` keeps text files as uploaded bytes instead of editable documents.

An uploaded file is `pending` until the server confirms its bytes. Until then `files/read` answers 404 for it, so a file you just replaced reads as missing for a few seconds. Add `--wait` to wait (up to 10 minutes) until every uploaded file is `ready`; files still not ready are listed in `pending`, with exit 1.

## 6. Look around and organize folders

```sh
node <skill folder>/scripts/api.mjs ls /Inbox --all
node <skill folder>/scripts/api.mjs search "release date" --folder /notes
node <skill folder>/scripts/api.mjs stat /Inbox/a.md /Inbox/old
node <skill folder>/scripts/api.mjs mkdir /Projects/2026/Q1 /Projects/2026/Q2
node <skill folder>/scripts/api.mjs rm /Inbox/old /Inbox/tmp.md --wait
node <skill folder>/scripts/api.mjs readonly get /Inbox/tmp.md
node <skill folder>/scripts/api.mjs readonly set /Inbox/tmp.md
node <skill folder>/scripts/api.mjs readonly clear /Inbox/tmp.md
node <skill folder>/scripts/api.mjs trash --all
node <skill folder>/scripts/api.mjs trash --folder <folder node id>
node <skill folder>/scripts/api.mjs restore /Inbox/old --dry-run
node <skill folder>/scripts/api.mjs restore /Inbox/old --wait
node <skill folder>/scripts/api.mjs mv /Inbox/a.md /Inbox/b.md /Projects/2026/Q1 --wait
node <skill folder>/scripts/api.mjs mv /Projects/2026/Q1/a.md /Projects/2026/Q1/notes.md --wait
node <skill folder>/scripts/api.mjs cp /Projects/2026/Q1 /Backup/2026/Q1 --parents --wait
node <skill folder>/scripts/api.mjs job <job id> --wait
```

- `ls [folder]` lists one page of 100. `--all` follows every page, `--recursive` walks the whole tree, and `--cursor` goes on from a page. A huge folder makes a huge `--all` answer, so page through it instead.
- `stat` answers each path as `found` (with the same details as `ls`), `missing`, or `denied`. Exit 1 when any path is not found. `--expect missing` (or `found`, or `denied`) changes the test: exit 0 when every path has that status, else 1. The JSON is the same.
- Exit 1 can also mean that the API refused the request. Then stdout has no `{ items }` JSON, so a script must check for it, not only the exit code. Without `items`, the paths are not known to be missing:

  ```sh
  out=$(node <skill folder>/scripts/api.mjs stat /Inbox/new.md --expect missing)
  case "$?:$out" in
    0:*) echo "missing" ;;
    1:*'"items"'*) echo "something is there" ;;
    *) echo "stat failed" >&2; exit 1 ;;
  esac
  ```
- `mkdir` works like `mkdir -p`, all or nothing: one refused path makes no folder. `--folder-id` is the `nodeId` of the folder directly above each path, like in `write` (step 7).
- `readonly get|set|clear <path>` reads or changes one item's local flag. Get needs `files:read`. Set and clear need `files:read-only` and current Can edit, with no extra `files:list` scope. A folder flag does not turn its children's flags on.
- `rm` moves files and folders to Trash, like `rm -r`. `restore` or the app Trash brings them back. It refuses a missing or locked path alone and moves the rest to Trash. `--force` explicitly passes Read-only with the `files:read-only` scope, while keeping the flag and all access checks. A big folder goes on in the background: `--wait` waits for the job, and `job <job id> --wait` reads it later. A key bound to a service account deletes only what the account itself may change.
- `restore` brings back each selected item and the items inside it that were moved to Trash with it. A file comes back alone. Other items from that `rm` stay in Trash. An item comes back into the folder it was in when it was deleted. When that folder is still in Trash, the item is refused with `parent_in_trash`: restore the folder first, or select it in the same call when the item went to Trash with it. When an item with the same name is there, it comes back with a new name such as `notes-2.md` (`--on-conflict keep_both`, the default); `--on-conflict skip` leaves it deleted. Only the jobs name these items, so use `--wait` to see them: each job's `renamed` lists every item with its new path, and its `refused` lists the items that stayed deleted. Without `--wait`, read each job later with `job <job id>`. It takes at most 100 paths or nodes per call. If a job stops partway (for example Keep both found no free name), the job's `refused` names a path still in the Trash: fix the reason, then restore that item. Check the other paths you restored too; they may need separate restores. It refuses a path alone when nothing deleted is there, when the path was deleted more than once (find the one you want with `trash`, then use `--node`), or when it is locked. `--wait` waits for every job, and exits 1 when a job fails or leaves an item in the Trash, also with `--on-conflict skip`. It needs `files:write`; `--wait` and `job` need `files:list` too. A key bound to a service account also works and restores only what the account may change.
- `trash` lists the Trash of the workspace root, newest delete first, 100 items per page: `--all` follows every page, and `--cursor` goes on from a page. `--folder <node id>` lists the Trash of one live folder: the items that were in that folder when they were deleted. It lists what the app Trash shows, not the items inside a deleted folder. `--all-deleted` lists every deleted item with its old path; only the organization owner's personal key may use it. It needs `files:list`. A key bound to a service account also works and sees only what the account may open. An account with grants only on folders gets 403 without `--folder` ([files](files.md)).
- `restore --node <node id>:<archive operation id>` picks one item from `trash`, also when several deleted items have one path. Repeat `--node` for more items. Give paths or `--node`, not both.
- `restore --dry-run` says what the restore would do and changes nothing: which items it refuses, and which would come back with a new name. It takes no `--wait` and no `--request-id`. It exits 1 when the restore would refuse an item or leave one in the Trash, like `--wait`. Exit 0 is sure only when `complete` is true and no job has `hasMoreItems: true`, because the preview shows only the first page of each job. `complete: false` means a big delete did not finish in the preview, so its later results are not known.
- `mv` and `cp` work like `mv` and `cp -r`. When the last path is an existing folder, the other paths go inside it. Otherwise there must be one path, and the last path is its new path: that is also how to rename. A new name must be clean, like in uploads ([upload](upload.md) step 2). A last path that ends with `/` must be an existing folder. Another path that ends with `/` must be a folder. The folder above a new path must exist; `--parents` makes it first. They refuse a missing or locked path alone and move or copy the rest. A file already at the destination stops a move (`--on-conflict error`, the default); a copy replaces it by default. `--on-conflict skip` keeps the existing file. `cp` needs a key with `files:read` and `files:download` too. A key bound to a service account moves and copies only what the account itself may read and change. A move never makes an item public. A move into, out of, or between restricted folders needs `files:permissions` because each restricted folder has its own access list. Write access is enough to move into a folder with added people when the restricted area stays the same. An item refused for a scope is listed in the job's `refused`, and the other items go on.

### If a reply to `rm`, `restore`, `mv` or `cp` is lost

Save the request ID printed on stderr. It is separate from the job ID. Use `job <job id> --wait` for each known job. The original reply can miss later failures. With `--parents`, the CLI can create folders before it sends the move or copy.

Retry only while the server still has the request record. Use the same API key, the same arguments and `--request-id <original id>`. If no job started, the server saved no record. Cleanup can start seven days after a job ends and remove details before the job itself.

If the outcome is unclear, history may be gone, or a job or details are missing, stop. Check the current files and Trash first. Compare item IDs. Repeating a command can affect a replacement at the same path.

## 7. Read, write, edit and append text

```sh
node <skill folder>/scripts/api.mjs read /Notes/plan.md --to plan.md
node <skill folder>/scripts/api.mjs write /Notes/plan.md --from plan.md --if-revision <revision>
node <skill folder>/scripts/api.mjs edit /Notes/plan.md --old-file old.txt --new-file new.txt --if-revision <revision>
node <skill folder>/scripts/api.mjs append /Notes/log.md --from line.txt --if-revision <revision>
some-command | node <skill folder>/scripts/api.mjs append /Notes/log.md --from -
```

To change a file without losing someone else's change, follow [change a text file safely](files.md#change-a-text-file-safely).

- `read` gets every page of a saved file, text or binary, and writes the raw bytes to stdout, or to `--to <file>`. With `--to`, it prints `{ path, contentType, revision, size, isLatest }` on stdout when the read is done. Without `--to`, it prints that JSON on stderr, which can also hold other notes. `isLatest: false` means someone is typing and the saved text does not have their change yet.
- `--to` writes a new file next to the target and renames it at the end. A failed read leaves the old file as it was. The target must not be a folder or a link. If another program holds the file open, close it or pick another name.
- In Windows PowerShell, use `--to`: before PowerShell 7.4, `>` turns bytes into text. In every shell, `2>&1` mixes the notes into the bytes.
- If a read without `--to` fails after it wrote some bytes, stderr says the output is incomplete: discard it and run the command again.
- `write` creates the file or replaces its whole text with the text of `--from` (`-` reads stdin). The text must not be empty. With `--if-revision`, the file must exist and still have that revision. To create a file only when it is missing, use `call files/write` with `overwrite: "fail"` ([Files](files.md#change-a-text-file-safely)).
- `--folder-id <node id>` of `write` is the `nodeId` of the folder the file goes into. The write fails when that folder was renamed, moved or deleted, and makes no new folder. Use it in a script that runs again and again: see [Files](files.md#save-into-the-same-folder-again-and-again).
- `edit` replaces the one place in the file that matches the text of `--old-file`. `append` adds the text of `--from` at the end, with no added newline; `-` reads stdin. The rules are in [Files](files.md#edit-and-append-text).
- `write`, `edit` and `append` read the local files as UTF-8 and send them byte for byte, with no BOM removed and no newline added. The server then applies its save rule (LF line endings, no leading BOM). Put the exact text in a file, because shells change quotes, spaces, and line endings in arguments. A file that is not valid UTF-8 is a usage error (exit 2); use `upload` for binary files.
- `--if-revision` takes the `revision` of your last `read`. The change is then refused if the file changed since.
- Success prints `{ path, nodeId, contentType, revision, size, contentChanged, normalizations, usedEditorText }`. When `contentChanged` is true, a note on stderr says why the saved text is not exactly what you sent: read the file to check.
- The commands never send a change twice by themselves; only a 429 waits and tries again. A 409 `file_busy`, `text_not_found` or `text_not_unique` says to read the file and run the command again. Other 409s, such as `file_changed`, print only the server's message: see the recipe for what to do. When the API cannot be reached or its answer is lost (exit 3), the change may be saved anyway: read the file before you run the command again, or an append can happen twice.
- In Git Bash, set `MSYS_NO_PATHCONV=1` first, like for `upload` (step 5). Otherwise Git Bash changes workspace paths such as `/Notes/plan.md`.
- Scopes: `read` needs `files:read` for text or `files:download` for binary files. `write` needs `files:write`. `edit` and `append` need `files:read` and `files:write`.

## 8. Log out

`logout` deletes the saved key file. It does not revoke the key. Tell the user to revoke it on the API keys page too.
