# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install
npm test                                                     # full suite, offline, no API key
node --test test/skills.test.js                              # single file
node --test --test-name-pattern="lazy" test/skills.test.js   # single test by name

node index.js --help                        # usage, no key required
node index.js "prompt"                      # one-shot, needs ANTHROPIC_API_KEY (default provider)
node index.js                               # interactive REPL, keeps history for the process
node index.js --provider gemini "prompt"    # opt-in second provider, needs GEMINI_API_KEY instead
node index.js --verbose "prompt"            # per-turn context report (see Key invariants below)
```

No lint/typecheck scripts. Node `>=20`, ESM (`"type": "module"`). Dependencies are only
`@anthropic-ai/sdk` and `js-yaml` — the Gemini provider talks to its OpenAI-compatible
endpoint over plain `fetch`, no HTTP client dependency.

## Architecture

A Node CLI implementing the [Agent Skills spec](https://agentskills.io/specification)
(progressive disclosure), powered by Claude Sonnet by default with a second, opt-in provider
(Gemini) also supported.

**Layers, each with a single responsibility — understanding a change usually means reading
across two or three of these, not just one file:**

- `index.js` — CLI entry: flag/env parsing (`parseArgs`, pure and exported specifically so it's
  unit-testable without spawning a subprocess — guarded by an `import.meta.url` check so
  importing it doesn't also run `main()`), the per-provider required-env-var preflight, REPL.
  Skills are discovered relative to the package directory (where `index.js` lives), not
  `process.cwd()`, so the CLI works regardless of invocation location; tools (`run_command`,
  `read_file`) still operate on the real cwd.
- `src/agent.js` — the provider-agnostic loop. `createSession(skills, opts)` resolves a
  provider (by name via the registry, or a `provider` object directly — the seam tests use to
  inject a fake one) and builds the system prompt + tools once, bound into a long-lived session.
  `runTurn(session, prompt, skills, opts)` drives `session.step()` repeatedly: any requested
  tool calls are executed and fed back together as the next `step()` input, until the model
  returns final text. This function never touches a provider's wire format.
- `src/skills.js` — the spec layer. `discoverSkills()` returns level-1 metadata only
  (`name`/`description`/`hints`, never the body); `loadSkillInstructions()` loads the full body
  lazily, only when a skill activates; `extractActivationHints()` pulls an optional level-1.5
  slice (the SKILL.md's "When to Use" section + `compatibility` field) used only with `--eager`.
- `src/tools.js` — `use_skill`, `run_command`, `read_file`, `fetch_url`. Tool defs are always
  Anthropic-shaped (`input_schema`), regardless of the active provider — that's the canonical
  shape since Anthropic is the required default; non-Anthropic providers translate away from it.
- `src/providers/` — the *only* place a specific model's wire format is known. The contract is
  documented at the top of `providers/index.js`: a provider is
  `{ name, requiredEnvVar?, createSession({system, tools}) }`; a session is one method,
  `step(input) -> {text, toolCalls}`. `anthropic.js` (required default, wraps `@anthropic-ai/sdk`,
  streamed) and `gemini.js` (opt-in, `fetch` against Gemini's OpenAI-compatible endpoint, not
  streamed at the HTTP level) both implement it. Adding a third provider needs one new file plus
  one registry entry in `providers/index.js` — `index.js`'s preflight check reads
  `requiredEnvVar` off the resolved provider itself, so nothing else needs updating.

**Key invariants to preserve when touching this code:**

- Skill matching is model-driven, not keyword/regex-based, via the `use_skill` tool. The system
  prompt carries only name+description (plus hints, if `--eager`) per skill; the full SKILL.md
  body enters context *only* after the model calls `use_skill`. This is the entire point of the
  progressive-disclosure design and is asserted directly in `test/agent.test.js` (what actually
  entered a session's `step()` calls), not just claimed.
- `.skills/*/SKILL.md` is the primary skill location; `.agents/skills/` is also scanned as a
  fallback, with `.skills/` winning on a name conflict (first directory searched wins) —
  mirrors how Command Code itself resolves `.commandcode/skills/` vs. `.agents/skills/`.
- Both provider adapters hold conversation history in a closure-scoped array inside
  `createSession()`. A failed `step()` call must roll back whatever it pushed into that array
  before rethrowing — without this, a single transient failure (rate limit, dropped connection)
  on a reused session leaves an orphaned, unanswered message that corrupts every later turn
  (Anthropic's API rejects the resulting broken history outright; Gemini's doesn't, so the
  corruption would otherwise be silent).
- Gemini's tool-result translation marks a failed result with an `[ERROR] ` content prefix
  rather than dropping the signal — OpenAI's `tool` message has no dedicated error field the way
  Anthropic's `tool_result` has `is_error`.
- stdout carries only the model's answer; stderr carries every diagnostic
  (`[skill activated: ...]`, tool traces, the `--verbose` context report). Keep that split.
- Never hardcode the welcome-me header in agent code. `.skills/welcome-me/SKILL.md` (vendored
  verbatim from the CommandCodeAI/agent-skills registry) is the source of truth for its required
  output; a different interpretation lives in `variants/welcome-me/`, swappable by copying the
  file over `.skills/welcome-me/SKILL.md`.
- Invalid skills (bad frontmatter, name/directory mismatch, etc.) are skipped at discovery with
  a stderr warning — never a crash.

## Testing

Fully offline, no network, no API key, ever. The mock boundary is the Session contract itself
(`test/helpers.js`'s `fakeProvider()`), not any one SDK's shape — the same fake stands in for
either real provider, which is why `test/agent.test.js` can assert on the loop's behavior
(progressive-disclosure gating, multi-tool dispatch, error handling, history preservation via
session reuse) without caring which provider is "really" running. Provider-specific wire-format
translation (Anthropic's content blocks vs. Gemini's OpenAI-compatible `tool_calls`,
`input_schema` vs. `parameters`, the rollback-on-failure behavior, the `[ERROR]` marking) is
tested separately and directly in `test/providers/`, against injected fake SDK clients / `fetch`.
Prefer asserting on what actually entered context (system prompt content, the exact sequence of
`step()` calls) over string-matching model prose.
