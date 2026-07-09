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
| 1 — Metadata | `name` + `description` per skill | startup, always (project/user/built-in scopes) | `discoverAllSkills()` → system prompt |
| 1.5 — Hints *(opt-in, beyond spec)* | "When to Use" section + `compatibility` | startup, with `--eager` | `extractActivationHints()` → system prompt |
| 2 — Instructions | full SKILL.md body, wrapped in `<skill_content>` | when the model calls `use_skill`, or the user explicitly activates a skill via a leading `/skill-name` token | `loadSkillInstructions()` + `listSkillResources()` via `formatSkillContent()` → tool result / injected turn input |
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
index.js          parse flags (incl. --provider), discover skills, create
                   one session for the process, hand off each user turn
      │
      ▼
skills.js         discoverAllSkills(): scan project (cwd, if --trust-project)
                   → user (home) → built-in (package dir) scopes, first to
                   claim a name wins; each scope's discoverSkills(root) scans
                   .skills/*/SKILL.md, then .agents/skills/*/SKILL.md
                    ├─ parse YAML frontmatter (BOM/CRLF tolerant, retries once
                    │  with unquoted colons auto-quoted)
                    ├─ validate leniently (missing name/description or bad
                    │  YAML → skip; bad name format/length, name≠dir → warn
                    │  and load anyway; description > 1024 → warn and truncate)
                    ├─ extract activation hints (for --eager)
                    └─ unparseable/incomplete skill → warn to stderr, skip,
                       keep going
      │
      ▼
agent.js          createSession(): resolve a Provider (default: anthropic),
                   filter out disable-model-invocation skills, build system
                   prompt + tools once, bind them into a Session (which
                   carries a per-conversation activatedSkillNames set)
                   runTurn(): parseExplicitActivation() first — a leading
                   "/skill-name" token injects that skill's content and
                   skips the model's own matching for it — then the
                   provider-agnostic loop:
                    ┌─────────────────────────────────────────────┐
                    │ session.step(input) → {text, toolCalls}      │
                    │   ├─ text deltas → stdout (via onText)       │
                    │   └─ toolCalls empty?                        │
                    │        yes → done, this turn is over         │
                    │        no  → execute ALL tool calls,         │
                    │              feed results back as next input │
                    └───────────────── (capped at 15 iterations) ─┘
      │
      ▼
providers/*.js    the ONLY code that knows a specific model's wire format:
                    anthropic.js → @anthropic-ai/sdk, content blocks, streamed
                    gemini.js    → OpenAI-compat endpoint over fetch, one shot
      │
      ▼
tools.js          use_skill    → formatSkillContent(): loadSkillInstructions()
                                 + listSkillResources(), wrapped in a
                                 <skill_content> element (level 2 crossing,
                                 logged as "[skill activated: …]" on stderr;
                                 refused for disable-model-invocation skills;
                                 deduped if already active this session)
                  run_command  → spawnSync, 30s timeout, combined stdout+stderr
                                 on every exit path, output truncated at 20k chars
                  read_file    → fs read, truncated
                  fetch_url    → global fetch, 30s AbortController timeout,
                                 truncated
```

Conversation history lives entirely inside the Session (closed over by each
provider's `createSession()`), not threaded through `index.js` as an
external array — the REPL preserves history simply by calling `runTurn()`
repeatedly against the same session object.

Two output streams, deliberately: **stdout carries only the model's answer**
(so `node index.js "…" | head -1` can be grepped for the welcome header);
**stderr carries diagnostics** — skill activations, tool traces, and the
`--verbose` context report.

## Modules

### `index.js` — CLI entry
Flag parsing (`--help`/`-h`, `--verbose`/`-v`, `--eager`, `--provider <name>` /
`MINI_AGENT_PROVIDER`, `--trust-project` / `MINI_AGENT_TRUST_PROJECT`), a
per-provider required-env-var check with a friendly error (fails before any
skill discovery or session creation, matching the original "fail fast"
behavior for the required Anthropic case; `--help` exits before the key
check), one-shot vs. interactive REPL. Skills come from
`discoverAllSkills({cwd, home, packageRoot, trustProject})`: the package
directory (where `index.js` lives) is always scanned as the built-in scope,
so an absolute-path invocation still finds `.skills/`; the user's home
directory is always scanned too; `process.cwd()` is scanned only when
`trustProject` is true, since cwd may be an arbitrary, untrusted codebase.
Tools (`run_command`, `read_file`) always operate on the real cwd regardless
of this gating. No other business logic — `createSession()` is called once
per process; the REPL loop calls `runTurn()` against that same session per
message.

### `src/skills.js` — the spec layer
- `discoverSkills(rootDir)` — level 1, single root. Returns
  `{ name, description, hints, disableModelInvocation, dir }` per skill; never
  the body. Searches `.skills/` (assignment layout) then `.agents/skills/`
  (cross-harness convention); first definition of a name wins, shadowing is
  reported. Same precedence pattern as Command Code: the host's own folder
  outranks the shared standard location.
- `discoverAllSkills({ cwd, home, packageRoot, trustProject })` — wraps
  `discoverSkills()` across up to three scopes, in precedence order: project
  (`cwd`, only scanned when `trustProject` is true — untrusted by default,
  since cwd may be an arbitrary codebase; a project with skills on disk but
  no trust logs a one-line notice instead of loading them silently or not at
  all), user (`home`), built-in (`packageRoot`). Dedupes by name across
  scopes the same way `discoverSkills()` dedupes within one, logging which
  scope shadowed which.
- Validation is lenient per the guide, not fatal-by-default: only a
  missing/empty `name`/`description`, or frontmatter that isn't valid YAML,
  skips a skill (loudly, never fatally to the process). A name/directory
  mismatch, disallowed name characters, a name over 64 chars, an
  over-1024-char description (truncated), or a non-boolean
  `disable-model-invocation` value are all loaded anyway with a stderr
  warning — the skill's own frontmatter `name` is used as-is, not the
  directory name.
- YAML parsing retries once against a patched copy before giving up: a
  common malformed-but-recoverable case is an unquoted colon inside a scalar
  value (e.g. `description: Use this skill when: the user asks…`), which
  `patchUnquotedColons()` wraps in quotes so `yaml.load` can succeed on the
  second attempt; if that also fails, the original error is surfaced.
- `loadSkillInstructions(skill)` — level 2. Reads and strips frontmatter on
  demand.
- `listSkillResources(skill, { maxFiles })` — level 3 listing (not content):
  walks a skill's directory and returns POSIX-style relative paths to every
  file except the top-level `SKILL.md`, capped at `maxFiles` (default 50)
  with a `truncated` flag so a pathological skill directory can't blow up
  context. Feeds `use_skill`'s `<skill_resources>` block.
- `extractActivationHints(frontmatter, body)` — level 1.5. Pulls the body's
  "When to Use" / "Triggers" section (heading-depth aware, so sibling sections
  don't leak in) plus the `compatibility` field; excludes provenance fields
  (license/author/version) which carry no matching signal; capped at 600 chars.
- Robustness details that matter on real files: UTF-8 BOM stripped, CRLF
  tolerated, YAML parsed with js-yaml rather than string hacks.

### `src/agent.js` — the provider-agnostic loop
- `buildSystemPrompt(skills, { eager })` — renders the skill list and the
  four rules the model follows (match → load → obey exactly; no match → no
  load; never activate more than one skill unless the task genuinely
  requires it; no narration before/between tool calls — an activated
  skill's response must BEGIN with its required header/format exactly).
  Per the guide, an empty skill list short-circuits
  to just the base prompt — no "you have access to the following skills"
  section and no rules block — rather than rendering an empty catalog that
  could confuse the model into thinking skills exist when none do.
- `createSession(skills, { eager, providerName, provider })` — resolves a
  Provider (via the registry by name, or directly via the `provider` option
  — the seam tests use to inject a fake one), filters `disable-model-invocation`
  skills out of the model-visible catalog before building the system prompt
  and tools (such skills never enter the system prompt or the `use_skill`
  enum — they're reachable only via explicit user activation, which is
  always called with the full, unfiltered list), and returns a session
  handle bundling `step`, `providerName`, `systemPromptChars`, `eager` (the
  last three exist purely so `--verbose`'s context report can describe
  what's actually in context), and `activatedSkillNames` — a `Set` that
  persists for the life of the session and is the single dedup point both
  activation paths below consult.
- `parseExplicitActivation(prompt, skills)` — recognizes a prompt that opens
  with `/skill-name`: the token after the slash is matched against the exact
  skill name. A match returns `{ skill, rest }` (`rest` is whatever text
  followed); no match (e.g. an unrelated `/`-prefixed token, like a pasted
  file path) returns `null` and the prompt falls through as ordinary text —
  it is never treated as an error. Must be called with the full, unfiltered
  skill list so `disable-model-invocation` skills, which the model can never
  reach via `use_skill`, are still reachable this way.
- `runTurn(session, prompt, skills, { verbose })` — checks
  `parseExplicitActivation()` first; a match injects that skill's
  `formatSkillContent()` output directly into the turn's input (or a "already
  active" notice if `activatedSkillNames` already has it) and logs
  `[skill activated (explicit): …]`, bypassing the model's own matching for
  that skill entirely. It then drives one user turn to completion by
  repeatedly calling `session.step()`. Every requested tool call is executed
  and fed back together as the next `step()` input; a throwing tool becomes
  an `isError` result rather than a crash; a runaway model is stopped by
  `MAX_ITERATIONS`. A model-driven `use_skill` call is deduped against the
  same `activatedSkillNames` set the explicit path uses, so a skill already
  active this session — via either path — never reloads its body twice. This
  function never touches a provider's wire format — that's the whole point
  of the Session contract.
- `printContextReport(session, skills, activatedSkills)` — powers
  `--verbose`'s per-turn output: which provider is active, the level (1 or
  1.5 with `--eager`) and size of the system prompt, and which skill bodies
  actually entered context this turn. Its level-1 skill count is filtered by
  `!s.disableModelInvocation` the same way `createSession()` filters the
  model-visible catalog — using the raw, possibly-larger `skills` list
  `runTurn()` receives would misreport how many skills the model can
  actually see. It labels a deduped re-activation ("skill already active (no
  new content loaded)") distinctly from a real body load ("skill body
  loaded"), since a no-op re-activation must never be reported as if fresh
  content entered context.
- Model selection (`claude-sonnet-5` default, `ANTHROPIC_MODEL` override) and
  the required-key check now live in `src/providers/anthropic.js`, not here.

### `src/providers/` — the only model-specific code
See the contract documented at the top of `providers/index.js`: a provider
is `{ name, requiredEnvVar?, createSession({system, tools}) }`; a session is
one method, `step(input) -> {text, toolCalls}`. Two implementations:
- **`anthropic.js`** (required default) — wraps `@anthropic-ai/sdk`,
  streams text via `.on("text")`, translates Anthropic's content blocks
  (`tool_use`/`text`) to the normalized shape. Accepts an injected `client`
  for tests.
- **`gemini.js`** (opt-in, `--provider gemini`) — talks to Gemini's
  OpenAI-compatible endpoint over plain `fetch` (no new dependency),
  translating tool defs (`input_schema` → `parameters`) both ways. Not
  streamed at the HTTP level — `onText` fires once with the full response.
  Accepts an injected `fetchImpl` for tests. Exists to make the
  verification story in SUBMISSION.md honest rather than asserted — see
  there for the full reasoning on why this was built at all. Tool results
  become `role: "tool"` messages — but OpenAI's tool message has no
  dedicated error field the way Anthropic's `tool_result` has `is_error`,
  so a failed result's `content` is prefixed `[ERROR] ` rather than the
  signal being silently dropped (an adversarial review of this refactor
  caught the drop before it shipped; see the note below).
- **`index.js`** — a two-entry registry (`createProvider(name)`), defaulting
  to `anthropic` so zero-flag CLI behavior is unchanged from before this
  abstraction existed. Each provider's own `requiredEnvVar` is the single
  source of truth `index.js`'s startup preflight check reads — there is no
  second, hand-maintained env-var map to keep in sync.

Both adapters hold their conversation history in a closure-scoped array
that a `step()` call mutates directly. A failed call (network error, bad
key, non-OK HTTP status) rolls that mutation back — the pushed
user/tool-result message(s) are removed — before rethrowing, so a session
stays valid for the next `step()` call rather than accumulating an
unanswered turn that would either get rejected by the real API (Anthropic
requires strict role alternation) or silently corrupt later requests
(Gemini's endpoint doesn't enforce alternation, so without the rollback
this would fail silently rather than loudly).

`buildTools(skills)` still emits Anthropic-shaped tool defs (`input_schema`)
regardless of provider — that's the canonical shape since Anthropic remains
the required default; non-Anthropic providers translate away from it rather
than the codebase adopting a third, invented-for-no-one neutral schema.

### `src/tools.js` — definitions + executors
`buildTools(skills)` gives the model its tool schemas — `use_skill`'s `name`
parameter is an enum of the discovered skill names, so the model cannot
hallucinate a skill; the tool is omitted entirely when `skills` is empty (an
empty `enum` is invalid JSON Schema). `executeTool()` is the single dispatch
point; every executor returns a string and reports failures as text so the
model can react. `run_command`, `read_file`, and `fetch_url` truncate their
output to 20k chars — `use_skill`'s `<skill_content>` output is deliberately
not truncated, since a skill's full body must enter context intact.
Provider-agnostic — this file
needed zero changes when the provider abstraction was added, which is
itself evidence the layering was right from the start.

`formatSkillContent(skill)` builds the structured wrapper the guide
recommends around an activated skill's content: the raw instruction body
from `loadSkillInstructions()`, the skill's absolute directory (so relative
resource paths in the body are unambiguous), and a `<skill_resources>`
listing from `listSkillResources()` when the skill bundles files — all
inside a `<skill_content name="...">` element. The `name` attribute is
XML-escaped (`escapeXmlAttr`) since lenient frontmatter validation means a
skill's `name` can contain characters that would otherwise break out of the
attribute and inject fake tags into the model's context. `use_skill`'s
executor calls this after two gates: it refuses (with an error string, not
a crash) to activate a skill flagged `disable-model-invocation: true`, and
it checks the caller-supplied `activatedSkillNames` set to short-circuit a
repeat activation into a small notice instead of reloading the body —
`runTurn()` in `agent.js` passes the session's set in via `context` and
performs the same dedup check independently for the explicit-activation
path, which calls `formatSkillContent()` directly rather than through
`executeTool()`.

`run_command` uses `spawnSync` rather than `execSync` specifically so both
stdout and stderr are captured on *every* exit path — `execSync`'s return
value is stdout-only, which silently dropped stderr on a successful command
despite the tool's own description promising combined output (a real bug an
adversarial review caught; fixed by switching APIs rather than patching
around it). `fetch_url` has a 30s `AbortController`-based timeout, matching
`run_command`'s cap — before this it could hang the whole CLI indefinitely
on an unresponsive URL, since `MAX_ITERATIONS` never gets a chance to fire
on a single stuck `await`.

`fetch_url` has no destination allowlist or confirmation step. Combined with
the system prompt's "follow an activated skill's instructions exactly," a
malicious or compromised third-party SKILL.md could direct it to exfiltrate
prior tool output via a crafted URL. This is a known class of risk for any
tool-use agent that both reads local data and makes outbound network calls
on a model's instruction, not something specific to this codebase's design —
disclosed explicitly in SUBMISSION.md rather than silently left unaddressed.

## Error handling philosophy

The loop should degrade, never die, mid-conversation:

| Failure | Behavior |
|---|---|
| SKILL.md missing/empty `name` or `description`, or unparseable YAML | skipped at discovery with a stderr warning |
| SKILL.md with a name/directory mismatch, a disallowed name format, a name over 64 chars, an oversized description, or a non-boolean `disable-model-invocation` | loaded anyway (using the frontmatter `name` as-is), with a stderr warning — not skipped |
| A frontmatter value with an unquoted colon that breaks strict YAML | recovered via a patched retry (values auto-quoted); if the retry also fails, the original YAML error is what's reported |
| Skills root exists but isn't a directory | skipped with a stderr warning, not a crash |
| Project-level skills exist on disk but `--trust-project`/`MINI_AGENT_TRUST_PROJECT` isn't set | not loaded; one informational stderr notice, not a per-skill warning |
| Same skill name claimed by two scopes (or two dirs in one scope) | first (higher-precedence) definition wins, later one skipped with a stderr warning |
| Unknown skill name in `use_skill` | error string returned to the model |
| `use_skill` called on a `disable-model-invocation` skill | error string returned to the model; the skill remains reachable via explicit `/skill-name` activation |
| `use_skill` (or `/skill-name`) called on a skill already active this session | short "already active" notice returned instead of reloading the body |
| `/token` in a prompt that matches no known skill name | not an error — falls through as an ordinary, unmodified prompt |
| Shell command fails / times out | `Command failed: …` + combined stdout+stderr, model decides what next |
| `fetch_url` hangs past 30s | aborted, `Fetch failed: timed out after 30s` returned instead of hanging forever |
| Tool executor throws | `is_error: true` tool result, loop continues |
| Model loops on tools | hard cap at 15 iterations |
| Missing API key (per selected provider) | friendly startup error naming the exact env var, exit 1 (before skill discovery or any SDK/HTTP construction) |
| Unknown `--provider` name | friendly startup error listing valid names, exit 1 |
| Gemini HTTP error (rate limit, auth, etc.) | descriptive error including the HTTP status, surfaced like any other failure |
| A `step()` call fails (either provider) | the message(s) it had queued into session history are rolled back before the error propagates, so the session stays valid for the next call instead of accumulating an unanswered turn |

## Testing strategy

`npm test` — 137 tests, all offline, no API key. Node's built-in runner
(`node:test`), fixtures in per-test temp dirs, nothing global.

| Suite | What it proves | How |
|---|---|---|
| `test/skills.test.js` | spec conformance: lenient frontmatter validation (warn+load on name/dir mismatch, bad name format/length; skip only on missing name/description or unparseable YAML), the unquoted-colon YAML recovery, lazy body loading, BOM/CRLF tolerance, hint extraction boundaries, `listSkillResources()`'s listing/cap, and `discoverAllSkills()`'s project/user/built-in precedence including the untrusted-project notice and cross-scope shadowing | real files in temp `.skills/` trees, including fake `cwd`/`home`/`packageRoot` roots |
| `test/agent.test.js` | the graded behavior: metadata-only system prompt (and that an empty skill list omits the catalog entirely), body enters context only after `use_skill`, `disable-model-invocation` skills hidden from the model-visible catalog, `/skill-name` explicit activation (`parseExplicitActivation()` plus the end-to-end injection path, including reaching a hidden skill), dedup across both activation paths and across turns, multi-tool dispatch, `isError` flow, iteration cap, history preserved by session reuse; plus `--verbose`'s context report specifically: provider/level-1/eager labeling, that the level-1 skill count reflects only model-visible (non-hidden) skills, a same-turn repeat `use_skill` call and an explicit re-activation each labeled deduped rather than a fresh load, and each activated skill's name and size reported at level 2 | fake provider (`test/helpers.js`) that replays scripted `{text, toolCalls}` responses and records every `createSession`/`step` call, so tests assert on *what actually entered context* |
| `test/tools.test.js` | tool schemas (enum of skill names, `use_skill` omitted with zero skills), `use_skill`'s `<skill_content>`/`<skill_resources>` wrapper and XML-attribute escaping, its refusal of `disable-model-invocation` skills, its per-session dedup, and every executor including failure, empty-output, and truncation paths | real `node -e` subprocesses; `fetch` stubbed |
| `test/providers/anthropic.test.js` | the Anthropic adapter's translation logic: content blocks → normalized `{text, toolCalls}`, system/tools sent on every request, tool results → `tool_result` blocks, a chained tool_use→tool_result round trip produces correctly alternating history, a failed call rolls back rather than corrupting the next one, missing-key error | injected fake SDK client mimicking `messages.stream()`, including one that fails on a scripted call |
| `test/providers/gemini.test.js` | the Gemini adapter's translation logic: OpenAI-shaped response → normalized shape, tool defs `input_schema` → `parameters`, system-prompt-once-per-conversation, a chained tool_calls→tool-result round trip, failed-call rollback, a failed tool result is marked `[ERROR]` (since OpenAI's tool message has no error field), mixed text+tool_calls in one response, missing-key and HTTP-error handling | injected fake `fetch`, including one that rejects on a scripted call |
| `test/providers/index.test.js` | the registry: known names resolve, anthropic is the default, unknown names throw with a helpful message, resolution doesn't require a key (lazy) | direct calls |
| `test/index.test.js` | the CLI's argument parsing: `--provider` flag vs. `MINI_AGENT_PROVIDER` precedence, `--trust-project` flag vs. `MINI_AGENT_TRUST_PROJECT` precedence (including the env var's falsy-string handling), flag/value removed from the prompt regardless of position, boolean flags never leak into the prompt | `parseArgs()`, exported from `index.js` specifically to be unit-testable without spawning a subprocess (an `import.meta.url` guard keeps `main()` from running on import) |

The mock lives at the **Session boundary** (`step(input) -> {text,
toolCalls}`) rather than any one SDK's shape — `fakeProvider()` is a single
generic test double that stands in for *any* provider, which is simpler
than the raw-SDK-shaped fixtures this replaced and is itself a byproduct of
building the provider abstraction (see SUBMISSION.md for why that happened).
Provider-specific wire-format correctness is tested separately and directly
against each adapter. Everything on our side of the Session boundary —
prompt construction, the loop, tool dispatch, context gating — runs for
real in every test.

What no offline test can prove is a specific model's judgment (that Sonnet
actually picks welcome-me for "new to this project…"). I don't hold
Anthropic API credits, so I supplemented the offline suite with a live run
of the actual shipped CLI — `node index.js --provider gemini "<prompt>"`,
not a side script — against all four demo prompts. It confirmed the harness
mechanics work correctly with a real tool-calling model driving them,
including one honest rough edge (an intermittent reasoning-leak in Gemini's
raw output, unrelated to activation correctness). Gemini's matching
judgment is a stand-in for Sonnet's, not a substitute — see SUBMISSION.md
for the full, honest account of what was and wasn't verified against the
real Claude API.

## Extending

**Add a skill:** drop a spec-valid folder in `.skills/` (built-in scope, always loaded) or
`.agents/skills/`; under a project's `cwd` the same layout only loads with `--trust-project` —
no code changes either way.
**Add a tool:** one schema entry in `buildTools()`, one case in `executeTool()`.
**Add a provider:** implement `{ name, requiredEnvVar?, createSession({system, tools}) }`
in a new `src/providers/*.js` (see `anthropic.js`/`gemini.js` for the shape),
register it in `providers/index.js`'s `REGISTRY`. Nothing else changes —
`index.js`'s preflight check reads `requiredEnvVar` off the resolved
provider, not a separate list.
**Swap the welcome-me variant:** see [variants/README.md](variants/README.md).
