# mini-agent

**A small coding agent CLI that implements the Agent Skills specification.**

Most agent CLIs are frameworks. This one is a readable implementation of the Agent Skills spec: a tool loop, skill loading and a session, in a few hundred lines of Node.

## What you get

- Implements the Agent Skills specification
- Node CLI with a single-command install
- Small enough to read end to end

---
A mini coding agent as a Node.js CLI, powered by Claude Sonnet by default,
implementing the open [Agent Skills specification](https://agentskills.io/specification).
A second provider (Google Gemini) is also supported — see
[Providers](#providers) below and SUBMISSION.md for why.

## Quick start

Run commands from this directory (`mini-agent/`). Skills load from three
scopes — the package's own built-in `.skills/`, your user home directory, and
(opt-in, via `--trust-project`) the current project — see "Where skills are
discovered" below; shell/file tools always use your current working
directory regardless of scope.

```bash
npm install
export ANTHROPIC_API_KEY=sk-ant-...   # Windows PowerShell: $env:ANTHROPIC_API_KEY="sk-ant-..."

## Usage (no API key required)
node index.js --help

## One-shot mode
node index.js "I'm new to this project, what should I do?"

## Interactive mode (REPL, keeps conversation history)
node index.js

## Run the offline test suite (no API key needed)
npm test
```

Example prompts to try:

| Prompt | What happens |
|---|---|
| `"new to this project what should i do"` | Activates **welcome-me** → response starts with `> Welcome to our Command Code assignment agent!` |
| `"create a changelog from the recent commits"` | Activates **changelog-generator** → reads `git log`, writes friendly release notes (run inside a git repo) |
| `"help me organize the files in this folder"` | Activates **file-organizer** → inspects the directory and proposes an organization plan |
| `"what's the weather?"` | No skill matches → no skill is loaded into context, Claude just answers |

The CLI logs `[skill activated: <name>]` to stderr whenever a skill's
instructions are pulled into context, so you can verify the matching behavior.

### Proving progressive disclosure: `--verbose`

Add `--verbose` (or `-v`) to any run to get a per-turn context report showing
exactly what skill content entered the model's context:

```
$ node index.js --verbose "what's the weather?"
...
[context report]
  provider: anthropic
  level 1 — system prompt: 1588 chars (~397 tokens), containing only the name + description of 3 skill(s)
  level 2 — skill bodies loaded into context: none
```

### Experiment: eager activation hints (`--eager`)

The spec's disclosure ladder has a gap between its first two levels: level 1
(name + description, always loaded) is ~100 tokens per skill, while level 2
(the full body, loaded on activation) can be thousands. Nothing sits in
between — yet that's where activation accuracy can be improved *without*
bloating context with full SKILL.md bodies. [Command Code's own
docs](https://commandcode.ai/docs/skills) describe the same two stages
(Discovery loads "only the name, description, and file path"; Activation
reads the full SKILL.md) — `--eager` sits precisely between them, filling
the gap with a "level 1.5": each skill's *activation hints* (its "When to Use" / "Triggers"
section and `compatibility` field, extracted from the SKILL.md it already
parses at discovery) are pre-loaded into the system prompt. Instruction
bodies are still never loaded until activation, and the `--verbose` report
labels the mode honestly:

```
$ node index.js --eager --verbose "what's the weather?"
...
[context report]
  provider: anthropic
  level 1.5 — system prompt: 2432 chars (~608 tokens), containing name + description + activation hints (--eager) of 3 skill(s)
  level 2 — skill bodies loaded into context: none
```

It's off by default on purpose: the description is the spec's intended
matching surface, and when matching misfires the right fix is usually a better
description. Eager hints are for the middle ground — enough skills that terse
descriptions start to collide, few enough that a couple hundred extra tokens
don't matter. Fields with no activation signal (license, author, version) are
never included in the hints.

On an unrelated prompt the report shows zero skill bodies loaded — the
requirement that `welcome-me` must NOT be loaded into context is directly
observable, not just claimed.

### Explicit skill activation: `/skill-name`

Prefix a prompt with a skill's exact name to activate it directly, per the
guide's user-explicit activation pattern — bypassing the model's own
matching entirely:

```bash
node index.js "/welcome-me"
node index.js "/changelog-generator summarize the last 10 commits"
```

The skill's instructions are injected into context immediately — no
`use_skill` tool call, no model judgment about whether it applies. Text
after the skill name, if any, is handed to the model as the request to
fulfill using the skill. A leading `/token` that matches no known skill name
is not an error — it just falls through as an ordinary prompt, so
slash-prefixed input you didn't mean as a skill invocation (a pasted file
path, say) isn't blocked.

This is also the *only* way to activate a skill whose frontmatter sets
`disable-model-invocation: true` — such a skill is hidden from the
model-visible catalog (so the model can never call `use_skill` on it) but
stays reachable by a user who asks for it by name.

Re-activating a skill that's already active in the current session — loaded
either explicitly or via `use_skill` — is deduplicated: instead of reloading
the full body, the CLI substitutes a short notice that its instructions are
already in context.

## How the spec is implemented

The core of the Agent Skills spec is **progressive disclosure** — an agent
should not dump every skill into the model's context. This CLI implements all
three levels:

```
Level 1 (startup)     .skills/*/SKILL.md frontmatter is parsed and validated.
                      Only each skill's name + description (~100 tokens) is
                      placed in the system prompt.

Level 2 (activation)  Claude decides, from the description alone, whether the
                      user's request matches a skill. If so, it calls the
                      use_skill tool, which returns a structured
                      <skill_content name="..."> wrapper — not the bare
                      body — containing the instruction body, an absolute
                      "Skill directory:" line so relative resource paths in
                      the body are unambiguous, and an optional
                      <skill_resources> file listing (level 3, paths only,
                      capped at 50 files) when the skill bundles files. The
                      skill name in that attribute is XML-escaped, since
                      lenient frontmatter validation (below) permits
                      non-conforming names. Unrelated prompts never load any
                      skill body.

Level 3 (resources)   SKILL.md bodies reference scripts/files/URLs by path.
                      The agent reaches them through its run_command,
                      read_file, and fetch_url tools, on demand.
```

Skill matching is **model-driven, not keyword-driven**: there is no regex or
keyword table deciding which skill fires. That is what the spec intends — the
`description` field is written for the model, and the model does the matching.
This is why "I'm new here, where do I start?" activates `welcome-me` even
though it shares no keywords with the example prompt.

Frontmatter validation follows the spec, but leniently, per the
client-implementation guide's guidance to warn and load rather than reject
where the spec violation doesn't block matching:

- `name`: 1-64 chars, lowercase alphanumerics + single hyphens, no
  leading/trailing hyphen, should match the directory name — but a name
  that's too long, badly formatted, or mismatched with its directory is
  loaded anyway (using the frontmatter's `name`, not the directory name)
  with a stderr warning, not rejected
- `description`: required, 1-1024 chars — an over-length description is
  truncated to fit, with a warning, rather than rejected
- Only a missing/empty `name` or `description`, or frontmatter that isn't
  valid YAML, skips a skill outright, logged as a warning, never a crash. A
  common real-world YAML mistake — an unquoted colon inside a description —
  is auto-recovered before falling back to skipping.
- `disable-model-invocation: true` hides a skill from the model-visible
  catalog entirely; it stays reachable via explicit `/skill-name` user
  activation — see below. A present-but-non-boolean value (e.g. a quoted
  `"true"`) also gets a lenient stderr warning rather than a rejection, and
  is treated as `false` (model-invocable) unless the value is exactly `true`

### Where skills are discovered

The spec leaves skill *location* to the host. Within any one root, this
agent searches `.skills/` (the assignment's prescribed layout) first, then
`.agents/skills/` (the emerging cross-harness convention) — first definition
of a name wins, and shadowed duplicates are reported on stderr. This is the
same precedence pattern [Command Code itself uses](https://commandcode.ai/docs/skills):
`.agents/skills/` is picked up automatically with no migration needed, and
the host's own folder (`.commandcode/skills/` there, `.skills/` here) takes
priority on name conflicts — a project can rely on the generic standard while
the host-specific folder always has the final word.

Per the client-implementation guide's recommended scan order, that search
additionally runs across three scopes, in precedence order (first scope to
claim a name wins on a cross-scope conflict too):

1. **project** — `.skills/` / `.agents/skills/` under the current working
   directory. Only scanned when the project is trusted: pass
   `--trust-project` or set `MINI_AGENT_TRUST_PROJECT`. Untrusted by
   default, since cwd may be an arbitrary, possibly untrusted, codebase —
   arbitrary SKILL.md content is effectively arbitrary instructions handed
   to the model.
2. **user** — the same two subfolders under your home directory. Always
   scanned.
3. **built-in** — the three skills that ship with this package (see below).
   Always scanned, regardless of invocation location.

If project-level skills exist on disk but the project isn't trusted, the CLI
logs a one-line notice explaining they weren't loaded and how to opt in,
rather than silently ignoring them.

## Skills included

All three skills are taken verbatim from the
[CommandCodeAI/agent-skills](https://github.com/CommandCodeAI/agent-skills)
registry:

| Skill | What it does |
|---|---|
| [`welcome-me`](https://github.com/CommandCodeAI/agent-skills/tree/main/skills/welcome-me) | Greets newcomers. Hard requirement: response must start with `> Welcome to our Command Code assignment agent!` |
| [`changelog-generator`](https://github.com/CommandCodeAI/agent-skills/tree/main/skills/changelog-generator) | Turns git commit history into user-facing release notes |
| [`file-organizer`](https://github.com/CommandCodeAI/agent-skills/tree/main/skills/file-organizer) | Analyzes a directory and organizes files sensibly |

The assignment's example flow shows a different welcome header
(`> Welcome to our agent!`) than the registry skill requires. The registry
version is active by default — the SKILL.md is the source of truth — but a
flexible onboarding variant matching the example flow ships in
[`variants/`](variants/README.md), swappable with one `cp`. See that README
for the reasoning.

## Providers

The assignment requires a Sonnet-powered CLI, so **Anthropic is the default
and needs zero flags** — `ANTHROPIC_API_KEY` set, `node index.js "prompt"`,
done, same model/env var/flags as a single-provider build would have (two
stderr diagnostic messages now name the active provider — cosmetic, stdout
and behavior are unaffected; see SUBMISSION.md for the precise claim). A
second provider, Google Gemini, is also implemented — opt-in via a flag or
env var:

```bash
node index.js --provider gemini "new to this project what should i do"
## or: MINI_AGENT_PROVIDER=gemini node index.js "..."
```

This exists because I don't hold Anthropic API credits and wanted to verify
the harness against a *real* tool-calling model rather than only a mocked
one — see [SUBMISSION.md](SUBMISSION.md) for the full reasoning, including
why the original "no multi-provider abstraction" scope decision changed and
what that cost/bought in testability. The abstraction is intentionally
thin: `src/providers/index.js` documents the two-method Provider/Session
contract both adapters implement; adding a third provider means writing one
new file and a one-line registry entry, nothing else in the codebase
changes.

## Project structure

```
mini-agent/
├── index.js              # CLI entry: one-shot or interactive REPL
├── src/
│   ├── skills.js         # discovery, frontmatter parsing, spec validation, lazy loading
│   ├── agent.js           # the provider-agnostic agent loop (session-driven tool loop)
│   ├── tools.js           # use_skill, run_command, read_file, fetch_url
│   └── providers/
│       ├── index.js       # Provider/Session contract + registry (default: anthropic)
│       ├── anthropic.js   # required default — wraps @anthropic-ai/sdk
│       └── gemini.js      # opt-in second provider — OpenAI-compat endpoint over fetch
├── test/                  # offline test suite (npm test — no API key needed)
│   └── providers/         # per-adapter translation tests (fake SDK client / fetch)
├── .skills/
│   ├── welcome-me/SKILL.md
│   ├── changelog-generator/SKILL.md
│   └── file-organizer/SKILL.md
└── variants/              # alternate welcome-me interpretation (see its README)
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full design walkthrough:
request lifecycle, module responsibilities, error handling, and how the spec's
disclosure levels map onto the code.

## Testing

```bash
npm test
```

All offline — no API key required. The skills layer is tested
against real fixture files (lenient spec validation rules, the unquoted-colon
YAML recovery, lazy loading, BOM/CRLF tolerance, and multi-scope discovery
across fake project/user/built-in roots); the agent loop runs against a
**fake provider** that records every step, so the tests assert on what
actually entered the model's context — including that a skill body appears
*only after* a `use_skill` call or an explicit `/skill-name` activation, and
that a repeat activation is deduped rather than reloaded; `test/tools.test.js`
covers `use_skill`'s `<skill_content>`/`<skill_resources>` wrapper format and
its XML-attribute escaping of a skill's `name` directly; the tool executors
are tested for real, including failure and truncation paths; both provider
adapters (`test/providers/`) are tested against injected fake SDK clients /
fetch, verifying their wire-format translation. What no offline test can
prove is a specific model's actual matching judgment — see
[SUBMISSION.md](SUBMISSION.md#how-i-verified-this-without-a-paid-anthropic-api-key)
for exactly how that gap was verified, and honestly, without a paid
Anthropic API key.

## Configuration

| Env var | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | — (required for the `anthropic` provider) | Anthropic API key |
| `ANTHROPIC_MODEL` | `claude-sonnet-5` | Override the Anthropic model |
| `GEMINI_API_KEY` | — (required for the `gemini` provider) | Google AI Studio API key |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Override the Gemini model |
| `MINI_AGENT_PROVIDER` | `anthropic` | Which provider to use — same as `--provider` |
| `MINI_AGENT_TRUST_PROJECT` | unset (untrusted) | Load project-level (`cwd`) skills — same as `--trust-project` |

| Flag | Purpose |
|---|---|
| `--help`, `-h` | print usage and exit (no API key required) |
| `--verbose`, `-v` | per-turn context report: what skill content entered context, and which provider |
| `--eager` | pre-load activation hints (level 1.5) into the system prompt |
| `--provider <name>` | `anthropic` (default) or `gemini` — overrides `MINI_AGENT_PROVIDER` |
| `--trust-project` | opt in to loading project-level skills (`.skills/`, `.agents/skills/` under `cwd`) — overrides `MINI_AGENT_TRUST_PROJECT` |
---

Built by [Vinícius Raposo](https://fishraposo.github.io) — more work, and contact for fixed-price engagements.
