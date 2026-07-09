#!/usr/bin/env node
/**
 * mini-agent — a mini coding agent CLI implementing the Agent Skills spec.
 *
 * Usage:
 *   node index.js "your prompt"     one-shot mode
 *   node index.js                   interactive mode (REPL)
 *
 * Flags:
 *   --help, -h         print usage and exit (no API key required)
 *   --verbose, -v      print a context report per turn, showing exactly which
 *                      skill content entered the model's context (proves the
 *                      progressive disclosure behavior)
 *   --eager            also pre-load each skill's activation hints (its "When
 *                      to Use" section and compatibility field) into the system
 *                      prompt — a "level 1.5" between the spec's metadata and
 *                      full instructions. Never loads instruction bodies.
 *   --provider <name>  which model backend to use (default: anthropic, per
 *                      the assignment's required Sonnet-powered behavior).
 *                      Same as setting MINI_AGENT_PROVIDER; the flag wins if
 *                      both are given. See SUBMISSION.md for why this exists.
 *   --trust-project    opt in to loading project-level skills (.skills/,
 *                      .agents/skills/ under the current working directory).
 *                      Same as setting MINI_AGENT_TRUST_PROJECT. Project
 *                      skills are untrusted by default since cwd may be an
 *                      arbitrary, possibly untrusted, codebase.
 */

import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { discoverAllSkills } from "./src/skills.js";
import { createSession, runTurn } from "./src/agent.js";
import { createProvider, PROVIDER_NAMES } from "./src/providers/index.js";

// Skills ship with the package — discover relative to this file, not cwd, so
// `node /path/to/mini-agent/index.js "..."` still finds .skills/. Tools
// (run_command, read_file) continue to use the user's cwd.
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));

const USAGE = `Usage:
  node index.js [flags] "your prompt"   one-shot mode
  node index.js [flags]                 interactive mode (REPL)

Flags:
  --help, -h              show this help and exit
  --verbose, -v           per-turn context report (progressive disclosure)
  --eager                 pre-load activation hints (level 1.5) into the system prompt
  --provider <name>       anthropic (default) or gemini
  --trust-project         opt in to loading project-level skills (.skills/, .agents/skills/)

Env:
  ANTHROPIC_API_KEY       required for --provider anthropic
  GEMINI_API_KEY          required for --provider gemini
  MINI_AGENT_PROVIDER     default provider when --provider is omitted
  MINI_AGENT_TRUST_PROJECT  set to trust project-level skills, same as --trust-project
  ANTHROPIC_MODEL         override Anthropic model (default: claude-sonnet-5)
  GEMINI_MODEL            override Gemini model (default: gemini-2.5-flash)
`;

/**
 * Parse a boolean-ish env var. Unset/empty is false; "0"/"false"/"no"/"off"
 * (case-insensitive) are explicitly false too; any other non-empty value is
 * true. Plain `Boolean(str)` would treat the string "false" as truthy, which
 * would silently defeat the entire point of an opt-out env var like
 * MINI_AGENT_TRUST_PROJECT.
 */
function isTruthyEnv(value) {
  if (!value) return false;
  return !["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

/** Pure so it's directly testable — see test/index.test.js. */
export function parseArgs(argv, env = process.env) {
  const BOOLEAN_FLAGS = new Set([
    "--verbose",
    "-v",
    "--eager",
    "--help",
    "-h",
    "--trust-project",
  ]);
  const verbose = argv.includes("--verbose") || argv.includes("-v");
  const eager = argv.includes("--eager");
  const help = argv.includes("--help") || argv.includes("-h");
  const trustProject =
    argv.includes("--trust-project") || isTruthyEnv(env.MINI_AGENT_TRUST_PROJECT);

  let providerName = env.MINI_AGENT_PROVIDER || "anthropic";
  let providerMissingValue = false;
  const consumedIndices = new Set();
  const providerFlagIndex = argv.indexOf("--provider");
  if (providerFlagIndex !== -1) {
    const value = argv[providerFlagIndex + 1];
    consumedIndices.add(providerFlagIndex);
    // A following flag (starts with -) is not a provider name.
    if (value === undefined || value.startsWith("-")) {
      providerMissingValue = true;
      providerName = null;
    } else {
      providerName = value;
      consumedIndices.add(providerFlagIndex + 1);
    }
  }

  const promptArgs = argv.filter(
    (arg, i) => !consumedIndices.has(i) && !BOOLEAN_FLAGS.has(arg)
  );

  return {
    verbose,
    eager,
    help,
    trustProject,
    providerName,
    providerMissingValue,
    prompt: promptArgs.join(" ").trim(),
  };
}

async function main() {
  const {
    verbose,
    eager,
    help,
    trustProject,
    providerName,
    providerMissingValue,
    prompt: oneShotPrompt,
  } = parseArgs(process.argv.slice(2));

  if (help) {
    process.stdout.write(USAGE);
    return;
  }

  if (providerMissingValue) {
    console.error(
      `Error: --provider requires a name. Available: ${PROVIDER_NAMES.join(", ")}`
    );
    process.exitCode = 1;
    return;
  }

  if (!PROVIDER_NAMES.includes(providerName)) {
    console.error(
      `Error: unknown provider "${providerName}". Available: ${PROVIDER_NAMES.join(", ")}`
    );
    process.exitCode = 1;
    return;
  }

  // Resolved once and reused for createSession() below — cheap (no I/O until
  // first use) and its requiredEnvVar is the single source of truth for the
  // preflight check, instead of a second hand-maintained map that could
  // silently drift from the provider registry.
  const provider = createProvider(providerName);
  if (provider.requiredEnvVar && !process.env[provider.requiredEnvVar]) {
    console.error(
      `Error: set the ${provider.requiredEnvVar} environment variable first ` +
        `(provider: ${providerName}).`
    );
    process.exitCode = 1;
    return;
  }

  const skills = discoverAllSkills({
    cwd: process.cwd(),
    home: os.homedir(),
    packageRoot: PACKAGE_ROOT,
    trustProject,
  });
  console.error(
    `[mini-agent] provider: ${providerName} | ${skills.length} skill(s) available: ` +
      (skills.map((s) => s.name).join(", ") || "none")
  );

  const session = createSession(skills, { eager, provider });

  if (oneShotPrompt) {
    await runTurn(session, oneShotPrompt, skills, { verbose });
    return;
  }

  // Interactive mode: the session preserves history across turns on its own.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.error('[mini-agent] interactive mode — type "exit" to quit\n');

  while (true) {
    const prompt = (await rl.question("you> ")).trim();
    if (!prompt) continue;
    if (prompt === "exit" || prompt === "quit") break;
    await runTurn(session, prompt, skills, { verbose });
    console.log();
  }
  rl.close();
}

// Only run the CLI when this file is executed directly — importing it (as
// test/index.test.js does, for parseArgs) must not trigger main().
// Resolve + normalize so Windows path casing / relative argv[1] still match.
const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMainModule) {
  main().catch((err) => {
    console.error(`\nError: ${err.message}`);
    process.exitCode = 1; // avoid process.exit(): it can abort mid-stream teardown
  });
}
