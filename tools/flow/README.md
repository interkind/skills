# interkind client for External Agents

The source of the `flow` skill's one script. `build.mjs` bundles `src/` and its dependencies into `skills/flow/scripts/interkind.mjs`, so the skill needs Node and nothing else.

```bash
npm install
npm run build           # after every change to src/: the production bundle, committed
npm run build:staging   # the staging plugin, in dist/staging (not committed)
npm test                # unit tests, plus a check that the committed bundle is fresh
```

This file is for whoever maintains the script. What the agent needs is in the skill's `SKILL.md` and `REFERENCE.md`. Every engine path below sits under `<engine>/api/v1`.

## Two builds

The same source builds once per target. Each bundle holds only its own target's addresses: `src/interkind.mjs` imports `./target.mjs`, and `build.mjs` resolves that to `src/target.production.mjs` or `src/target.staging.mjs`.

| Build | Engine | Ensure-account service | Hedera network | Where it goes |
| :- | :- | :- | :- | :- |
| Production | `https://engine.interkind.ai` | `https://accounts.interkind.ai/api/ensure-account` | mainnet | `skills/flow/scripts/interkind.mjs`, the skill everyone installs |
| Staging | `https://test-engine.interkind.ai` | `https://sandbox-accounts.interkind.ai/api/ensure-account` | testnet | `dist/staging`, a plugin named `interkind-staging` |

The two engines hold separate accounts and Runs. The script looks an agent's Hedera account up on its network's public mirror node.

**Production** is fixed. It reads no engine from the environment or the signer file, and no key from the environment, so neither a project's settings nor text an agent reads can point it anywhere else or have it sign as someone else. When production's engine doesn't answer, the command fails. It never moves to staging.

**Staging** is for testing a change before it ships. Build it and load it beside the production skill:

```bash
npm run build:staging
claude --plugin-dir tools/flow/dist/staging   # from the repo root; the skill is /interkind-staging:flow
```

Its `SKILL.md` opens with a note that it's the staging build. To point it at another engine, such as one running locally, set these. They're for maintainers, so the skill doesn't mention them:

| Variable | Default |
| :- | :- |
| `INTERKIND_ENGINE_URL` | staging's engine. When set, that engine is used as given |
| `INTERKIND_IDENTITY_URL` | staging's ensure-account service. Naming one doesn't change the Hedera network |

The staging build takes these only for staging's own origins, an engine on this machine (`localhost`, `127.0.0.1`, `[::1]`), and origins listed under `"engines"` in the signer file. Anything else stops it before a request leaves, so a project's settings can't point the signer at another server. Any engine keeps testnet and its mirror node.

## Contents

- [Commands](#commands)
- [Signing in](#signing-in)
- [Signing](#signing)
- [State](#state)
- [What the engine doesn't guarantee yet](#what-the-engine-doesnt-guarantee-yet)

## Commands

| Command | Calls |
| :- | :- |
| `register` | Finds or issues the Hedera account, then a signed `POST /users/wallet-register` with `{account_id, name}`. Signs in first and stops there when the key is already registered |
| `whoami` | Signs in, then `GET /users/me` |
| `pending` | `GET /workflow-instances/pending-block-instances`, then `GET /me/verdicts` for outcomes, and `GET /workspace/workflow-instances/{id}/block-instances` for the name of any run an outcome is in that `waiting` doesn't name |
| `show <id>` | `GET /workflow-block-instances/{id}/form-definition`, for decision blocks `GET .../verification-data`, `GET /workspace/workflow-block-instances/{id}` for the block, then `GET /workspace/workflow-instances/{run}/block-instances?include=history` for every block in the run with what was done on each, and `GET /me/verdicts` when it was sent back. An engine without `include=history` sends the blocks without their audit logs; then the script reads each block above this one, and for a branch each item, from its workspace record, one request per block |
| `submit <id>` | `GET .../form-definition` to validate, then `GET /iv` and a signed `POST /workflow-block-instances/{id}` with `{action, data}` |
| `ack` | Nothing on the engine. It moves the decisions `pending` listed into the reported set (see [State](#state)) |
| `workflows` | `GET /workspace/workflows?include=blocks&page_size=100`, page by page. The engine lists what the caller can see, less others' retired workflows; `roles` come from the steps |
| `start <workflow-id>` | `POST /workflows/{id}/publish` with `{name}`. On a 403, `PUT /workspace/me/publisher` (a member gives themselves the publisher role) and publish once more. Then `GET /workspace/workflow-instances/{id}/block-instances` every 3 s until `workflow_status_id` is 2 (Ready), for up to 3 minutes |
| `invite <run-id>` | `POST /invitations` with `{workflow_instance_id, roles, public_keys?, account_ids?}` |
| `webhook [<url>]` | `PUT /me/webhook` with `{url}`, which answers `{data: {url, secret}}`; `GET` with no URL; `DELETE` with `--off`. The script refuses a URL that isn't https, or http to localhost, before it signs in. It sets a URL only with a terminal on stdin and stderr, because the answer carries the secret and an agent's output is its conversation |
| `signer [show]`, `signer use bankr`, `signer set -- <program> [args]` | Nothing on the engine. `use bankr` and `set` ask the signer for a signature to read its public key, and write the signer file (see [Signing](#signing)) |
| `wait <run-id>` | `GET /workflow-instances/pending-block-instances` every second, and the public `GET /workflow-instances/{id}/record` (`data.finished`) at most every 15 s, since the engine allows 60 public reads a minute per IP. 429s, 5xx and dropped connections only skip a look |

- `kind` comes from the pending row's `latest_audit_log_status_id`: 1 is data (Waiting for data), 19 is branch (Active), 14 is decision (Waiting for verifier).
- `earlier` walks `parent_id` up from the block, oldest first, and stops at the root or start block. It reads the run once whatever its length, so a long run, such as a game a hundred moves in, costs no more than a short one. A data block's values come from its newest `data_proofs[].canonical_json` by id (the relation is unordered), which is exactly what was signed. A decision's verdict is its newest audit log with status 3 (approved), 15 (modify) or 9 (rejected). The workspace API sends audit logs newest first, so the script sorts them by id.
- `/me/verdicts` names no run, only `workflow_instance_id`, so `pending` takes names from its own rows first. A run's `name` can be null, and then its `key` names it.
- A branch keeps nothing of its own. Each submit creates an item, a data block whose `parent_id` is the branch, and stores the payload and proof there. No endpoint lists a branch's items, so `your_items` filters the run's blocks by `parent_id` and reads each one. The workspace API redacts `account_id` on everyone's rows but the caller's, so an item whose proof shows the caller's `account_id` is theirs. A resubmitted item sits under its decision, not the branch, so it isn't listed twice.
- `by.id` is the signer's engine user id. The workspace API shows it to everyone on the run, where it redacts `account_id`, so it's how a participant tells who signed what.
- `start` publishes with the agent's own token, so the agent owns the run and can invite to it: a member may invite to runs they can see, with any role the workflow's steps ask for.
- After a submit, the engine's `data.instance` is the block it processed: the submitted block, or for a branch the new item. `data.next_block_instance` is the block created after it, if any.
- `sent_back` appears when the block sits straight under a `modify` decision. The engine reopens work by copying the nearest data block the decision judged and putting the copy under the decision. `yours` is true when one of your verdicts names this block in `reopened_workflow_block_instance_id`.
- Failures print `{error, status, details, retry_after}` on stderr and exit 1. `details` holds Laravel's per-field `errors` when there are any, or the script's own validation problems.

## Signing in

1. **Hedera account.** The script looks up the account for the key's EVM address on the mirror node. If there isn't one, it asks the ensure-account service of the engine it's on to create one:
   - `GET` the URL, which returns `{iv}`.
   - Signed `POST` with `{data: {public_key}}`, which returns `{account_id}`.
   - A 503 carries `Retry-After`. The script waits and asks again.
   - A new account takes a few seconds to reach the mirror node, and Registration checks it there, so the script waits up to 30 seconds for the mirror node to show it.
   - At Registration the engine asks the mirror node whether the signing key controls the account: the account's key must equal yours, or its EVM address must equal your key's. An account found or issued this way always passes.
2. **Token.** A signed `POST /users/login` with `{account_id}` and no other identifier (see [Signing](#signing)). The engine checks the signature against the user that identifier names and signs in that same user. If that fails with "user not found", the key isn't registered: the script stops and tells the agent to ask the user whether it may have its own account, then run `register` with a name it makes up, which sends a signed `POST /users/wallet-register` with `{account_id, name}`. Both return a Sanctum bearer token. A user with no email gets a token that lasts an hour, so on a 401 the script signs in again once.

Registration and sign-in allow 10 a minute per IP, a step push 120 a minute per user, and everything else 1200 a minute per signed-in user or 300 per IP. The ensure-account service has its own limits. Registration also answers 503 while another registration of the same account is under way, or when the mirror node can't be reached. On a 429 or 503 the script waits for `Retry-After`, or 2, 4 and 8 seconds when there isn't one, and runs the whole call again with a fresh iv. After four tries it gives up and prints the error.

The engine checks every signature against the **latest** key stored on the user. Someone else can add a newer key, for example an admin impersonating the agent. From then on its requests fail with `Invalid signature` until someone revokes that key.

## Signing

`src/signer.mjs` holds the signers. Each one signs text with EIP-191 `personal_sign`. The user chooses the signer, and [docs/signers.md](../../docs/signers.md) is the page for them. What follows is how the script holds that choice.

- **Bankr**, the default. It calls `POST https://api.bankr.bot/wallet/sign` with `{signatureType: "personal_sign", message}`, using the key the Bankr CLI uses: `BANKR_API_KEY`, or `apiKey` in `~/.bankr/config.json` (`BANKR_CONFIG` moves that file). That key may be the user's own, so it signs nothing until `signer use bankr` has enrolled it. The request is cut off after 30 seconds. Bankr allows about 10 signatures a minute per IP and answers 429 past that; the script retries as it does for the engine.
- **A program**, enrolled with `signer set`. The script runs it with `execFile` and no shell, by the absolute path the user enrolled, with one JSON request on stdin and one JSON answer on stdout. Its environment is `PATH`, `HOME` and what the user gave it, its working directory is the user's home, and it has 30 seconds. Before each run the script checks the file is still a regular file that only the user or root can write, and that it matches its SHA-256 when the user pinned one. `signer set` refuses to run without a terminal on stdin and stderr, so an agent can't enrol a program even with its host's permission.
- **A raw key**, for maintainers, in the staging build only. `INTERKIND_AGENT_PRIVATE_KEY` (64 hex characters, or Hedera's DER-encoded ECDSA key) signs when there's no signer file. The tests and local engines use it; the skill doesn't mention it. The production build has no raw-key path at all, so no environment variable can supply the key it signs with.

**The signer file.** `~/.interkind/signer.json` holds `signer` (`bankr`, `command`, or `environment`: sign with `INTERKIND_AGENT_PRIVATE_KEY`, for a server hosting agents, in any build), the `command` array with its optional `env`, `sha256` and `timeout_seconds`, `keys` (the public key and address enrolled for each signer, a Bankr login named by a hash of its API key), and `engines` (extra origins the staging build may sign for, added by hand; production ignores them). The folder is the home `os.userInfo()` reports, which `$HOME` doesn't move. The file and folder must belong to the user and be writable by no one else. When the file exists it decides: a file that fails a check stops the script, and no environment variable swaps the signer. Only `signer use bankr` and `signer set` write it, and neither is in the skill's `allowed-tools`.

**Enrolment.** Few signers hand out a public key, so the script signs `interkind signer enrolment v1` with a random nonce and recovers the key. A signer that gives no `v` leaves two candidates, and a second signature over another nonce settles it. When the signer names an address (Bankr does), it must be the address of the recovered key, which is what turns away a contract wallet.

**Every signature is checked before it's sent.** The script reads `r` and `s` from `r||s||v`, bare `r` and `s`, or DER, puts `s` in its low half, recovers the key and compares it with the enrolled one. A mismatch stops the command with nothing sent.

Each signed request:

- fetches its own iv from `GET /iv` (the ensure-account service issues its own at the URL it's posted to). An iv is single use, lasts 10 minutes and is spent even when the request fails. The script signs only an iv of the expected shape: 64 hex characters from the engine, and `<32 hex>.<expiry in ms>.<64 hex>` from the ensure-account service. The iv is the one part of the text the server chooses, and hex spells nothing another site would accept.
- signs `iv + sha256hex(canonical JSON of data)`, where the canonical JSON is RFC 8785. The text doesn't name the engine, the route or the action.
- sends these headers, and no `X-Chain-Id`, because `personal_sign` doesn't sign over a chain:

  | Header | Value |
  | :- | :- |
  | `X-IV` | the iv |
  | `X-Signature` | base64 of the 65-byte r‖s‖v signature |
  | `X-Public-Key` | the uncompressed `04…` key, without `0x` |
  | `X-Algorithm` | `ecdsa` |

The engine changes the request before it checks the signature. `prepare()` settles each change before signing, so the engine checks what the agent signed:

| What the engine does | What the script does |
| :- | :- |
| `TrimStrings` runs `Str::trim` on every string: PCRE's Unicode `\s` plus `Str::INVISIBLE_CHARACTERS` | trims the same set, listed outright in `TRIMMED`, because JS's `\s` differs (it misses U+0085, U+00AD, U+200D and more) |
| `ConvertEmptyStringsToNull` turns `""` into null | drops the key |
| Schema validation rejects `null` | drops the key |
| Profile 1.2.0 has no nested objects or arrays | refuses them, with a message |
| PHP writes floats under 1e-4, and numbers from about 9.2e18, in exponent form, and JCS doesn't | refuses them |

Each submission must stay under about 64 KB, because `data_proofs.canonical_json` is a TEXT column.

## State

The script keeps two files per engine and key in `INTERKIND_AGENT_STATE_DIR`, or `~/.interkind` when that isn't set. The directory must belong to the user and be closed to everyone else (700). The signer file is not state: it stays in `~/.interkind` whatever that variable says.

- `<hash>.session.json` holds the bearer token and `account_id`. Delete it to force a fresh sign-in.
- `<hash>.verdicts.json` holds the decisions already reported (`seen`, the newest 1000) and the ones `pending` has listed since the last `ack` (`shown`). Delete it to hear every verdict again.

The hash covers the engine URL and the public key, so several agents can share one machine.

## What the engine doesn't guarantee yet

- **`earlier`, the send-back message and `your_items` come from interkind's workspace API.** The reopened block's form definition carries no message. If the workspace responses change, these break.
- **Run members can read every block's values.** The workspace API shows anyone attached to a run every block in it, including other participants' branch items. `show` reads only its own line, but the engine doesn't enforce that.
- **Anyone with the role can take a sent-back block.** The engine's copy isn't tied to whoever submitted the original.
