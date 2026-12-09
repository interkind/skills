# Signer-agnostic signing for the flow CLI

Research note, 2026-12-08. The repo had no notes convention, so this file starts `docs/research/`.

What shipped is the signer side, and [docs/signers.md](../signers.md) and `tools/flow/README.md` are the record of it. The signer gets no `display` block. The v1 message proposed below did not ship: it needs the engine to verify it, and that change is on hold, so every request still signs the iv and the data's hash, and the findings about what that text leaves unnamed stay open.

Scope and limits. Current behaviour comes from reading `tools/flow/src`, `tools/flow/README.md` and `skills/flow`. Nothing was run against a network service. Engine behaviour is taken from the README, not from engine source. Every external claim links the page that owns it. Anything I could not confirm on a primary source is marked unverified. Statements marked "analysis" are my reading of the code and were not tested.

## Answer

Keep signing inside the CLI and make the signer a backend the user picks, never the agent. Ship two built-in adapters, Bankr (still the default, still found automatically) and the maintainer env key, plus one external-command adapter that runs a user-pinned absolute path with argv exec, one JSON request on stdin and one JSON response on stdout. Store the choice, the enrolled public key and the allowed engine origins in one user-owned file in the home directory the OS reports. No flag, environment variable, PATH lookup, working directory or project file may name a program. Have the CLI build every byte of a new domain-separated text message (audience, network, purpose, action, target, data hash, validated iv), sign it with EIP-191 `personal_sign`, then recover the key from the returned signature and compare it with the enrolled key before anything is sent. The message format needs an engine change. The rest is CLI-only, and five parts of it (iv validation, an engine allowlist, local verification, timeouts, moving consent off a flag) close gaps that exist today.

## Findings

### 1. How established tools plug in an external signer or credential program

| Tool | Chosen by | Invoked as | Crosses the boundary | Guard against an untrusted choice |
| :- | :- | :- | :- | :- |
| git signing | `gpg.format`, `gpg.program`, `gpg.<format>.program` in any config scope. "Pathname of the program" | Program path. Shell use not stated on the page | Not stated on the page | Git refuses the config of a repo another user owns unless `safe.directory` lists it |
| git credential helper | `credential.helper` in any config scope | "executed by the shell". `!` prefix is a shell snippet, an absolute path runs as is, anything else becomes `git credential-<name>` | Operation (`get`, `store`, `erase`) in argv, `key=value` lines on stdin and stdout | Same repo ownership rule. No allowlist |
| ssh-agent (RFC 9987) | Socket in `SSH_AUTH_SOCK`, or `IdentityAgent` in `~/.ssh/config` | Long-lived process on a Unix socket | Sign request carries key blob, data, flags. Reply carries the signature | Socket for the owner only. Per-key lifetime and confirm constraints. Provider libraries only from an allowlist of paths |
| AWS CLI `credential_process` | Profile in `~/.aws/config` | Command string, quoting rules given, no env expansion, no `~` | JSON on stdout with `"Version": 1`. Non-zero exit is an error | "secure the `config` file". Keep secrets off stderr |
| Kubernetes exec plugin | `users[].user.exec` in kubeconfig | Binary with `args` and `env`. A relative path resolves against the kubeconfig's directory | Request in the `KUBERNETES_EXEC_INFO` env var, `ExecCredential` JSON on stdout, stdin kept for the person | Warning to treat a kubeconfig like a shell script. Allowlist in the user's `kuberc` since v1.35 (beta) |
| Docker credential helper | `credsStore` in `~/.docker/config.json` | `docker-credential-<suffix>` on PATH | Command in argv, payload on stdin | None stated |
| age plugin | Name taken from the recipient or identity string | `age-plugin-NAME` on PATH with `--age-plugin=recipient-v1` or `identity-v1` | Stanzas on stdin and stdout | Name limited to alphanumerics and `-_.+`, no path separators, cwd never searched |
| cosign KMS plugin | Key URI scheme `name://` | `sigstore-kms-name` on PATH, once per method call. argv holds protocol version and JSON args | Data on stdin, JSON on stdout. Exit status ignored, errors go in the JSON | None stated |
| sshd `AuthorizedKeysCommand` | `sshd_config` | Absolute path | Key lines on stdout | "must be owned by root, not writable by group or others and specified by an absolute path" |

Sources: [git gpg config](https://raw.githubusercontent.com/git/git/master/Documentation/config/gpg.adoc), [gitcredentials](https://git-scm.com/docs/gitcredentials), [RFC 9987](https://www.rfc-editor.org/rfc/rfc9987.html), [ssh-agent(1)](https://man.openbsd.org/ssh-agent), [AWS CLI external process](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sourcing-external.html), [Kubernetes client-go credential plugins](https://kubernetes.io/docs/reference/access-authn-authz/authentication/#client-go-credential-plugins), [docker-credential-helpers](https://raw.githubusercontent.com/docker/docker-credential-helpers/master/README.md), [age plugin spec](https://raw.githubusercontent.com/C2SP/C2SP/main/age-plugin.md), [sigstore KMS plugins](https://raw.githubusercontent.com/sigstore/sigstore/main/pkg/signature/kms/cliplugin/README.md), [sshd_config(5)](https://man.openbsd.org/sshd_config).

The warnings these projects publish:

- Git splits config into scopes. "Protected configuration refers to the system, global, and command scopes", and options that run commands on someone else's behalf are honoured only there. `uploadpack.packObjectsHook` is the example: "This is a safety measure against fetching from untrusted repositories." [git-config](https://git-scm.com/docs/git-config), [uploadpack config](https://raw.githubusercontent.com/git/git/master/Documentation/config/uploadpack.adoc)
- CVE-2022-24765. On a shared machine a user could land inside a `.git` directory planted by someone else and "potentially run commands defined by that other user". The fix checks who owns the top-level directory. `safe.directory` adds exceptions and is read only from protected scopes. [Git 2.30.3 release notes](https://raw.githubusercontent.com/git/git/master/Documentation/RelNotes/2.30.3.adoc), [fix commit](https://github.com/git/git/commit/8959555cee7ec045958f9b6dd62e541affb7e7d9), [safe config](https://raw.githubusercontent.com/git/git/master/Documentation/config/safe.adoc)
- AWS on `credential_process`: "This could be a security risk if the command to generate the credentials becomes accessible by non-approved processes or users." It also says a tool must not write secrets to stderr, because the CLI may capture and log it. [AWS CLI external process](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sourcing-external.html)
- Kubernetes: "Only use kubeconfig files from trusted sources. Using a specially-crafted kubeconfig file could result in malicious code execution or file exposure." KEP-541 repeats it and tells users to "only use trusted executables". [kubeconfig docs](https://kubernetes.io/docs/concepts/configuration/organize-cluster-access-kubeconfig/), [KEP-541](https://github.com/kubernetes/enhancements/blob/master/keps/sig-auth/541-external-credential-providers/README.md)
- Kubernetes then added a second, user-level file that limits what a kubeconfig may run. `credentialPluginPolicy` is `AllowAll`, `DenyAll` or `Allowlist`. Matching does not resolve symlinks, and a missing or empty allowlist is a configuration error so a typo can't silently allow everything. [kuberc](https://kubernetes.io/docs/reference/kubectl/kuberc/)
- SSH agent: "it is critically important that the agent only be exposed to its owner and their authorised delegates." A key can carry a lifetime and a confirm constraint, which "requests that the agent require explicit user confirmation for each private key operation". The agent loads provider libraries only from `-P` paths, default `/usr/lib/*,/usr/local/lib/*`. [RFC 9987](https://www.rfc-editor.org/rfc/rfc9987.html), [ssh-agent(1)](https://man.openbsd.org/ssh-agent), [ssh-add(1)](https://man.openbsd.org/ssh-add)
- `~/.ssh/config` "must have strict permissions: read/write for the user, and not writable by others." [ssh_config(5)](https://man.openbsd.org/ssh_config)
- SSH file signatures show domain separation for a general-purpose key. The signed blob starts with the fixed bytes `SSHSIG` so a signature "can never be confused with any message signed during SSH user or host authentication", and a namespace string "prevents cross-protocol attacks caused by signatures intended for one intended domain being accepted in another." [PROTOCOL.sshsig](https://raw.githubusercontent.com/openssh/openssh-portable/master/PROTOCOL.sshsig)
- PKCS#11 providers are shared libraries loaded into the caller, which is why ssh-agent allowlists their paths. I did not read the PKCS#11 spec itself. [ssh-agent(1)](https://man.openbsd.org/ssh-agent)

The common contract. The user names the program in a file only they can write. The stricter tools require an absolute path and check ownership and mode. The request goes in on stdin, argv or one env var, and a versioned JSON or line format comes back on stdout. Stdin is kept free when a person may need to answer. Timeouts are mostly left to the caller, and none of the pages above sets one.

Where an agent host differs (analysis). Every tool above trusts its own command line and environment. Git even counts the command scope as protected. An agent composes its command lines from context that may hold injected text, and its environment can come from the project. Claude Code applies a project's `env` block from `.claude/settings.json` even when only a parent folder was trusted, and in `-p` runs of a folder never trusted. So for this CLI, argv and env are untrusted inputs and only a user-owned file outside the project counts as protected. [Claude Code permissions](https://code.claude.com/docs/en/permissions)

### 2. Ethereum signing standards

- EIP-191 defines `0x19 <1 byte version> <version specific data> <data to sign>`. Version `0x45` is `personal_sign`, with the prefix `"\x19Ethereum Signed Message:\n" + len(message)`. Version `0x00` binds to a validator address and `0x01` is EIP-712. The leading `0x19` means signed data "can never be an Ethereum transaction". Nothing in `0x45` names an application, a chain or a server. [EIP-191](https://eips.ethereum.org/EIPS/eip-191)
- EIP-712 signs `"\x19\x01" ‖ domainSeparator ‖ hashStruct(message)`. The domain has `name`, `version`, `chainId`, `verifyingContract` and `salt`, and a protocol includes only the fields that make sense. It exists because "signed messages are an opaque hex string displayed to the user". Replay handling is left to the application. [EIP-712](https://eips.ethereum.org/EIPS/eip-712)
- EIP-4361 (Sign-In with Ethereum) is a text message under EIP-191. Required fields are domain, address, URI, version, chain id, nonce and issued-at. The nonce is at least 8 alphanumeric characters. The wallet must check the domain against the origin of the request, read from a trusted source such as the browser window. The server checks domain, nonce and times. A headless signer has no browser origin to check, so the wallet-side check does not carry over to a CLI. [EIP-4361](https://eips.ethereum.org/EIPS/eip-4361)
- EIP-1271 exists because "contracts do not possess a private key". Verification is a call to `isValidSignature(hash, signature)` on the contract, and the signature bytes need not be ECDSA. ERC-6492 extends this to wallets not yet deployed, and its verifier runs through an `eth_call`. Neither yields a public key. [EIP-1271](https://eips.ethereum.org/EIPS/eip-1271), [ERC-6492](https://eips.ethereum.org/EIPS/eip-6492)
- EIP-1193 is a JavaScript provider interface, `request({method, params})`. It is "not responsible for private key or account management". Its error codes 4001 (user rejected) and 4100 (unauthorized) are useful names for a signer's refusal. [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193)
- EIP-2 makes transaction signatures with `s > secp256k1n/2` invalid, but the recover precompile "will keep accepting high s-values". So a message signature can exist in two forms unless the client normalises it. [EIP-2](https://eips.ethereum.org/EIPS/eip-2)
- Clef treats callers of its external API as untrusted and its UI channel as trusted. `account_signData` takes a content type (`text/plain`, `text/validator`, `application/clique`), returns a 65-byte signature, and hands out addresses, not public keys. Rules are JavaScript functions that return `Approve` or `Reject` and can read the message. Clef runs a rule file only after the user has attested its hash. [Clef introduction](https://geth.ethereum.org/docs/tools/clef/introduction), [Clef APIs](https://geth.ethereum.org/docs/tools/clef/apis), [Clef rules](https://geth.ethereum.org/docs/tools/clef/rules)
- Web3Signer is a remote signing service that signs "execution layer payloads with secp256k1 keys", with keys in files or an external vault. I did not confirm how its `eth_sign` prefixes messages. [Web3Signer](https://docs.web3signer.consensys.com/)
- viem models a custom signer as `toAccount({address, signMessage, signTransaction, signTypedData})`, where `signMessage` is a "Function to sign a message in EIP-191 format". ethers signs a string as UTF-8 and does not parse it as hex, so `"0x1234"` is six characters. A signer contract has to say which one it means. [viem toAccount](https://viem.sh/docs/accounts/local/toAccount), [ethers Signer](https://docs.ethers.org/v6/api/providers/)
- Hedera accepts ECDSA secp256k1 and Ed25519 keys and recommends ECDSA for new accounts. The EVM address is "the rightmost 20 bytes of the 32-byte Keccak-256 hash of the ECDSA public key". Ed25519 "does not produce an EVM Address from Public Key". The CLI finds and creates accounts by that address, so only secp256k1 keys fit today. [Hedera keys and signatures](https://docs.hedera.com/hedera/core-concepts/keys-and-signatures)
- RFC 9421 (HTTP Message Signatures) is prior art for what to cover in a signed request. It has the derived components `@method`, `@target-uri` and `@authority`, and the parameters `created`, `expires`, `nonce`, `keyid` and `tag`, where `tag` is "An application-specific tag". Its algorithm registry has no EIP-191 entry (unverified), so I use it as a checklist and don't propose adopting the format. [RFC 9421](https://www.rfc-editor.org/rfc/rfc9421.html)

### 3. Signers a user might plug in

| Signer | What it signs | What it returns | Public key | Controls on what gets signed |
| :- | :- | :- | :- | :- |
| Bankr Wallet API | `personal_sign` text, EIP-712 v4, transactions | `signature`, plus `signer` address | Not documented | Per-key flags: Wallet API on, read-only, IP allowlist, allowed recipients. About 10 writes a minute per IP |
| Privy server wallet | `personal_sign` with `utf-8` or `hex` encoding | Hex signature | Not checked | Policies deny by default and can match `message.content` and EIP-712 domain fields |
| Coinbase CDP | EIP-191 message. The server adds the prefix | Hex signature | Not checked | Policies name `signEvmMessage`, `signEvmTypedData`, `signEvmHash`. Message-content criteria unverified |
| Turnkey | Raw payload with a chosen encoding and hash (`KECCAK256`, `SHA256`, `NO_OP`), or EIP-712 | `r`, `s`, `v` | Not checked | Deny by default. Policies read `eth.eip_712.domain.*`. No content field for raw payloads |
| Fireblocks | Typed messages (EIP-191, EIP-712). Raw signing is separate | Not checked | Not checked | Typed messages need a policy rule. Raw signing is "an insecure signing method", off in production by default |
| AWS KMS `ECC_SECG_P256K1` | `ECDSA_SHA_256` over a raw message up to 4096 bytes, or a 32-byte `DIGEST` signed as given | DER. No recovery id. Low-s not stated | `GetPublicKey`, DER SPKI | IAM and key policy. `kms:MessageType` limits the format, nothing limits content |
| Google Cloud KMS `EC_SIGN_SECP256K1_SHA256` | A digest | DER, "lower-S form" only | PEM | IAM. Listed for HSM protection levels, not for software keys |
| Azure Key Vault `ES256K` | A digest. "the service doesn't hash content" | base64url value. Encoding not stated on the page | Key `get` returns the public part | RBAC on `keys/sign` |
| HashiCorp Vault transit | No secp256k1 key type is listed | n/a | n/a | Would need a plugin (unverified) |
| Clef | EIP-191 text via `account_signData` | 65-byte hex | Address only | Attested JavaScript rules that can read the message |
| Keystore v3 file | Local key, AES-128-CTR under scrypt or PBKDF2 | Whatever the wrapper emits | Derived locally | None. The passphrase has to come from somewhere unattended |
| Hardware wallet | `personal_sign`, EIP-712 (unverified) | Not checked | From the device | A person confirms each signature on the device, so hourly sign-in is not unattended. Unverified here, as is what the screen shows for `personal_sign` |
| Apple Secure Enclave | P-256 only: "Works only with NIST P-256 elliptic curve keys" | n/a | n/a | Cannot hold a secp256k1 key |
| Passkeys (WebAuthn) | The spec's example accepts ES256 (P-256), EdDSA and RS256. I found no secp256k1 in the part I read | n/a | n/a | Not usable as the signing key (partly verified) |
| 1Password CLI | Nothing. `op read` and `op run` hand a stored secret to a process | n/a | n/a | Vault access, service accounts |

Sources: [Bankr Wallet API](https://docs.bankr.bot/wallet-api/overview), [Bankr sign](https://docs.bankr.bot/wallet-api/sign), [Bankr CLI](https://docs.bankr.bot/cli), [Privy sign a message](https://docs.privy.io/wallets/using-wallets/ethereum/sign-a-message), [Privy policies](https://docs.privy.io/controls/policies/overview), [CDP sign EIP-191 message](https://docs.cdp.coinbase.com/api-reference/v2/rest-api/evm-accounts/sign-eip-191-message), [CDP policies](https://docs.cdp.coinbase.com/server-wallets/v2/using-the-wallet-api/policies/overview), [Turnkey sign raw payload](https://docs.turnkey.com/api-reference/activities/sign-raw-payload), [Turnkey policy language](https://docs.turnkey.com/concepts/policies/language), [Fireblocks raw signing](https://developers.fireblocks.com/docs/raw-signing), [Fireblocks typed messages](https://developers.fireblocks.com/docs/typed-message-signing), [AWS KMS Sign](https://docs.aws.amazon.com/kms/latest/APIReference/API_Sign.html), [AWS KMS key specs](https://docs.aws.amazon.com/kms/latest/developerguide/symm-asymm-choose-key-spec.html), [AWS KMS GetPublicKey](https://docs.aws.amazon.com/kms/latest/APIReference/API_GetPublicKey.html), [AWS KMS condition keys](https://docs.aws.amazon.com/kms/latest/developerguide/conditions-kms.html), [Google Cloud KMS algorithms](https://docs.cloud.google.com/kms/docs/algorithms), [Google Cloud KMS signatures](https://docs.cloud.google.com/kms/docs/create-validate-signatures), [Azure Key Vault keys](https://learn.microsoft.com/en-us/azure/key-vault/keys/about-keys-details), [Azure sign](https://learn.microsoft.com/en-us/rest/api/keyvault/keys/sign/sign), [Vault transit API](https://developer.hashicorp.com/vault/api-docs/secret/transit), [Web3 Secret Storage](https://ethereum.org/en/developers/docs/data-structures-and-encoding/web3-secret-storage/), [Apple Secure Enclave](https://developer.apple.com/documentation/security/protecting-keys-with-the-secure-enclave), [WebAuthn Level 3](https://www.w3.org/TR/webauthn-3/), [1Password secret references](https://www.1password.dev/cli/secret-references/), [Ledger clear signing](https://developers.ledger.com/docs/clear-signing/overview).

Three things follow from the table.

- Signers split into two groups. Some take text and add the EIP-191 prefix themselves (Bankr, Privy, CDP, Clef). The rest sign 32 bytes and know nothing about Ethereum (the cloud KMSs, Turnkey with `NO_OP`).
- Return formats differ: 65 bytes with `v`, separate `r` and `s`, or DER with no recovery id and no low-s promise. The CLI has to normalise.
- Bankr's CLI has `bankr wallet sign --type personal_sign --message "..."`, but its docs don't describe the output format, so a shell-out adapter can't be specified from the docs alone. [Bankr CLI](https://docs.bankr.bot/cli)

### 4. Agent security guidance

- OWASP LLM01:2025 lists, for prompt injection, "Enforce privilege control and least privilege access", "Require human approval for high-risk actions" and "Segregate and identify external content". [LLM01](https://genai.owasp.org/llmrisk/llm01-prompt-injection/)
- OWASP LLM06:2025 (Excessive Agency) names excessive functionality, permissions and autonomy, and says "Implement authorization in downstream systems rather than relying on an LLM to decide if an action is allowed or not." [LLM06](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/)
- OWASP Top 10 for Agentic Applications 2026. ASI02 asks to treat planner output as untrusted and check each action's arguments against policy before execution. ASI03 warns about cached credentials and asks to "Bind OAuth tokens to a signed intent that includes subject, audience, purpose, and session." I read ASI01 to ASI03 only. [ASI02](https://genai.owasp.org/agentic-applications-2026/asi02-tool-misuse-and-exploitation/), [ASI03](https://genai.owasp.org/agentic-applications-2026/asi03-identity-and-privilege-abuse/)
- MCP security best practices forbid token passthrough: a server "MUST NOT accept any tokens that were not explicitly issued for the MCP server". The reason given is audience. For one-click setup of a local server command, the client must "Show the exact command that will be executed, without truncation" and "Require explicit user approval". Both carry over. A signature should name its audience, and enrolling a signer program should show the full command to a person. [MCP security best practices](https://modelcontextprotocol.io/specification/2025-06-18/basic/security_best_practices)
- The Agent Skills spec has `allowed-tools`, "A space-separated string of tools that are pre-approved to run", marked experimental. It gives no security rules for `scripts/`. [Agent Skills specification](https://agentskills.io/specification)
- Anthropic on skills: "Use Skills only from trusted sources", and "Skills that fetch data from external URLs pose particular risk, as fetched content might contain malicious instructions." [Agent Skills overview](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview)
- Claude Code: `allowed-tools` grants tools "without asking permission once this skill is invoked", and it applies "even in a `-p` run in a folder you've never trusted". Bash rules match the command text with `*` for any text. An allow rule "won't match past an assignment" of an env variable outside a built-in safe set, and every part of a compound command must be allowed. The docs call argument-constraining patterns "fragile". [Claude Code skills](https://code.claude.com/docs/en/skills), [Claude Code permissions](https://code.claude.com/docs/en/permissions)
- Anthropic's sandboxing write-up keeps "sensitive credentials (such as git credentials or signing keys)" outside the sandbox, behind a proxy that checks each operation before it attaches the credential. The external signer plays that proxy's part here. [Claude Code sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing)
- Coinbase AgentKit states its own limit: it "does not gate transfers behind human approval, enforce spend caps, or allowlist destinations", and with a funded wallet injected text "is sufficient" for an onchain transfer. That supports the rejected alternative below. [AgentKit README](https://raw.githubusercontent.com/coinbase/agentkit/main/README.md)
- x402's EVM `exact` scheme shows a narrowly scoped agent signature: an EIP-3009 authorization signed as EIP-712 with `from`, `to`, `value`, `validAfter`, `validBefore` and `nonce`, where the facilitator "cannot modify the amount or destination". [x402 exact EVM scheme](https://raw.githubusercontent.com/coinbase/x402/main/specs/schemes/exact/scheme_exact_evm.md)

### 5. What the current code allows (analysis of `tools/flow/src`, not tested)

1. The iv is signed as received. `signedText` is `iv + sha256hex(...)` and nothing checks the iv's length or characters. Whoever serves `/iv` chooses the start of a `personal_sign` message, with 64 hex characters on the end. A SIWE message may end with a resources list of URIs, so a chosen iv can turn the result into a valid sign-in message for another site.
2. The engine URL comes from `INTERKIND_ENGINE_URL`. A project's `.claude/settings.json` `env` block can set it (section 1). Then a pre-approved `whoami` signs for that server.
3. Nothing signed names the engine. A server in the middle can fetch a real iv, pass it on, and replay the signed login to the real engine within the iv's 10 minutes.
4. The action and the step id are not signed. Whoever relays a signed submit can send the same data to another step, or with another allowed action. `prepare()` puts the verdict in `data.decision` for decisions, which covers that case only if the engine compares the two.
5. `--use-bankr` is parsed on every command, and `whoami *`, `pending *` and the other read commands are pre-approved. So the user's go-ahead for a found Bankr login rests on the agent's instructions, not on a permission prompt.
6. That consent is cached per Bankr API key, not per engine.
7. Read commands sign. `whoami` can create the Hedera account and signs in, about once an hour.
8. The CLI never checks a returned signature. A wrong one costs an iv and a round trip, and at first use the probe decides the public key with no cross-check.
9. The Bankr `fetch` has no timeout. Node's `fetch` is built on undici, whose documented defaults are 300 seconds for headers and for body. That is longer than the two-minute limit agent tools put on a command. I did not check which undici version the supported Node releases bundle. [undici Client](https://raw.githubusercontent.com/nodejs/undici/main/docs/docs/api/Client.md)

## Recommended design

### Signer contract (external command)

One operation, one process per signature. The CLI runs `execFile(command[0], command.slice(1), {shell: false})`. Node's `execFile` "does not spawn a shell by default", and its docs warn against a shell with unsanitized input. [Node child_process](https://nodejs.org/api/child_process.html)

Request, one JSON object on stdin, then stdin closes:

```json
{
  "interkind_signer": 1,
  "op": "sign",
  "scheme": "eip191",
  "message": "interkind signed request v1\naudience: https://test-os.dovu.earth\n...",
  "digest": "0x<keccak256 of the EIP-191 0x45 envelope of message>",
  "signed": {
    "audience": "https://test-os.dovu.earth",
    "network": "hedera-testnet",
    "purpose": "step",
    "action": "approved",
    "target": "POST /api/v1/workflow-block-instances/8123",
    "data_sha256": "<64 hex>",
    "iv": "<validated iv>"
  },
  "data": {"decision": "approved", "message": "Meets the spec."},
  "display": {"run": "...", "workflow": "...", "step": "..."},
  "key": {"public_key": "04...", "address": "0x..."}
}
```

- `message` is ASCII text. The signer signs its bytes under EIP-191 version `0x45` and must not read it as hex.
- `signed` holds the fields the message was built from, and `data` is the object whose RFC 8785 form hashes to `data_sha256`. A signer that wants to check can rebuild `message` from `signed`, rehash `data`, and compare `audience` with its own allowlist. A signer that only wants to sign can ignore everything but `message`.
- `digest` is a convenience. A signer for a digest-only key should compute it from `message` itself.
- `display` is not signed and other parties wrote it. It is for a human prompt only, shown as untrusted text.
- `key` is absent during enrolment.

Response, one JSON object on stdout, in one of three forms:

```json
{"interkind_signer": 1, "signature": "0x<65 bytes r||s||v>"}
{"interkind_signer": 1, "r": "0x<32 bytes>", "s": "0x<32 bytes>"}
{"interkind_signer": 1, "der": "0x30..."}
```

`v` may be 0, 1, 27 or 28, or missing. An optional `public_key` is a hint the CLI still verifies. A refusal is `{"interkind_signer": 1, "error": {"code": "denied" | "unavailable" | "rate_limited" | "unsupported", "message": "...", "retry_after": 5}}`.

| Item | Rule |
| :- | :- |
| Exit 0 | stdout holds one JSON object, a signature or an error object |
| Exit 2 | Denied by policy or by a person. The CLI does not retry |
| Any other exit, a signal, bad JSON | Treated as `unavailable`. No retry |
| Retry | Only on `rate_limited`, with the backoff the CLI already uses for 429 |
| Timeout | 30 s per signature by default, up to 90 s in the config. SIGTERM, then SIGKILL after 2 s. 100 s of signing per CLI command in total |
| Sizes | Request up to 128 KB. stdout and stderr capped at 16 KB each through `maxBuffer` |
| stderr | Never passed to the agent. The CLI prints the error `code` and a `message` cut to 200 printable ASCII characters |
| Child environment | Not inherited. Only the `env` map from the config, with a fixed `PATH` |
| Child working directory | The config directory, never the agent's cwd |
| Windows | `execFile` can't launch `.bat` or `.cmd` files, so the command must be an executable or `node` plus a script path |

Public key discovery. Enrolment asks the signer for one signature over a message with `purpose: enroll` and a random local iv, then recovers the key. If the signer returns no `v`, two keys fit. The CLI asks for a second signature over a different message and keeps the key both have in common. No separate "identify" call is needed, and the key a signer claims is never taken on its word.

### Adapters and precedence

Offer both kinds. Built-in adapters cover the default and the tests. The external command covers everything else and keeps cloud SDKs and their credentials out of the bundle.

| Order | Source | Result |
| :- | :- | :- |
| 1 | `~/.interkind/signer.json` exists | Use it. If it fails any check, stop. Never fall through |
| 2 | No file, `INTERKIND_AGENT_PRIVATE_KEY` set | Raw key, as today, for maintainers and tests |
| 3 | No file, a Bankr login found (`BANKR_API_KEY`, or the Bankr CLI's config) | Built-in Bankr adapter, as today, once the user has agreed |
| 4 | Nothing | Stop with setup advice that puts Bankr first |

Someone who already uses Bankr keeps today's path and writes no config. Env variables can still pick between built-in adapters and carry their credentials. They can never name a program.

### Where the choice lives and who may change it

- One file, `<home>/.interkind/signer.json`, with the home directory from `os.userInfo().homedir`. Node says that value "is provided by the operating system", unlike `os.homedir()`, which reads `$HOME` first. `INTERKIND_AGENT_STATE_DIR` keeps moving session state only. [Node os](https://nodejs.org/api/os.html)
- Contents: the adapter or the `command` array, an optional `sha256` of the program, `env`, `timeout_seconds`, the enrolled `public_key` and `address`, and `engines`, the engine and identity-service origins this signer may sign for. The built-in testnet origins are the default.
- Checks on every run, modelled on `ssh_config` and `AuthorizedKeysCommand`. The file and its directory belong to the user, are not symlinks, and are not writable by group or others. `command[0]` is absolute, a regular file, owned by the user or root, and not writable by group or others. If `sha256` is set it must match.
- `INTERKIND_ENGINE_URL` and `INTERKIND_IDENTITY_URL` work only for origins listed in `engines`. With no file, only the built-in origins and loopback hosts work.
- No CLI flag changes the signer, the engine or the consent. The pre-approved patterns end in ` *`, so any flag on a read command is pre-approved too.
- Changing the signer is its own subcommand, which the skill's `allowed-tools` never lists. `signer use bankr` records the go-ahead that `--use-bankr` records today, and the agent's host asks the user before it runs. `signer set -- /abs/path [args]` refuses to run without a terminal on stdin, prints the full command, the program's hash and the recovered address, and waits for a typed yes. `signer show` is read-only.
- What the agent may run without approval stays as it is: `whoami`, `pending`, `show`, `workflows`, `wait`, `ack`. They can cause a sign-in signature with the enrolled signer and nothing else.

Limit to state plainly. A process running as the same OS user with an unrestricted shell can rewrite this file, as it can already read `~/.bankr/config.json`. The design keeps untrusted text, project files and the environment from choosing the program. Stopping a fully hijacked shell takes the host's sandbox.

### Signed message v1

```
interkind signed request v1
audience: https://test-os.dovu.earth
network: hedera-testnet
purpose: step
action: approved
target: POST /api/v1/workflow-block-instances/8123
data-sha256: <64 hex>
iv: <iv>
```

ASCII, LF line ends, fixed order, no trailing newline, signed with `personal_sign`. `purpose` is one of `ensure-account`, `sign-in`, `register`, `step`, `enroll`. The CLI builds every line. It refuses an iv that does not match the engine's documented shape (for example `^[A-Za-z0-9_-]{16,128}$`) and any value with a control character. `audience` is the origin the CLI is talking to.

The engine rebuilds the same text from its configured origin, the route, the body and `X-IV`, then recovers the key. It does not parse text sent by the client, and it must not take `audience` from the `Host` header. A request relayed through another origin then fails at the real engine, and a signature made for interkind fails anywhere else because of the first line. No timestamp is needed. The iv is issued by the server, used once and dead after 10 minutes. The action and target should be signed (finding 5.4).

| | Today: iv + hash | v1 text, `personal_sign` | EIP-712 typed data |
| :- | :- | :- | :- |
| Names the application and server | No | Yes, by text | Yes, in the domain |
| Covers action and target | No | Yes | Yes |
| Server-chosen bytes | The whole prefix | A validated iv only | A validated iv only |
| Readable by a person or a rule | No | Yes | Yes, field by field |
| Works with digest-only keys | Yes | Yes | Yes, with more hashing code in each wrapper |
| Signer-side policy hooks | None | Privy `message.content`, Clef rules | Turnkey and Privy domain fields, Fireblocks typed-message rules |
| Signer contract | One method | One method | A second method |

Recommendation: v1 text as the one required format. Every signer in section 3 can produce it. Add an EIP-712 encoding of the same fields later only if users of policy engines ask for it. Plain SIWE is the wrong fit. It covers sign-in only, and a message that parses as SIWE is exactly what other sites accept.

Rollout without a downgrade path. The engine accepts v1 next to the old format. Then the CLI signs v1 only, with no fallback on failure. Then the engine drops the old format.

### Checks before sending

1. Parse the response into `r` and `s`. Reject anything that is not two 32-byte integers in range.
2. If `s` is above half the curve order, replace it with `n - s` and flip the parity.
3. Recover the public key from the EIP-191 hash of the message the CLI built. With no `v`, try both parities.
4. Require the recovered key to equal the enrolled key. If it doesn't, stop before any request leaves and report `signer returned a signature from another key`.
5. Emit `r || s || v` with `v` as 27 or 28, the form the raw-key signer sends today.
6. At enrolment, require the address derived from the recovered key to equal the address the signer reports, where it reports one (Bankr returns `signer`).

### Signers without `personal_sign`, and contract wallets

- Digest-only keys work, because the EIP-191 envelope is hashing. A small wrapper computes `keccak256("\x19Ethereum Signed Message:\n" + len + message)` and asks the KMS to sign those 32 bytes (AWS `MessageType: DIGEST`). The CLI handles DER, low-s and the missing recovery id.
- A wrapper must compute the digest from `message` and must refuse a bare digest. A key that signs any 32 bytes also signs transaction hashes. Use a key made for interkind that holds no funds, and limit who can call `Sign` on it.
- Contract wallets are out of scope. interkind identifies an agent by the public key a signature recovers to, and Hedera ties the EVM address to that key. EIP-1271 and ERC-6492 signatures recover to nothing, or to an owner key that is not the wallet. Check 6 catches this at enrolment. The CLI should then say "this wallet is a contract account, use the owner key or a dedicated key".
- Ed25519 keys are out of scope until the engine says what `X-Algorithm` values it accepts besides `ecdsa`.

### Setup, from the user's side

- Already logged in to Bankr: the agent asks one question, as today. On yes it runs `signer use bankr`, the host shows one permission prompt, and the CLI prints the wallet address.
- No signer yet: the agent explains that it must sign, recommends Bankr, and gives today's two commands for the user's own terminal. Then the path above.
- Another signer: the user runs `signer set -- /abs/path/to/signer [args]` once in their own terminal, reads the command, hash and address back, and types yes.
- Afterwards nothing changes from today. Hourly sign-in, retries and submits call the enrolled signer with no extra prompt.

### What needs an engine change

| Recommendation | CLI only | Engine change |
| :- | :- | :- |
| Signer contract, config file, checks, `signer` subcommands | Yes | No |
| Engine origin allowlist | Yes | No |
| Validate the iv before signing | Yes, once the engine documents the iv's shape | Document it |
| Verify and normalise signatures locally | Yes | No. Rejecting high-s server-side is optional |
| Timeout on the Bankr request | Yes | No |
| v1 message with audience, purpose, action, target | No | Yes, in the engine and the ensure-account service |
| EIP-712 encoding of the same fields | No | Yes |

## Threat model

| Attack | Today | With this design | Mitigation and what remains |
| :- | :- | :- | :- |
| Injected text tries to change the signer | No program can be chosen. `--use-bankr` rides pre-approved commands, so consent is not enforced. Env variables can swap the identity | Better on consent. No flag or env variable selects a program | `signer` subcommands are never pre-approved and `signer set` needs a terminal. A hijacked unrestricted shell can still rewrite the file: equal to today |
| Injected text tries to get an arbitrary message signed | The agent can't pass text to sign. It chooses `data` and the action of `submit`, which needs approval | Equal | The CLI has no "sign this" command and builds each message from checked fields. An injected agent can still submit bad values to a Run it may sign. "What you may sign" and the host's prompt remain the control |
| Malicious engine URL used as a signing oracle | Open. An env variable or a project `env` block points the CLI at a server that picks the message prefix, and a relayed login works at the real engine | Better | Origin allowlist and iv check are CLI-only. The audience line stops relays once the engine verifies it |
| Key leaks into the agent's context | The CLI reads the Bankr key and never prints it. Bankr's error text is printed | Equal for Bankr. Better for an external signer, where the CLI holds no credential | Signer stderr is dropped and error text is cut and filtered |
| Malicious signer binary on PATH | Not possible. Nothing is executed | Worse in principle. There is now a program to replace | No PATH lookup, absolute path, owner and mode checks, optional hash, fixed child `PATH`. Whoever can write that file could also replace `node` |
| Project-local config | The CLI reads none, but a project `env` block reaches it: engine URL, raw key, Bankr key path, state folder | Better | No project file or cwd is read. Env cannot name a program or an unlisted engine |
| Replay on another service | Nothing in the text names interkind. Usable in practice when the server picks the iv | Better | Fixed first line, audience and network. Needs the engine change |
| Signer returns a signature from another key | The engine rejects it after an iv is spent. The first-use probe trusts whatever key comes back | Better | Local recovery and compare on every signature. Enrolment is still trust on first use, with the address shown to the user |
| Hanging signer | The Bankr request can wait 300 s | Better | 30 s timeout, kill, per-command budget. A signer that always fails still blocks the agent, as a Bankr outage does today |
| Digest-only signer asked to sign a transaction hash | Not possible. Bankr gets text | Worse if a wrapper accepts bare digests | The request always carries `message`, wrappers must hash it themselves, and the key should be dedicated and unfunded |
| Signer told to approve by text in `display` or `data` | Not applicable | New | `display` is labelled unsigned and untrusted. A human-prompt signer should show `signed` first |

## Rejected alternatives

- The agent calls a signing skill or CLI for each signature and pastes the result back. Every signature costs agent turns (hourly sign-in, each submit, each retry). The agent becomes an oracle that signs hex it can't check. Loading a general wallet skill next to untrusted text widens what an injection can reach, to transfers and swaps. Models can corrupt strings when copying.
- Finding a signer by name on PATH (`interkind-signer-*`, as age, cosign and Docker do). PATH is part of the environment, and a project can set it.
- An env variable that names the signer program, as `GIT_SSH_COMMAND` does. Same reason.
- A long-lived local signing daemon on a socket, as ssh-agent and Clef are. The socket path would again come from the environment, and it adds a process to manage. An external command can still talk to such a daemon.
- EIP-1193 or WalletConnect. They assume a wallet app with a person at it, which fails the unattended requirement.

## Open questions and decisions

1. Will the engine and the ensure-account service accept the v1 message, and on what timeline? What is each one's configured origin?
2. What is the iv's exact shape? The CLI can validate it now if the engine documents it.
3. Which `v` values does the engine accept, and does it reject high-s?
4. The README says the engine tries EIP-712 before EIP-191. What typed structure does it expect, and is it worth keeping?
5. Should the Bankr adapter keep reading the Bankr key itself (no extra step, but scanners flag it), or shell out to a pinned `bankr wallet sign` (the script reads no key, but it is slower and the output format is undocumented)?
6. Is the host's permission prompt on `signer use bankr` enough consent, or should every enrolment need a terminal?
7. Should the program hash be required for external signers? It breaks on every signer upgrade.
8. Should `INTERKIND_AGENT_PRIVATE_KEY` stay, be limited to loopback engines, or move behind `signer.json`?
9. Ownership checks are POSIX. What is the rule on Windows?
10. Should reference signer wrappers (AWS KMS, keystore file, Clef) ship in the repo, outside the skill bundle? Who maintains them?
11. Do hosted agents need a root-owned `/etc/interkind/signer.json` that outranks the home file?
12. Are Ed25519 keys and contract wallets out of scope for good, or only for v1?
13. Human-confirm signers need more than 30 s and may not fit the two-minute command limit. Is "unattended signers only" an acceptable rule for now?
