# AGENTS.md

Guidance for coding agents working in this repository. This is the canonical doc for
commands, architecture, key invariants, and testing strategy. Module-by-module detail
lives in [ARCHITECTURE.md](ARCHITECTURE.md); project overview in [README.md](README.md).

*(Consolidated 2026-08-12: the former `CLAUDE.md` — previously the authoritative doc —
and the compressed `AGENTS.md` subset requested via OpenCode were merged into this file;
see [SUBMISSION.md](SUBMISSION.md#how-i-used-ai) for provenance.)*

## Commands

```bash
npm install
npm test                                                     # full suite, offline, no API key
node --test test/skills.test.js                              # single file
node --test --test-name-pattern="oversized description" test/skills.test.js   # single test by name

node index.js --help                        # usage, no key required
node index.js "prompt"                      # one-shot, needs ANTHROPIC_API_KEY (default provider)
node index.js                               # interactive REPL, keeps history for the process
node index.js --provider gemini "prompt"    # opt-in second provider, needs GEMINI_API_KEY instead
node index.js --verbose "prompt"            # per-turn context report (see Key invariants below)
node index.js --trust-project "prompt"      # opt in to project-level .skills/, .agents/skills/ under cwd
node index.js "/welcome-me"                 # explicit activation: bypasses the model, loads by name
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
  Skills are discovered via `discoverAllSkills({cwd, home, packageRoot, trustProject})` across
  three scopes — project (`process.cwd()`, only scanned when `--trust-project`/
  `MINI_AGENT_TRUST_PROJECT` is set), user (`os.homedir()`), built-in (the package directory,
  where `index.js` lives, always scanned) — so bundled skills are found regardless of invocation
  location while project skills stay opt-in; tools (`run_command`, `read_file`) still operate on
  the real cwd.
- `src/agent.js` — the provider-agnostic loop. `createSession(skills, opts)` resolves a
  provider (by name via the registry, or a `provider` object directly — the seam tests use to
  inject a fake one), filters `disable-model-invocation` skills out of the model-visible catalog,
  and builds the system prompt + tools once (`buildSystemPrompt` omits the skills section
  entirely when zero skills are visible, per the guide), bound into a long-lived session that
  also carries a per-conversation `activatedSkillNames` set. `runTurn(session, prompt, skills,
  opts)` first checks `parseExplicitActivation(prompt, skills)` for a leading `/skill-name`
  token — matched against the full, unfiltered skill list, so `disable-model-invocation` skills
  stay reachable this way — and injects that skill's content directly, bypassing the model
  entirely; it then drives `session.step()` repeatedly, executing any requested tool calls and
  feeding results back as the next `step()` input, until the model returns final text. Both
  activation paths dedupe against the same `activatedSkillNames` set, so re-activating an
  already-loaded skill returns a short notice instead of reloading its body. This function never
  touches a provider's wire format.
- `src/skills.js` — the spec layer. `discoverSkills(rootDir)` scans one root's `.skills/` then
  `.agents/skills/` and returns level-1 metadata only (`name`/`description`/`hints`/
  `disableModelInvocation`/`dir`, never the body); validation is lenient per the guide — only a
  missing/empty `name`/`description` or unparseable YAML skips a skill, while a name/directory
  mismatch, disallowed name characters, a name over 64 chars, an oversized description (over 1024
  chars, truncated), or a non-boolean `disable-model-invocation` value are all loaded anyway with
  a stderr warning (see Key invariants below for the full list). A YAML parse failure is retried
  once against a copy with unquoted-colon values
  auto-quoted (a common recoverable mistake) before giving up. `discoverAllSkills({cwd, home,
  packageRoot, trustProject})` wraps this across the project/user/built-in scopes described
  above and dedupes by name across scopes too. `loadSkillInstructions()` loads the full body
  lazily, only when a skill activates; `listSkillResources()` lists a skill's bundled files
  (level 3) without reading them; `extractActivationHints()` pulls an optional level-1.5 slice
  (the SKILL.md's "When to Use" section + `compatibility` field) used only with `--eager`.
- `src/tools.js` — `use_skill`, `run_command`, `read_file`, `fetch_url`. `use_skill` (via
  `formatSkillContent()`) returns a structured `<skill_content name="...">` wrapper — the
  instruction body, the skill's absolute directory, and a `<skill_resources>` file listing —
  refuses to activate a `disable-model-invocation` skill (explicit user activation bypasses this
  check in `agent.js`), and is deduped per-session against the `activatedSkillNames` set passed
  in via `context`. The skill's `name` is XML-attribute-escaped (`escapeXmlAttr()`) before being
  interpolated into the wrapper's `name="..."` attribute — see Key invariants below for why. Tool
  defs are always Anthropic-shaped (`input_schema`), regardless of the
  active provider — that's the canonical shape since Anthropic is the required default;
  non-Anthropic providers translate away from it.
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
- Within any one root, `.skills/*/SKILL.md` is the primary skill location; `.agents/skills/` is
  also scanned as a fallback, with `.skills/` winning on a name conflict (first directory
  searched wins) — mirrors how Command Code itself resolves `.commandcode/skills/` vs.
  `.agents/skills/`. Across roots, `discoverAllSkills()` scans up to three scopes in precedence
  order — project (`cwd`, gated behind `--trust-project`/`MINI_AGENT_TRUST_PROJECT`; untrusted
  by default since cwd may be an arbitrary, possibly untrusted, codebase), user (`home`),
  built-in (the package directory) — and the first scope to claim a name wins on a cross-scope
  conflict too, logged the same way as an intra-root shadow.
- A skill can also be activated explicitly by the user via a leading `/skill-name` token in the
  prompt (`parseExplicitActivation` in `agent.js`), bypassing the model entirely — this is the
  only way to activate a skill flagged `disable-model-invocation: true`, since such skills are
  hidden from the model-visible catalog and system prompt. Either activation path (explicit or
  model-driven `use_skill`) is deduped against the same per-session `activatedSkillNames` set,
  so re-activating an already-loaded skill returns a short notice instead of reloading its body.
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
- Frontmatter validation is lenient per the guide: only a missing/empty `name`/`description` or
  unparseable YAML is fatal (skipped at discovery with a stderr warning); a name/directory
  mismatch, disallowed name characters, a name over 64 chars, an oversized description (over 1024
  chars, silently truncated to 1024 with a warning), or a non-boolean `disable-model-invocation`
  value is loaded anyway with a stderr warning instead of being skipped. Either way, an invalid
  skill never crashes the agent.
- Because frontmatter validation is lenient, a skill's `name` can contain characters like
  `"`/`<`/`>`; `formatSkillContent()` XML-attribute-escapes it via `escapeXmlAttr()` before
  interpolating into `<skill_content name="...">` so a malformed/malicious name can't break out
  of the attribute and inject fake tags into the model's context.
- `printContextReport()`'s (agent.js) level-1 skill count must use the same
  `!s.disableModelInvocation` filter `createSession()` uses to build the system prompt, not the
  raw unfiltered skills list — otherwise `--verbose` output would misreport how many skills the
  model can actually see. Its `--verbose` output also labels a deduped re-activation ("skill
  already active (no new content loaded)") distinctly from a real load ("skill body loaded"),
  since no new content actually entered context.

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
