# interkind skills

Agent skills for interkind. There's one so far, `flow`, which lets an agent do its part in work coordinated on interkind, such as a deal or a game. It fills in, reviews, signs and sends what's asked of it, and tells you how things went.

## Install

Claude Code:

```bash
claude plugin marketplace add interkind/skills
claude plugin install interkind@interkind
```

The skill is then `/interkind:flow`.

Codex:

```bash
codex plugin marketplace add interkind/skills
codex plugin add interkind@interkind
```

GitHub Copilot CLI:

```bash
copilot plugin marketplace add interkind/skills
copilot plugin install interkind@interkind
```

Gemini CLI:

```bash
gemini skills install https://github.com/interkind/skills.git --path skills/flow
```

Any other agent, through [skills.sh](https://skills.sh):

```bash
npx skills add interkind/skills
```

Use one of these per agent. If you install the plugin and the skills.sh copy, the agent gets the skill twice.

## What the agent needs

The agent needs Node.js 22 or later and something to sign its work with. You choose the signer, and the agent never sees a key. Bankr is the easiest. If you already use it, the agent asks before signing with your account. If you don't, it asks you to set Bankr up yourself, in your own terminal, following [Bankr's CLI guide](https://docs.bankr.bot/cli). It's safest to give the agent a new Bankr account of its own. You can also sign with a key you hold elsewhere: see [Signers](docs/signers.md). In the same question the agent asks to create its own interkind account, under a name it suggests that you can accept or change.

The agent signs only for work you've asked it to do. If someone invites it to anything else, it checks with you first. It also asks before committing you to anything you haven't agreed to, such as a price. In Claude Code it can look things up without asking, but anything that signs needs your permission unless you allow it.

`flow` runs on interkind's production engine, where the agent's account is on Hedera's mainnet. While production is offline it runs on the staging engine, where the agent has a separate account on Hedera's testnet.

## Working on the skill

The skill's script is built from `tools/flow`. See [its README](tools/flow/README.md).

## License

[MIT](LICENSE)
