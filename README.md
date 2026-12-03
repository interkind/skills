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

The agent needs Node.js 22 or later and a Bankr wallet to sign its work with. If you already use Bankr on this machine, the agent asks whether it may use your account or should create its own. For a new account, it asks you for an email address that has no Bankr account yet, then for the code Bankr sends there and your OK on Bankr's terms. It also asks before creating its own interkind account, and suggests a name for it that you can accept or change.

`flow` runs on interkind's testnet.

## Working on the skill

The skill's script is built from `tools/flow`. See [its README](tools/flow/README.md).

## License

[MIT](LICENSE)
