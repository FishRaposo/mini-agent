# Submission Notes

## Time spent

<!-- TODO(Vinicius): fill in honestly before submitting, e.g. "~4 hours across two evenings" -->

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
  pinned down by tests: the agent loop runs against a mocked SDK client that
  records every request, so the suite asserts the skill body appears in
  context only after a `use_skill` call — never before. `npm test`: 39
  offline tests (spec validation, the loop, every tool executor), no API key
  needed; see ARCHITECTURE.md for the testing strategy.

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
scope tight on purpose: no multi-provider abstraction, no conversation
persistence, no TypeScript migration, no support for the spec's experimental
`allowed-tools` field, and no sandboxing of `run_command` beyond a timeout and
output cap. Each of these is where I'd go next in a real product — but in a
take-home they'd bury the ~300 lines that actually answer the question.

## How I verified this without a paid Anthropic API key

Being upfront about this: I don't hold Anthropic API credits — I use Claude
day to day through a subscription, not the raw API — and didn't want to buy
credits solely for a one-off test I'd never use again. So I have **not**
personally run this code against the real Claude Sonnet API before
submitting. I verified it two other ways instead, and I want to be precise
about what each does and doesn't prove:

1. **41 offline tests** (`npm test`, see ARCHITECTURE.md). The agent-loop
   suite mocks the exact boundary the Anthropic SDK crosses
   (`messages.stream()` → `.on("text")` / `.finalMessage()`) and scripts
   Sonnet-shaped responses (tool-use requests, end-turn replies). This
   proves the surrounding code — prompt construction, the tool loop, context
   gating, error handling — behaves correctly for any response matching the
   SDK's shape. It does **not** prove what Sonnet will actually decide to do.

2. **A live smoke test against Google Gemini's free tier** (no card needed,
   kept as a throwaway script outside this repo — adding a second provider
   here would contradict the "no multi-provider abstraction" decision
   above). It swaps only the model backend, via Gemini's OpenAI-compatible
   endpoint over plain `fetch`, while importing and running the actual
   production functions from `src/` unmodified — `discoverSkills`,
   `buildSystemPrompt`, `buildTools`, `executeTool`. I ran all four demo
   prompts against it with a real external model making its own tool-call
   decisions:

   | Prompt | Result |
   |---|---|
   | "new to this project what should i do" | activated `welcome-me`, produced the required header |
   | "what's the weather?" | activated nothing |
   | "create a changelog from the recent commits" | activated `changelog-generator`, ran `git log` for real |
   | "help me organize the files in this folder" | activated `file-organizer` |

   All four passed on the first real run (one needed a retry after hitting
   the free tier's 5-requests/minute cap — a quota limit, not a logic
   failure).

   A side finding worth being precise about: this is *not* evidence of
   multi-provider support — I deliberately didn't build that (see above),
   and `agent.js` still hardcodes the Anthropic SDK with no provider
   abstraction. What it does show is that the skill/tool layer
   (`discoverSkills`, `buildSystemPrompt`, `buildTools`, `executeTool`) has
   no Anthropic-specific code in it — all SDK-specific wiring is isolated to
   `runTurn()`/`getClient()`. Swapping backends for this test took a ~15-line
   schema translator (Anthropic's `input_schema` → OpenAI's `parameters`)
   and a different response-parsing branch, not a rewrite of core logic —
   a nice side effect of the spec's own separation between what a skill
   *is* (provider-agnostic data) and how a specific model uses it.

Together these show the **harness is sound** — the disclosure gating, the
tool loop, and the activation logic work correctly with a real tool-calling
LLM driving them. What they don't show is Sonnet's specific behavior:
whether it phrases things differently, whether it emits any preamble text
before a tool call (I hardened the system prompt against this — see below —
but haven't observed Sonnet directly), or whether it matches the exact
graded phrasing the same way Gemini did. If you run the demo prompts against
Sonnet and see different behavior than described here, that's the one part
of this submission I couldn't confirm firsthand, and I'd rather say so than
imply I did.

## Demo instructions

Single command to run (from the project root, Node 20+):

```bash
npm install && ANTHROPIC_API_KEY=sk-ant-... node index.js "new to this project what should i do"
```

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
