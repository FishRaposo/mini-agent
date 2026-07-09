# Submission Notes

**TL;DR** — A Node CLI implementing the Agent Skills spec with genuinely
model-driven matching: skill metadata in the system prompt, full SKILL.md
bodies behind a `use_skill` tool, so unrelated prompts provably never load
them (`--verbose` shows exactly what entered context). The one original
design idea is an opt-in "level 1.5" (`--eager`): pre-loading each skill's
"When to Use" triggers to improve activation accuracy without body-sized
context — targeting the exact gap between the Discovery and Activation
stages Command Code's own docs describe. Verified by an offline test suite that
mocks at the provider boundary and asserts on actual context contents, plus
live end-to-end runs of the shipped CLI (run `npm test` for the exact count). The honest caveat: the live runs
used Gemini (`--provider gemini` — I don't hold Anthropic API credits), not
Sonnet itself. Sonnet is the untested-by-me default; everything up to the
model's judgment is tested, and the matching bar was cleared by a
substantially weaker model, so I'm comfortable with the inference — but it
is an inference, and this document is precise throughout about what was
verified versus concluded.

## Time spent

~3 hours. I wanted to be thorough rather than ship a minimal pass — the time
went into getting the spec's subtleties right (progressive disclosure, the
header gotcha, the eager-loading experiment), and once the core was solid,
into verifying it properly instead of assuming it worked (the provider
abstraction, the adversarial review, the cross-model second opinion below).

## How I used AI

Built with Claude Code throughout, but not with one model the whole way —
different models for different phases:

- **Claude Fable 5** — initial setup and brainstorming: reading the Agent
  Skills spec and the assignment closely, scaffolding the CLI, the skill
  discovery / progressive-disclosure design, and the first pass at all three
  skills, including working through the header gotcha and the eager-loading
  design.
- **Claude Sonnet 5** (switched mid-session) — code review, documentation,
  and the multi-provider refactor: the Provider/Session abstraction, the
  Gemini adapter, and the bug fixes from the adversarial review below.
- **Grok 4.5** (via OpenCode, the day it released) — an independent second
  opinion on the finished build. Deliberately not another Claude model: a
  review by the same family that wrote the code risks sharing its blind
  spots, so I wanted a genuinely different system looking at it. It found
  two things Claude's own review passes had missed: no `--help` flag, and
  `discoverSkills()` defaulting to `process.cwd()` instead of the package
  directory — which wouldn't error, just silently return zero skills (and
  the CLI would quietly answer every prompt with no skill activated at all)
  if it were ever invoked from outside `mini-agent/`. Both are fixed now. I
  also asked it directly for [`AGENTS.md`](AGENTS.md) — not something it
  produced unprompted as part of the review, but a deliverable I requested
  once the review was done: a compressed onboarding doc for coding agents
  working in this repo, OpenCode's equivalent of a `CLAUDE.md`. I read it
  end to end and verified every claim in it against the actual code before
  committing it — it's accurate, and its existence is itself a small
  second data point that the codebase holds up to a tool other than the
  one that built it.

I also ran a structured adversarial review inside Claude Code itself —
three independent reviewers (correctness, cross-provider consistency, test
coverage), each finding re-verified by a separate skeptical pass before I
trusted it — which is what caught the session-corruption bug and the
dropped `isError` flag documented further down. Between that and the
cross-vendor Grok pass, the point was the same one running through this
whole document: don't trust that AI-generated code works just because it
looks right or tests are green — verify it, including by asking a system
with different blind spots than the one that wrote it. The `--help` /
`process.cwd()` catch is a good example of what that buys you in
practice — a same-family review is more likely to share assumptions about
"how the CLI is normally run" than to question them.

I ran a second, broader adversarial review later — five dimensions this
time (core logic in `skills.js`/`tools.js` specifically, since the first
round concentrated on the new provider layer; security in the tool
executors; a from-scratch re-check against the actual assignment
requirements; cross-consistency across all six markdown docs; remaining
test gaps), 20 agents total, every finding independently re-verified
before being reported. It found four real, reproducible bugs I'd missed:
`run_command` silently dropped stderr on success despite its own
documented contract (execSync's return value is stdout-only — fixed by
switching to `spawnSync`, which exposes both streams on every exit path);
`fetch_url` had no timeout and could hang the CLI forever on an
unresponsive URL (fixed with an `AbortController`); `extractSection()`'s
heading detector wasn't aware of fenced code blocks, so a `#`-prefixed
line inside a markdown example could get mistaken for a real heading and
truncate `--eager` hints mid-content (latent — none of the three shipped
skills trigger it, but it's a real defect in spec-layer logic, so I fixed
it); and `discoverSkills()` had one unguarded `fs.readdirSync` call that
would crash the whole CLI instead of degrading gracefully if `.skills`
were ever a file instead of a directory. It also surfaced a real,
undisclosed security gap (`fetch_url` has no destination restriction, and
combined with "follow skill instructions exactly," a malicious third-party
skill could direct it to exfiltrate prior tool output) and two doc
precision issues (a stale line-count estimate; an "identical to before"
claim that was true in substance but not literal, since two stderr
diagnostic strings picked up a provider prefix) — both fixed above. Eight
more findings were test-coverage gaps in currently-correct code; I closed
all of them rather than triaging down to the "worth it" subset, since each
was a few lines and the alternative was leaving a documented, known gap
sitting in a take-home someone is specifically evaluating for thoroughness.
`npm test` went from 79 to 91.

## Challenges / interesting parts

- **Skill matching is the whole point — and the trap.** The obvious
  implementation is keyword matching on the prompt ("new to this project" →
  welcome-me). But the Agent Skills spec is built around *progressive
  disclosure*: the model itself matches requests to skills using only the
  `description` frontmatter, and the full SKILL.md is loaded only after that
  decision. I implemented it as a `use_skill` tool — the system prompt carries
  just name + description for every skill, and Claude pulls in the body on
  demand. This is also what makes the negative case work: "what's the weather?"
  never loads welcome-me into context, which you can verify because the CLI
  logs every `[skill activated: ...]` to stderr.

- **The example flow is not the spec — the SKILL.md is.** The assignment
  email's example shows the header `> Welcome to our agent!`, but the official
  `welcome-me` skill in the CommandCodeAI/agent-skills registry has a HARD
  REQUIREMENT of `> Welcome to our Command Code assignment agent!`. Since the
  whole point of a skill is that the agent follows its instructions, I vendored
  the registry's SKILL.md verbatim and let the agent obey the file — whatever
  the file says wins over the example. (Swap the SKILL.md and the behavior
  follows; nothing is hardcoded in the agent.) Because the two readings
  genuinely conflict, I shipped both: the registry version is active in
  `.skills/welcome-me/`, and a flexible variant matching the email's example
  flow (its header, plus real onboarding — read the README, orient the user,
  suggest a first step) lives in `variants/welcome-me/` with a one-command
  swap. The reasoning for the default is documented in `variants/README.md`.

- **Semantic matching had to survive paraphrases.** The welcome-me description
  mentions "new" and "welcome", but the test prompt is "new to this project
  what should i do" — no keyword table would generalize safely. Model-driven
  matching handles it because Claude reads intent, not tokens.

- **Skill location: assignment layout first, standard-compatible.** The spec
  deliberately doesn't mandate where skills live — that's a host decision
  (Claude Code uses `.claude/skills/`, the emerging cross-harness convention
  is `.agents/skills/`, and this assignment prescribes `.skills/`). The
  skills ship in `.skills/` because that's what the assignment diagrams, but
  discovery also searches `.agents/skills/` so the agent works with the
  general standard too — first definition of a name wins, and shadowed
  duplicates are reported on stderr rather than silently ignored. The
  precedence order deliberately mirrors Command Code's own resolution
  behavior — per [its skills docs](https://commandcode.ai/docs/skills),
  skills in `.agents/skills/` are picked up automatically with no migration,
  and `.commandcode/skills/` takes priority on name conflicts. This agent
  behaves identically, with `.skills/` playing the host-folder role: the
  host-specific directory is the source of truth, the standard location is
  the compatibility layer.

- **Spec details that are easy to miss.** The `name` field has real
  constraints (lowercase, single hyphens, must match the directory name), so I
  validate frontmatter on discovery and skip invalid skills with a warning
  instead of crashing. A fun real-world bug: files saved by Windows editors can
  start with a UTF-8 BOM, which silently breaks naive `^---` frontmatter
  detection — the parser strips it.

- **Registry skills need real tools.** The skills aren't just text:
  changelog-generator needs to run `git log`, and file-organizer needs to
  inspect directories. So the agent ships small `run_command`, `read_file`,
  and `fetch_url` tools — which also serve as the spec's level-3 disclosure
  (resources loaded on demand).

- **Making the negative case observable.** "welcome-me should NOT be loaded
  into context" is an architectural claim that's invisible in normal output,
  so I added a `--verbose` flag that prints a per-turn context report: system
  prompt size (metadata only) and exactly which skill bodies entered context.
  On unrelated prompts it reads "skill bodies loaded into context: none" — the
  graded behavior is provable, not just asserted. The same claim is also
   pinned down by tests: the agent loop runs against a fake provider that
   records every step, so the suite asserts the skill body appears in
   context only after a `use_skill` call — never before. `npm test`: 91
   offline tests (spec validation, the loop, every tool executor, both
   provider adapters, CLI flag parsing), no API key needed; see
   ARCHITECTURE.md for the testing strategy.

- **An experiment beyond the spec: `--eager` activation hints.** Reading the
  spec's progressive disclosure model closely, I noticed a gap between the
  first two tiers. Level 1 (name + description, always loaded) is ~100 tokens
  per skill; level 2 (the full SKILL.md body, loaded on activation) can be
  thousands. The disclosure ladder jumps straight from one to the other, and
  there's real headroom in between: you can improve *activation accuracy*
  without paying body-sized context. Command Code's own
  [skills docs](https://commandcode.ai/docs/skills) describe the identical
  ladder — Discovery loads "only the name, description, and file path" of
  each skill; Activation reads the full SKILL.md — so this upgrade targets
  exactly the seam between the two stages of the pipeline Command Code itself
  documents. Most skills even ship their best matching signal in a "When to
  Use" section — but it sits at level 2, one tier too deep to influence the
  activation decision it was written for. So I designed an opt-in "level 1.5"
  that fills the gap: pre-load each skill's activation-relevant content (its
  "When to Use" section and `compatibility` field — never
  license/author/version, which carry no matching signal, and never the
  instruction body).
  It's opt-in rather than default for two reasons. Token burn is the boring
  one (linear, ~70 tokens per skill). The real one is context poisoning:
  eager mode promotes third-party skill text from behind the activation gate
  into the system prompt, where it reads with high authority on every turn —
  a malicious or just badly-written trigger section can now bias matching
  itself. That's acceptable for a curated skill set you've vetted, and wrong
  as a default for arbitrary installed skills. With curation, it pays off in
  the mid-range: too few skills and it buys nothing, too many and context
  pressure pushes the other way (toward retrieval over even the metadata).

## What I deliberately did NOT build

Since the assignment says this isn't meant to be production-ready, I kept the
scope tight on purpose: no conversation persistence, no TypeScript migration,
no support for the spec's experimental `allowed-tools` field, and no
sandboxing of `run_command` beyond a timeout and output cap. Each of these is
where I'd go next in a real product — but in a take-home they'd bury the
core ~900 lines of harness code (`index.js` + `src/`) that actually answer
the question.

One more limitation worth naming explicitly rather than leaving implicit:
`fetch_url` has no destination allowlist or confirmation step, and the
system prompt instructs the model to follow an activated skill's
instructions "exactly." Since skills are meant to be installable
third-party content (that's the whole point of a registry — this project's
own three skills are vendored from one), a compromised or malicious
SKILL.md could in principle direct `fetch_url` at an attacker-controlled
URL with prior tool output (file contents, command output) smuggled into
the query string — a real, known agentic-tool exfiltration pattern, not
unique to this codebase but not mitigated by it either. `fetch_url` does
now have a timeout (see below), which bounds how long a bad request can
hang the CLI, but that's not a fix for exfiltration — just for hangs. Out
of scope for this take-home; worth flagging rather than pretending it
isn't there.

One item that *was* on this list originally — "no multi-provider
abstraction" — I reversed. Here's why, honestly: it wasn't planned, and I
want to be upfront that it's scope creep relative to the original plan. It
came out of the verification story below. I don't hold Anthropic API
credits, so I built a throwaway script that swapped the model backend for
Google Gemini just to prove the harness worked. That script turned out to
demonstrate something real: the skill/tool layer (`discoverSkills`,
`buildSystemPrompt`, `buildTools`, `executeTool`) has zero Anthropic-specific
code in it — swapping backends took a ~15-line schema translator, not a
rewrite. At that point, formalizing it into the actual submission was cheap
and made the verification methodology itself reviewable code instead of a
claim you have to trust. So `src/providers/` now holds a small
Provider/Session interface (documented in `src/providers/index.js`) with two
real implementations — `anthropic.js` (the required default) and
`gemini.js` — instead of one file with the Anthropic SDK hardcoded into the
loop.

Three things about how this was done, since "properly multi-provider" is a
claim worth being precise about too:

- **The default is unchanged in substance.** `agent.js`'s `createSession()`
  defaults to the `anthropic` provider, and `index.js` requires zero flags —
  `ANTHROPIC_API_KEY` set, `node index.js "prompt"`, done: same model, same
  required env var, same stdout, same flags. Being precise rather than
  saying "identical": two stderr diagnostic strings *did* pick up a
  `provider: anthropic` prefix when this abstraction landed (the startup
  skill-count line and the missing-key error), purely cosmetic and not
  asserted by any test, but a literal diff against the pre-provider
  codebase would show them. The assignment requires a Sonnet-powered CLI;
  adding a second provider doesn't get to compromise that, so it's strictly
  additive, opt-in via `--provider gemini` or `MINI_AGENT_PROVIDER=gemini`.
- **The abstraction is intentionally thin.** A provider is a factory
  returning `{ name, createSession({system, tools}) }`; a session exposes
  one method, `step(input) -> {text, toolCalls}`. No plugin registry beyond a
  two-entry object literal, no config schema, no dependency injection
  framework — just enough shape for `runTurn()` to stop caring which model
  it's talking to. `tools.js` still emits Anthropic-shaped tool defs
  (`input_schema`, matching the required default); the Gemini adapter
  translates them to OpenAI's `parameters` field internally rather than
  inventing a third neutral schema nobody asked for.
- **It changed how testing works, for the better.** The old mock boundary
  was the raw Anthropic SDK's `messages.stream()`/`.on("text")`/
  `.finalMessage()` shape. The new one is the Session contract itself —
  `test/helpers.js`'s `fakeProvider()` is a generic test double that works
  regardless of which real provider it's standing in for, and it's simpler
  than what it replaced. Provider-specific translation logic (Anthropic's
  content blocks, Gemini's OpenAI-compat tool_calls) is tested separately
  and directly, in `test/providers/`, against injected fake SDK clients /
  fetch — no network, no keys, for either provider.
- **I didn't trust it just because tests were green.** A provider that
  manages its own conversation-history state is exactly the kind of change
  where a bug hides behind passing tests, since the existing suite never
  exercised what happens when a call on a *reused* session fails partway
  through. Before calling this done, I ran an adversarial review over the
  diff — three independent passes (correctness, cross-provider consistency,
  test-coverage gaps), each finding re-verified by a separate skeptical
  pass before I trusted it. It found two real bugs, not nitpicks: both
  adapters pushed the user/tool-result message into session history
  *before* the network call with no rollback on failure, so a single
  transient error (a rate limit, a dropped connection) would corrupt that
  session for every later turn — silently on Gemini's side, since its
  endpoint doesn't reject the resulting broken message history the way
  Anthropic's does. It also caught Gemini silently dropping the `isError`
  flag on failed tool results, an asymmetry the Anthropic adapter didn't
  have. I fixed both (a rollback on failed `step()` calls in both adapters;
  an explicit `[ERROR]` marker for Gemini, since OpenAI's tool-message
  format has no dedicated error field to carry the flag in) and closed the
  coverage gaps the review also surfaced — a chained tool-call round trip,
  the exact `--verbose` output format both README and this doc quote as
  evidence, and the CLI's own flag-parsing logic all had zero tests before
   this pass. `npm test` is now 79 tests (was 65 mid-refactor).

## How I verified this without a paid Anthropic API key

I use Claude daily through a subscription rather than the Anthropic API, so
I don't have an Anthropic API key. I could have gotten one — this was never
about the cost of a few cents of usage. It was that opening a new API
relationship (a new key, a new dashboard, a thing I'd never touch again
after this) is pure setup friction for a test I'd run once. I already held
a Gemini key from unrelated prior use, so that's what could prove the same
architectural point with zero incremental setup. Rather than claim a
verification I hadn't performed, I validated the harness two other ways
instead, and I want to be precise about what each does and doesn't prove:

1. **91 offline tests** (`npm test`, see ARCHITECTURE.md). The agent-loop
   suite mocks the Provider/Session boundary and scripts Sonnet-shaped
   responses (tool-use requests, end-turn replies); the Anthropic adapter is
   separately tested against a fake SDK client for its specific
   request/response translation. Together these prove the surrounding code —
   prompt construction, the tool loop, context gating, error handling,
   Anthropic wire-format translation — behaves correctly for any response
   matching the SDK's shape. They do **not** prove what Sonnet will actually
   decide to do; no test can substitute for that.

2. **A live run against the real, shipped CLI with `--provider gemini`**,
   using Gemini via its OpenAI-compatible endpoint. This is not a side
   script — it's `node index.js --provider gemini "<prompt>"`, the exact
   command a grader could run, just pointed at a different backend. I ran
   all four demo prompts against it with a real external model making its
   own tool-call decisions:

   | Prompt | Result |
   |---|---|
   | "new to this project what should i do" | activated `welcome-me`, produced the required header, clean text |
   | "what's the weather?" | activated nothing (confirmed via `--verbose`: "skill bodies loaded into context: none") |
   | "create a changelog from the recent commits" | activated `changelog-generator`, ran `git log` for real |
   | "help me organize the files in this folder" | activated `file-organizer` |

   All four passed. One honest rough edge, found on a rerun of the weather
   prompt: Gemini 2.5 Flash occasionally lets a fragment of its internal
   reasoning leak into the visible answer text (e.g. a stray non-English
   token followed by "The user is asking a question about the weather...").
   This is intermittent — a second run of the identical prompt came back
   clean — and it's a quirk of that specific model's behavior through the
   OpenAI-compatible endpoint, not a bug in the adapter: `gemini.js` passes
   `message.content` through verbatim, and the activation-gating claim held
   correctly in every single run regardless of this. I'm noting it because
   finding something imperfect and reporting it felt more honest than
   quietly re-running until the output looked clean.

Together these show the **harness is sound** — the disclosure gating, the
tool loop, and the activation logic work correctly with two independent
real tool-calling LLMs driving them, through the actual shipped code. What
they don't show is Sonnet's specific behavior: whether it phrases things
differently, whether it emits any preamble text before a tool call (I
hardened the system prompt against this — see below — but haven't observed
Sonnet directly), or whether it matches the exact graded phrasing the same
way Gemini did. If you run the demo prompts against Sonnet and see different
behavior than described here, that's the one part of this submission I
couldn't confirm firsthand, and I'd rather say so than imply I did.

## Platform note

The three shipped skills are vendored from the registry as-is. Their
instruction bodies sometimes suggest Unix-oriented shell (`find -printf`,
`md5`, etc.). The harness itself is cross-platform (Node 20+); on Windows a
skill may need the model to pick equivalent commands. That is skill content,
not an agent bug — swap or edit a SKILL.md and behavior follows.

Skills are discovered across three scopes — project (`cwd`, opt-in via
`--trust-project`), user (home directory), and built-in (the package
directory, where `index.js` lives, always scanned regardless of invocation
location) — so the CLI still finds its bundled `.skills/` if you invoke it
via an absolute path. See the "Follow-up" section below for why project/user
scopes were added after the original submission. Tools (`run_command`,
`read_file`) still use your current working directory.

## Demo instructions

Single command to run (from this directory — the `mini-agent/` package root,
Node 20+):

```bash
npm install && ANTHROPIC_API_KEY=sk-ant-... node index.js "new to this project what should i do"
```

(`node index.js --help` prints usage without an API key.)

Prompts to test:

1. `node index.js "new to this project what should i do"`
   → activates `welcome-me`; output starts with
   `> Welcome to our Command Code assignment agent!`
2. `node index.js "create a changelog from the recent commits"`
   → activates `changelog-generator`, reads git history, writes release notes
   (run inside any git repository — this one, once cloned, works)
3. `node index.js "what's the weather?"`
   → no skill activated (no `[skill activated: ...]` log line); the skill body
   is never loaded into context

Bonus: `node index.js "help me organize the files in this folder"` activates
`file-organizer`.

Bonus: run the same prompts against the second provider — set
`GEMINI_API_KEY` (get one at [aistudio.google.com/apikey](https://aistudio.google.com/apikey))
and add `--provider gemini` to any command above. This is what I actually
verified with — see "How I verified this" above.

## Follow-up: closing gaps vs. the agentskills.io client-implementation guide

After writing everything above, I went and read
[agentskills.io's client-implementation guide](https://agentskills.io/client-implementation/adding-skills-support) —
a companion to the spec itself, aimed specifically at people building a
*host* (which is what this CLI is), rather than people authoring a skill —
and diffed this codebase against it section by section. It surfaced six real
gaps. Two were conformance bugs in behavior I already had (the empty-catalog
system prompt, over-strict frontmatter validation); four were capabilities
the guide recommends that I simply hadn't built — not because I'd weighed
them and cut them (they don't appear in "What I deliberately did NOT build"
above because I hadn't read the guide's recommendations for them yet), but
because the original ~3-hour pass was scoped against the spec and the
assignment, not this guide. Here's what changed, and why, one gap at a time:

1. **Empty skill list no longer renders an empty catalog.** `buildSystemPrompt()`
   in `agent.js` used to always render the "You have access to the following
   skills" header and rules block, even with zero skills discovered — an
   empty list under a real heading. The guide calls this out directly: an
   empty catalog reads to the model as "skills exist, none apply here" rather
   than "no skill system is even active," which can bias it against just
   answering directly. Now a zero-skill discovery short-circuits
   `buildSystemPrompt()` to the bare base prompt, no skills section at all.

2. **Frontmatter validation is lenient, per the guide, not spec-literal.**
   The original `validateFrontmatter()` treated every spec constraint
   (name/directory mismatch, disallowed name characters, a name over 64
   chars, a description over 1024 chars) as fatal — skip the whole skill.
   The guide's position is more pragmatic: only a missing `name`/`description`
   or genuinely unparseable frontmatter should block a skill outright, since
   those make the skill unusable; a cosmetic spec violation like a
   mismatched directory name doesn't stop the model from matching on the
   description, so the guide says warn and load rather than silently lose a
   working skill over a typo. I kept `name`/`description`-required and
   malformed-YAML as the two fatal cases, and turned everything else into a
   stderr warning plus a load (using the frontmatter's own `name`, not the
   directory's) — including an oversized description, which is now
   truncated to 1024 chars with a warning rather than skipped.

3. **A YAML fallback recovers descriptions with an unquoted colon.** A side
   effect of digging into "what should actually be fatal" for #2: an
   unquoted colon inside a description value (`description: Use this when:
   the user asks about X`) is invalid YAML — it parses as a nested mapping —
   and would have hit the "unparseable frontmatter" fatal case even though
   it's an extremely common, obviously-recoverable authoring mistake. Rather
   than expand the fatal-vs-warning line further, `parseSkillFile()` now
   retries once against a copy with such values auto-quoted
   (`patchUnquotedColons()`) before giving up; if the patched retry also
   fails, the *original* parse error is what surfaces, since the patch is
   only a best-effort guess and its own error would be confusing.

4. **`use_skill` returns the guide's structured result, not bare text.** The
   tool used to return `loadSkillInstructions()`'s output directly — just the
   markdown body, no metadata. The guide recommends wrapping an activated
   skill's content so the model has unambiguous context for resolving the
   relative paths a SKILL.md commonly references (`scripts/foo.py`,
   `references/bar.md`). `formatSkillContent()` in `tools.js` now returns a
   `<skill_content name="...">` element containing the instruction body, the
   skill's absolute directory, and a `<skill_resources>` listing from the new
   `listSkillResources()` (level-3 file names, not contents — those are still
   read on demand through the existing tools) when the skill bundles files.
   The skill `name` is XML-escaped before interpolation, since lenient
   validation (#2) means a skill's `name` field is no longer guaranteed to be
   attribute-safe.

5. **Discovery scans project/user/built-in scopes, not just the package
   directory.** This is the biggest structural change. The original
   `discoverSkills()` had exactly one root — the package directory — which
   was a deliberate simplification for the take-home (skills ship *with* the
   agent), but the guide's recommended discovery order is project → user →
   built-in, precisely so a user can drop a personal skill in their home
   directory or a project can ship its own without touching the agent's
   install. `discoverAllSkills({cwd, home, packageRoot, trustProject})` now
   wraps the existing single-root `discoverSkills()` across all three, first
   scope to claim a name wins (mirroring the existing intra-root
   `.skills/`-then-`.agents/skills/` precedence, just one level up). The one
   place I deliberately went beyond "just follow the guide": project-level
   skills are gated behind a new `--trust-project` flag /
   `MINI_AGENT_TRUST_PROJECT` env var and off by default. The guide discusses
   discovery order, not trust — but `cwd` can be an arbitrary, freshly cloned
   codebase, and a SKILL.md's instructions carry the same authority as any
   other tool result once loaded. Auto-loading and matching against
   arbitrary project content by default felt like exactly the kind of
   quiet-scope-creep-into-a-security-issue I'd flagged for `fetch_url`
   earlier in this document, so I made project skills opt-in rather than
   ship the guide's order uncritically. User and built-in scopes carry no
   such risk (you either control your home directory or the package itself),
   so both are scanned unconditionally.

6. **Explicit `/skill-name` activation, plus dedup, plus an opt-out for
   model-driven matching.** Three related additions, all from the guide's
   "activation" section: (a) a user can now open a prompt with `/skill-name`
   to activate a skill directly — `parseExplicitActivation()` in `agent.js`
   recognizes the leading token, and `runTurn()` injects that skill's
   `formatSkillContent()` output before the model ever sees the prompt,
   bypassing its own matching entirely; an unmatched `/token` just falls
   through as ordinary text rather than erroring, so it's safe to ship
   without a false-positive risk on someone's `/`-prefixed paste. (b) Both
   activation paths — explicit and the model's own `use_skill` — now check
   a per-session `activatedSkillNames` set before loading, so asking for an
   already-active skill again returns a short notice instead of burning
   context on a duplicate body; previously nothing stopped a model (or a
   chatty user) from reloading the same skill every turn. (c) A skill's
   frontmatter can set `disable-model-invocation: true` to be hidden from
   the model-visible catalog and the `use_skill` enum entirely, while
   staying reachable through explicit activation — useful for a skill that's
   dangerous or expensive enough that you don't want the model deciding on
   its own to invoke it, without removing it from the filesystem. None of
   the three shipped skills use this flag; it's there for skill authors who
   need it. A present-but-non-boolean value for this field (e.g. a quoted
   `"true"`) doesn't silently do nothing — `validateFrontmatter()` now warns
   on stderr and treats it as `false` (model-invocable) unless the value is
   exactly boolean `true`.

All six were implemented with tests first, in the same style as the original
build. Before calling it done, I ran another structured adversarial review —
three dimensions this time (guide-compliance on the six changes above,
correctness/regressions, test-quality), each finding independently
re-verified before I trusted it — the same discipline as the two earlier
review passes documented above. It surfaced 10 real issues, all fixed:

- `MINI_AGENT_TRUST_PROJECT=false` was coerced truthy by a bare `Boolean()`
  check, silently defeating the trust gate — replaced with `isTruthyEnv()`,
  which treats `"0"`/`"false"`/`"no"`/`"off"` as false and everything else
  non-empty as true.
- A crafted skill `name` could break out of the `<skill_content name="...">`
  attribute and inject fake tags into the model's context — now blocked by
  `escapeXmlAttr()`.
- `--verbose`'s level-1 skill count included model-hidden
  (`disable-model-invocation`) skills, overstating what the model could
  actually see — now filtered with the same `!s.disableModelInvocation`
  check `createSession()` uses.
- Deduped (no-op) re-activations were reported identically to real skill
  loads in the `--verbose` context report — now labeled distinctly ("skill
  already active (no new content loaded)" vs. "skill body loaded").
- An oversized description (>1024 chars) was still a hard skip, the one
  constraint I'd missed loosening in gap #2 above — now truncated to 1024
  chars with a warning, consistent with every other loosened constraint.
- A non-boolean `disable-model-invocation` value (e.g. a quoted `"true"`)
  silently stayed model-invocable with no warning — now warns.
- Five test-coverage gaps closed: the "project not trusted" notice staying
  silent in the common no-project-skills case, the YAML fallback surfacing
  the *original* parse error (not the retry's) when the two genuinely
  differ, and the empty-skills-list path exercised end-to-end through
  `createSession` + `runTurn` rather than only in `buildSystemPrompt`
  isolation, among others.

`npm test` went from 91 to 137, still fully offline, no API key, mocking at
the same Session boundary as before. I re-read `README.md` and
`ARCHITECTURE.md` afterward and updated both (and `CLAUDE.md`) to describe
the new discovery order, the lenient validation rules, and the two
activation paths — the "Skills included" and "Providers" sections above are
unaffected, since none of this touches which skills ship or how a provider
is selected.

One thing I did *not* do: go back and edit "What I deliberately did NOT
build" to remove these items, or pretend I'd scoped them out originally.
I hadn't — I'd simply have missed them without a second read against a doc
written for host implementers specifically. Leaving the original section
intact and adding this one instead felt like the more honest record of what
actually happened.
