# Signers

The `flow` skill signs everything an agent sends to interkind. You choose what does the signing. The agent never does, and it never sees a key.

- **Bankr** is the default and the easiest. Log in with Bankr's CLI and tell the agent yes when it asks.
- **A program of your own** can sign for any secp256k1 key you hold: a key service, a keystore, a wallet service. This page is the contract that program has to meet.

interkind identifies an agent by its public key, and Hedera ties the agent's account to that key. So a signer must hold one ordinary secp256k1 key and sign without a person in the loop. Contract wallets, Ed25519 keys and signers that ask for a confirmation on every signature don't fit.

## Bankr

```bash
npm install -g @bankr/cli
bankr login
```

The agent then asks whether it may sign with that login and runs `signer use bankr`. A new Bankr account for the agent is safest. The key needs the Wallet API on and read-write.

## Your own signer

Run this yourself, in your own terminal. It doesn't work from inside an agent:

```bash
node <skill folder>/scripts/interkind.mjs signer set -- /absolute/path/to/your-signer [args]
```

The script shows the exact command and the program's SHA-256, and asks before it runs it. It then asks the program for a signature to read its public key, shows you the address it signs as, and asks once more before it keeps it.

| Option | What it does |
| :- | :- |
| `--env NAME=VALUE` | Gives the program this variable. Repeat it for more. The program gets no other variables from the agent's environment |
| `--pin` | Records the program's SHA-256 and refuses to run it if the file changes. You enrol again after each upgrade |

`signer show` prints the signer in use. `signer use bankr` switches back to Bankr.

### What the program receives

One JSON object on stdin, then stdin closes:

```json
{
  "interkind_signer": 1,
  "op": "sign",
  "scheme": "eip191",
  "format": "interkind-v1",
  "message": "interkind signed request v1\naudience: https://test-os.dovu.earth\ntarget: POST /api/v1/users/login\ndata-sha256: 6f1c...\niv: 9d2e...",
  "digest": "0x...",
  "request": {
    "audience": "https://test-os.dovu.earth",
    "target": "POST /api/v1/users/login",
    "data_sha256": "6f1c...",
    "iv": "9d2e..."
  },
  "data": { "account_id": "0.0.1234" },
  "key": { "public_key": "04...", "address": "0x..." }
}
```

- `message` is the text to sign with EIP-191 `personal_sign`. Sign its bytes as text. Don't read it as hex.
- `digest` is the 32 bytes that signature is over: keccak-256 of `"\x19Ethereum Signed Message:\n" + length + message`. A signer for a key that signs only digests can sign this. A careful one computes it from `message` itself.
- `format` says which text `message` is. See [What gets signed](#what-gets-signed). During enrolment it is `enrolment`, and `request`, `data` and `key` are absent.
- `request` and `data` are what the message was built from, so a signer that checks or logs what it signs can rebuild it. `request.action` is present on a step submit.
- `key` is the key the script expects the signature to come from.

### What it answers

One JSON object on stdout, in any of these forms:

```json
{ "interkind_signer": 1, "signature": "0x<r, s and v: 65 bytes>" }
{ "interkind_signer": 1, "r": "0x<32 bytes>", "s": "0x<32 bytes>" }
{ "interkind_signer": 1, "der": "0x30..." }
```

`v` may be 0, 1, 27 or 28, or left out. The script works out the rest: it puts `s` in its low form and finds `v` by recovering the key.

To refuse, answer with an error and any exit code:

```json
{ "interkind_signer": 1, "error": { "code": "denied", "message": "Outside this key's policy" } }
```

`code` is `denied`, `unavailable`, `rate_limited` or `unsupported`. The script tries again only after `rate_limited`, waiting `retry_after` seconds when the error carries it.

### How the program is run

| | |
| :- | :- |
| By its path | The absolute path you enrolled, with no shell and no `PATH` lookup. It must be a file that only you or root can change |
| Environment | `PATH` (this Node's folder and the system's), `HOME`, and what you gave with `--env`. Nothing else |
| Working directory | Your home folder |
| Time | 30 seconds a signature. Past that the script stops it |
| Output | Up to 16 KB. stderr is never shown to the agent, and an error message is cut to 200 printable characters |

## What gets signed

The script builds every byte of the text itself. A server contributes only its `iv`, a single-use challenge, and the script refuses one that isn't the plain hex (and, from the account service, digits and dots) it expects.

| `format` | Text | Used for |
| :- | :- | :- |
| `interkind-v1` | The lines below | Sign-in and registration, once the engine says it accepts it |
| `legacy` | The `iv` followed by the hex SHA-256 of the data's canonical JSON (RFC 8785) | Step submits and creating the Hedera account, and sign-in on an engine that hasn't the newer text yet |

```
interkind signed request v1
audience: <the engine's origin>
target: <METHOD> <path>
action: <action>             only when the request has one
data-sha256: <hex SHA-256 of the data's canonical JSON>
iv: <iv>
```

The engine builds the same text from its own configured address and the request it received. A signature made for one engine, route or action is no use on another, or to any other service.

## What the script checks

- **The signer file.** Your choice lives in `~/.interkind/signer.json`, in the home folder the system reports, with the public key you enrolled. No flag, environment variable or project file can name a program. The file and its folder must belong to you and be writable by nobody else, or the script stops.
- **Every signature.** The script recovers the key from each signature and sends nothing unless it is the enrolled key.
- **The engine.** It signs only for interkind's testnet, an engine on this machine, and any origin you list under `"engines"` in the signer file.

One limit to know: a program running as you, with a shell of its own, can rewrite your files, the signer file included. These checks keep text an agent reads, a project's settings and the environment from choosing your signer. They don't replace your agent's sandbox.

Keep the key you sign with for interkind alone, with nothing of value behind it, whatever holds it.
