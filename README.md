# interkind skills

Agent skills for interkind. There's one so far, `flow`, which lets an agent work in interkind Runs. It fills, reviews, signs and submits the steps waiting on its roles, and tells you what happened to its submissions.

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

The agent needs Node.js 22 or later and its own Bankr account, which it signs with. The first time it runs, the skill shows it how to set one up. It will ask you for an email address, the code Bankr sends there, and the name it should register under.

`flow` runs on interkind's testnet.

## Working on the skill

The skill's script is built from `tools/flow`. See [its README](tools/flow/README.md).

## License

[MIT](LICENSE)
