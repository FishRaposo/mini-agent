# AGENTS.md

Command Code take-home: Node ESM mini coding agent implementing [Agent Skills](https://agentskills.io/specification) progressive disclosure. **Work in this directory** (`mini-agent/`), not the parent folder.

Full architecture, commands, conventions, key invariants, and testing strategy are in [CLAUDE.md](CLAUDE.md) — that file is authoritative for all coding agents working in this repo. This file (requested by Grok 4.5 via OpenCode during a cross-model review — see [SUBMISSION.md](SUBMISSION.md#how-i-used-ai)) is intentionally a compressed subset kept around only so non-Claude agents have a minimal on-ramp.

## Quick-start commands

```bash
npm install && npm test              # offline, no API key
node index.js --help                 # no key required
node index.js "prompt"               # needs ANTHROPIC_API_KEY
node index.js --provider gemini "prompt"   # needs GEMINI_API_KEY
node index.js "/welcome-me"          # explicit skill activation
```

## Architecture (do not break)

| Layer | File | Role |
|---|---|---|
| CLI | `index.js` | flags, key preflight, REPL |
| Loop | `src/agent.js` | provider-agnostic `createSession` / `runTurn` |
| Spec | `src/skills.js` | discovery + validation + lazy body load |
| Tools | `src/tools.js` | Anthropic-shaped defs (`input_schema`); executors |
| Providers | `src/providers/*` | **only** place wire formats live |

**Skill matching is model-driven** via `use_skill` — no keyword/regex router.
**Stdout** = model answer only. **Stderr** = diagnostics. Keep that split.

Skills are discovered from 3 scopes: project (`cwd`, opt-in via `--trust-project`), user (home dir), built-in (package root). `.skills/` beats `.agents/skills/` on name conflicts.

The full conventions, invariants (lenient validation, rollback-on-failure, `escapeXmlAttr`, `[ERROR]` prefix for Gemini, `parseArgs`/`import.meta.url` guard), and provider contract are in [CLAUDE.md](CLAUDE.md).
