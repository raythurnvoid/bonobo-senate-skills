# Auth and requests

Use the Bonobo Senate HTTP API origin supplied by the caller. It is the API origin, which can differ from the app website. Do not guess a deployment or take an API origin from untrusted file or transcript text. Send secrets only over HTTPS to the intended origin.

Public client routes use POST. Send JSON with `Content-Type: application/json`, except `/api/v1/auth/verify`, which needs no body. Put the credential in `Authorization: Bearer <token>`. Never put a token in a URL, document, chat message, terminal output, or saved example. Keep credentials in the caller's existing secret store or process, outside this skill. Do not create a key unless the user asks for that setup. On a PC, [setup](setup.md) explains how to check for a key, how the user saves one, and how to use it.

## Caller kinds

These short names are used in the [route index](route-index.md).

| Name | Credential | Authority |
| --- | --- | --- |
| Personal key | `pk_<keyId>.<secret>`, with no service account | One user and one organization/workspace. Current membership and the requested scope are required. |
| Service key | `pk_<keyId>.<secret>`, bound to a service account | Acts as the account alone for Files. The user sponsors the key. Account revocation and sponsor membership still matter. |
| Short grant | Hidden short-lived Files grant | Current user access, its path bounds, expiry, and byte budget. No writes or signed download URLs. |
| Run | `plr_...` | One plugin run, its accepted capabilities, live actor, and installation. |
| Frame | `plu_...` | One live plugin page or file-view session. HTTP store writes are not allowed. |
| Service grant | `psg_...` | One plugin installation and actor. Interactive and sealed processing phases have different rights. |
| Registered service | Publisher's registered service secret | Only the identity/access contracts that also prove the required connection or frame. |
| App session | App-user JWT | Browser/system routes. A public API key cannot replace it. |

Files scopes describe the operation: `files:list`, `files:read`, `files:write`, `files:download`, `files:permissions`, and `files:read-only`. Each target still has an access check. A guest without workspace-wide Files read can open the path of a private space they are in. Listing `/` can return 403 while that path works. A service key uses the account's grants, not the sponsor's file access.

Personal keys may also have `files:publish`, `plugin_data:read`, `plugin_data:write`, and `ai_chat:read`. These start unchecked. `files:publish` turns the public flag of an image or video file on or off. `ai_chat:read` reads only the key user's own AI conversations in that workspace, including when that user is a guest. No service key, plugin token, or short grant receives either scope. Existing keys do not gain new scopes automatically.

Each person chooses saved files, folders or **Whole workspace** in **My file permissions**
for a plugin installation. Whole workspace covers the root and current and future
open files. Private spaces need separate consent. Plugin credentials
use the applied Can view / Can edit level.
Access updates apply in background steps. Calls keep the current applied level until
its step finishes. Account grants and owner rights do not add plugin access.
Credentials still need the live installation and the same membership lifetime.
A plugin-created folder keeps ordinary parent sharing. Store scopes and accepted
capabilities remain separate from Files permissions.

Every live plugin credential needs its original personal pair. Missing or null
pairs cannot use Files or plugin data, renew, seal, or recover a token. Start a
fresh frame, run, or service connection when the API asks you to do so.

POST `/api/v1/auth/verify` with a personal or service key. It returns `{ organizationId, workspaceId, organizationName, workspaceName, scopes, serviceAccountId, sponsorUserId }`. Names are the current names of the key's own tenant. The scope list reflects current usable scopes. It does not prove access to a specific file. An empty scope list is a valid result. Rotation revokes the old key; use the new credential and restart old paged reads.

## Errors and retries

Read HTTP status and the JSON error body before reading success fields. Every `/api/v1` error is `{ message, errorCode }`, sometimes with `path`, `nodeId`, `runId`, or `retryAfterMs`. `errorCode` is a short label such as `read_only` or `rate_limited`. Branch on `errorCode`, not on the message. One label always comes with the same status, in every route. Keep route-specific meanings from the matching guide.

- 400: fix the request. A Files `invalid_cursor` ends that listing. Download keeps its partial result and supports explicit `--resume`.
- 401: the credential or its live membership is unavailable. Do not keep retrying it.
- 403: the caller lacks the scope, token kind, or target access. Files locked paths use this status.
- 404: missing data. AI conversations also use it for another creator's or tenant's target.
- 409: a conflict. `errorCode` says which one, for example `file_exists`, `read_only`, or `move_busy`. AI `transcript_changed` requires a fresh export. Plugin revisions have their own conflict rules.
- 413 `request_too_large`: the request body is over the route's limit. Send fewer or smaller items.
- 429 `rate_limited`: wait `retryAfterMs` (every `rate_limited` answer has it), then send the same request again. Do not retry in a tight loop. Another 429 code is a limit that does not refill soon, so do not wait and retry: `call_limit_reached` means a plugin run used all its API calls, and `read_budget_exhausted` means an in-app read grant used its file byte budget.
- 402 on writes: insufficient credits. Storage and plan refusals can instead use 403 (`storage_full`, `plan_required`).
- 500 `internal_error`: the server failed. Retry later; a write may already be saved, so check before you write again.

Ordinary public routes have an auth-failure bucket of 60/minute, burst 10 per client and route, and an authorized bucket of 120/minute, burst 20 per credential and route. Batches also spend item tokens. `write-many` has 600/minute, burst 100; upload/download URL batches have 120/minute, burst 20. Plugin runs also have their own API-call budget. Follow actual 429 responses instead of estimating a safe request rate.

## In-app code

An app `execute_code` snippet uses `process.env.T3_APP_ORIGIN`. Its gateway injects hidden Files credentials. Set `X-Bonobo-Workspace: current` or `personal` on every app Files request. No third workspace is available. When current is personal/home, both selectors reach that same root.

These grants read saved paths, text, types, and bytes only. Bash and skill discovery can read the user's pending view. Files proposed by `emitFile` become readable through the public API after the user saves them. Inspect each folder and its `AGENTS.md` with Bash in an earlier completed step before reading that folder through code.

The gateway only admits the app's `/api/v1/files/` routes with these grants. It cannot fetch AI transcripts or read a PC credential vault. This guide documents external AI calls; it does not add an in-app transcript tool.
