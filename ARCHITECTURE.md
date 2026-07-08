# Architecture

How mini-agent implements the [Agent Skills specification](https://agentskills.io/specification),
module by module. For what the project is and how to run it, see [README.md](README.md).

## The one design decision everything follows from

Skill selection is **model-driven, not keyword-driven**. There is no routing
table, regex, or embedding search deciding which skill handles a prompt.
Instead, the spec's progressive disclosure model is mapped directly onto the
Claude API's tool-use mechanism:

| Spec level | What loads | When | Where in code |
|---|---|---|---|
| 1 — Metadata | `name` + `description` per skill | startup, always | `discoverSkills()` → system prompt |
| 1.5 — Hints *(opt-in, beyond spec)* | "When to Use" section + `compatibility` | startup, with `--eager` | `extractActivationHints()` → system prompt |
| 2 — Instructions | full SKILL.md body | when the model calls `use_skill` | `loadSkillInstructions()` → tool result |
| 3 — Resources | scripts, references, URLs | when instructions call for them | `run_command` / `read_file` / `fetch_url` |

The consequence the assignment grades: an unrelated prompt ("what's the
weather?") never brings a skill body into context, because the body sits
behind a tool call the model has no reason to make.

Level 1.5 exists because the spec's ladder has a gap: level 1 is ~100 tokens
per skill, level 2 can be thousands, and nothing sits between them. (Command
Code's own [Discovery → Activation → Execution pipeline](https://commandcode.ai/docs/skills)
has the identical gap between its first two stages.) Yet
activation accuracy — the model deciding *whether* to climb to level 2 — can
be improved with a fraction of the body: exactly the "When to Use" content
that skill authors write for that decision but that the spec parks one tier
too deep for it to help. `--eager` loads that slice and nothing else. It
stays opt-in because it trades context (~70 tokens/skill) and trust (it
promotes third-party skill text into the system prompt) for recall — a good
trade for a curated skill set, a bad default for arbitrary installed skills.

## Request lifecycle

```
node index.js "new to this project what should i do"
      │
      ▼
index.js          parse flags, discover skills, hand off one turn
      │
      ▼
skills.js         scan .skills/*/SKILL.md, then .agents/skills/*/SKILL.md
                    ├─ parse YAML frontmatter (BOM/CRLF tolerant)
                    ├─ validate per spec (name format, name == dir, description ≤ 1024)
                    ├─ extract activation hints (for --eager)
                    └─ invalid skill → warn to stderr, skip, keep going
      │
      ▼
agent.js          the loop:
                    system prompt = agent identity + skill metadata (level 1/1.5)
                    ┌─────────────────────────────────────────────┐
                    │ stream request to Claude Sonnet             │
                    │   ├─ text deltas → stdout (streaming UX)    │
                    │   └─ stop_reason?                           │
                    │        end_turn  → done, return history     │
                    │        tool_use  → execute ALL tool calls,  │
                    │                    send results back, loop  │
                    └───────────────── (capped at 15 iterations) ─┘
      │
      ▼
tools.js          use_skill    → loadSkillInstructions() (level 2 crossing,
                                 logged as "[skill activated: …]" on stderr)
                  run_command  → execSync, 30s timeout, output truncated at 20k chars
                  read_file    → fs read, truncated
                  fetch_url    → global fetch, truncated
```

Two output streams, deliberately: **stdout carries only the model's answer**
(so `node index.js "…" | head -1` can be grepped for the welcome header);
**stderr carries diagnostics** — skill activations, tool traces, and the
`--verbose` context report.

## Modules

### `index.js` — CLI entry (~60 lines)
Flag parsing (`--verbose`/`-v`, `--eager`), API-key check with a friendly
error, one-shot vs. interactive REPL (history persists across turns in the
REPL). No business logic.

### `src/skills.js` — the spec layer
- `discoverSkills(rootDir)` — level 1. Returns `{ name, description, hints, dir }`
  per skill; never the body. Invalid skills are skipped loudly, not fatally.
  Searches `.skills/` (assignment layout) then `.agents/skills/` (cross-harness
  convention); first definition of a name wins, shadowing is reported. Same
  precedence pattern as Command Code: the host's own folder outranks the
  shared standard location.
- `loadSkillInstructions(skill)` — level 2. Reads and strips frontmatter on
  demand.
- `extractActivationHints(frontmatter, body)` — level 1.5. Pulls the body's
  "When to Use" / "Triggers" section (heading-depth aware, so sibling sections
  don't leak in) plus the `compatibility` field; excludes provenance fields
  (license/author/version) which carry no matching signal; capped at 600 chars.
- Robustness details that matter on real files: UTF-8 BOM stripped, CRLF
  tolerated, YAML parsed with js-yaml rather than string hacks.

### `src/agent.js` — the loop
- `buildSystemPrompt(skills, { eager })` — renders the skill list and the
  three rules the model follows (match → load → obey exactly; no match → no
  load; one skill at a time).
- `runTurn(prompt, history, skills, { verbose, eager })` — streams one turn to
  completion. All tool calls in a response are executed and returned in a
  single user message (matching `tool_use_id`s); a throwing tool becomes an
  `is_error` tool result rather than a crash; a runaway model is stopped by
  `MAX_ITERATIONS`.
- `setClient(fake)` — test seam; production code lazily constructs the real
  SDK client so `index.js` can fail with a friendly message when the key is
  missing.
- Model: `claude-sonnet-5` (assignment requires Sonnet), overridable via
  `ANTHROPIC_MODEL`.

### `src/tools.js` — definitions + executors
`buildTools(skills)` gives the model its tool schemas — `use_skill`'s `name`
parameter is an enum of the discovered skill names, so the model cannot
hallucinate a skill. `executeTool()` is the single dispatch point; every
executor returns a string (truncated to 20k chars) and reports failures as
text so the model can react.

## Error handling philosophy

The loop should degrade, never die, mid-conversation:

| Failure | Behavior |
|---|---|
| Invalid SKILL.md | skipped at discovery with a stderr warning |
| Unknown skill name in `use_skill` | error string returned to the model |
| Shell command fails / times out | `Command failed: …` + captured output, model decides what next |
| Tool executor throws | `is_error: true` tool result, loop continues |
| Model loops on tools | hard cap at 15 iterations |
| Missing API key | friendly startup error, exit 1 (before any SDK construction) |

## Testing strategy

`npm test` — 41 tests, all offline, no API key. Node's built-in runner
(`node:test`), fixtures in per-test temp dirs, nothing global.

| Suite | What it proves | How |
|---|---|---|
| `test/skills.test.js` | spec conformance: frontmatter validation rules, lazy body loading, BOM/CRLF tolerance, hint extraction boundaries | real files in temp `.skills/` trees |
| `test/agent.test.js` | the graded behavior: metadata-only system prompt, body enters context only after `use_skill`, multi-tool dispatch, `is_error` flow, iteration cap, history preservation | fake SDK client (`test/helpers.js`) that replays scripted responses and records every request, so tests assert on *what actually entered context* |
| `test/tools.test.js` | tool schemas (enum of skill names, `use_skill` omitted with zero skills) and every executor including failure, empty-output, and truncation paths | real `node -e` subprocesses; `fetch` stubbed |

The mock lives at the SDK-client boundary (`messages.stream()` →
`.on("text")` / `.finalMessage()`): everything on our side of that line —
prompt construction, the loop, tool dispatch, history — runs for real. What
mocking cannot prove is a specific model's judgment (that Sonnet actually
picks welcome-me for "new to this project…"). I don't hold Anthropic API
credits, so I supplemented the mocked suite with a live smoke test against
Google Gemini's free tier — a throwaway script, not part of this repo, that
imports the real `discoverSkills` / `buildSystemPrompt` / `buildTools` /
`executeTool` unmodified and swaps only the HTTP backend. It confirmed the
harness mechanics work correctly with a real tool-calling model in the loop,
but Gemini's matching judgment is a stand-in for Sonnet's, not a substitute —
see SUBMISSION.md for the full, honest account of what was and wasn't
verified against the real Claude API.

## Extending

**Add a skill:** drop a spec-valid folder in `.skills/` — no code changes.
**Add a tool:** one schema entry in `buildTools()`, one case in `executeTool()`.
**Swap the welcome-me variant:** see [variants/README.md](variants/README.md).
