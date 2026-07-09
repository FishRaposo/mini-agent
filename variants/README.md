# welcome-me variants

The assignment describes `welcome-me` two ways that don't quite agree:

- The **example flow** in the email says the agent "should print the required
  header `> Welcome to our agent!`" when asked *"new to this project what
  should i do"* — an onboarding-shaped request.
- The **official registry** ([CommandCodeAI/agent-skills](https://github.com/CommandCodeAI/agent-skills/tree/main/skills/welcome-me))
  ships a `welcome-me` skill whose HARD REQUIREMENTS section demands a
  different header: `> Welcome to our Command Code assignment agent!`, and
  whose scope is a greeting, not onboarding.

The email also says to implement "correctly, not just the example flow" — so
the **registry version is the default** in `.skills/welcome-me/`: when a skill
exists in the registry, its SKILL.md is the source of truth, and the agent's
job is to follow the file, not the paraphrase of it. Nothing about the header
is hardcoded in the agent; swap the file and the behavior follows.

This directory keeps the other interpretation available:

| | Active default (`.skills/welcome-me/`) | Variant (`variants/welcome-me/`) |
|---|---|---|
| Source | Registry, vendored verbatim | Hand-written for the example flow |
| Header | `> Welcome to our Command Code assignment agent!` | `> Welcome to our agent!` |
| Behavior | Short greeting | Greeting + real onboarding: reads README, lists files, suggests a first step |

To activate the flexible variant:

```bash
cp variants/welcome-me/SKILL.md .skills/welcome-me/SKILL.md
```

(PowerShell: `Copy-Item variants/welcome-me/SKILL.md .skills/welcome-me/SKILL.md -Force`)

To restore the registry version, re-download it:

```bash
curl -o .skills/welcome-me/SKILL.md https://raw.githubusercontent.com/CommandCodeAI/agent-skills/main/skills/welcome-me/SKILL.md
```

Only one can be active at a time in practice: mini-agent's discovery
(`src/skills.js`'s `discoverSkills()`) dedupes by the frontmatter `name`
field, and the first directory scanned wins — a second directory also
declaring `name: welcome-me` wouldn't error (frontmatter/directory-name
mismatches are now loaded leniently with just a stderr warning), it would
just be silently shadowed and never seen by the model. That's a confusing
failure mode to leave lying around, which is why this repo keeps only one
live `welcome-me` and swaps the file instead of maintaining two directories.

The two versions also differ in *authoring style*, which ties into the
`--eager` flag: the registry version has a terse description and keeps its
triggers in a body-level "When to Use" section (which only `--eager`
surfaces at matching time), while the variant puts its triggers directly in
the `description` — the spec's intended matching surface — so it matches well
without any flags.

Either variant can also be activated directly and deterministically with
`node index.js "/welcome-me"` — a leading `/skill-name` token that
`parseExplicitActivation()` (`src/agent.js`) matches against the discovered
skill name and injects straight into context, bypassing the model's
description/hint matching (and thus the `--eager` distinction above)
entirely.
