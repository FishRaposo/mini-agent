#!/usr/bin/env node
/**
 * mini-agent — a mini coding agent CLI implementing the Agent Skills spec.
 *
 * Usage:
 *   node index.js "your prompt"     one-shot mode
 *   node index.js                   interactive mode (REPL)
 *
 * Flags:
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
 */

import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { discoverSkills } from "./src/skills.js";
import { createSession, runTurn } from "./src/agent.js";
import { createProvider, PROVIDER_NAMES } from "./src/providers/index.js";

/** Pure so it's directly testable — see test/index.test.js. */
export function parseArgs(argv, env = process.env) {
  const BOOLEAN_FLAGS = new Set(["--verbose", "-v", "--eager"]);
  const verbose = argv.includes("--verbose") || argv.includes("-v");
  const eager = argv.includes("--eager");

  let providerName = env.MINI_AGENT_PROVIDER || "anthropic";
  const consumedIndices = new Set();
  const providerFlagIndex = argv.indexOf("--provider");
  if (providerFlagIndex !== -1) {
    providerName = argv[providerFlagIndex + 1]; // may be undefined if flag is last
    consumedIndices.add(providerFlagIndex);
    consumedIndices.add(providerFlagIndex + 1);
  }

  const promptArgs = argv.filter(
    (arg, i) => !consumedIndices.has(i) && !BOOLEAN_FLAGS.has(arg)
  );

  return { verbose, eager, providerName, prompt: promptArgs.join(" ").trim() };
}

async function main() {
  const { verbose, eager, providerName, prompt: oneShotPrompt } = parseArgs(
    process.argv.slice(2)
  );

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

  const skills = discoverSkills();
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
const isMainModule = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMainModule) {
  main().catch((err) => {
    console.error(`\nError: ${err.message}`);
    process.exitCode = 1; // avoid process.exit(): it can abort mid-stream teardown
  });
}
