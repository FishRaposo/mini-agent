# AGENTS.md

Command Code take-home: Node ESM mini coding agent implementing [Agent Skills](https://agentskills.io/specification) progressive disclosure. **Work in this directory** (`mini-agent/`), not the parent folder.

## Commands

```bash
npm install
npm test                          # node --test, offline, no API key
node --test test/skills.test.js   # single file
node --test --test-name-pattern="lazy" test/skills.test.js
node index.js --help              # no key required
node index.js "prompt"            # needs ANTHROPIC_API_KEY by default
node index.js --provider gemini "prompt"   # needs GEMINI_API_KEY
```

No lint/typecheck scripts. Node `>=20`. `"type": "module"`.

## Architecture (do not break)

| Layer | File | Role |
|---|---|---|
| CLI | `index.js` | flags, key preflight, REPL; skills from **package root** |
| Loop | `src/agent.js` | provider-agnostic `createSession` / `runTurn` |
| Spec | `src/skills.js` | discovery + validation + lazy body load |
| Tools | `src/tools.js` | Anthropic-shaped defs (`input_schema`); executors |
| Providers | `src/providers/*` | **only** place wire formats live |

**Skill matching is model-driven** via `use_skill` — no keyword/regex router. L1 = name+description in system prompt; L2 = body only after `use_skill`; L3 = `run_command` / `read_file` / `fetch_url`.

**Provider contract** (`src/providers/index.js`): `{ name, requiredEnvVar?, createSession({system,tools}) }` → session `{ step(input) → {text, toolCalls} }`. Default provider is `anthropic`. Tool schemas stay Anthropic-shaped; other providers translate.

**Stdout** = model answer only. **Stderr** = diagnostics (`[skill activated: …]`, `--verbose` report). Keep that split.

## Skills

- Live skills: `.skills/*/SKILL.md` (assignment layout). Also scans `.agents/skills/` (first name wins).
- CLI discovers from package dir (`index.js` location), not cwd. Tools still use **cwd**.
- Do **not** hardcode welcome headers in agent code — SKILL.md is source of truth.
- Active default is registry `welcome-me` (`> Welcome to our Command Code assignment agent!`). Email-example header lives in `variants/welcome-me/` (swap with `cp`).
- Invalid skills: skip + stderr warn, never crash.

## Tests

- Offline only: fake provider at Session boundary (`test/helpers.js` → `fakeProvider`).
- Adapter tests inject fake SDK client / `fetch` — no network.
- Prefer asserting **what entered context** (system prompt, tool results) over string-matching model prose.
- Keep `parseArgs` pure/exportable; `import.meta.url` guard must not run `main()` on import.

## Conventions

- No comments unless asked; no new deps without need (Gemini uses plain `fetch`).
- Failed `step()` must roll back session history before rethrow (both adapters).
- Gemini failed tool results: prefix content with `[ERROR] ` (OpenAI tool messages have no `is_error`).
- Env: `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`; models via `ANTHROPIC_MODEL` (default `claude-sonnet-5`) / `GEMINI_MODEL`.
- Deeper design: `ARCHITECTURE.md`. Submission narrative: `SUBMISSION.md` — keep test counts in docs in sync with `npm test` when you add tests.
