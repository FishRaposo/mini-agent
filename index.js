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
import { discoverSkills } from "./src/skills.js";
import { createSession, runTurn } from "./src/agent.js";
import { PROVIDER_NAMES } from "./src/providers/index.js";

const REQUIRED_ENV_VAR = { anthropic: "ANTHROPIC_API_KEY", gemini: "GEMINI_API_KEY" };

async function main() {
  const args = process.argv.slice(2);
  const BOOLEAN_FLAGS = new Set(["--verbose", "-v", "--eager"]);
  const verbose = args.includes("--verbose") || args.includes("-v");
  const eager = args.includes("--eager");

  let providerName = process.env.MINI_AGENT_PROVIDER || "anthropic";
  const consumedIndices = new Set();
  const providerFlagIndex = args.indexOf("--provider");
  if (providerFlagIndex !== -1) {
    providerName = args[providerFlagIndex + 1];
    consumedIndices.add(providerFlagIndex);
    consumedIndices.add(providerFlagIndex + 1);
  }

  if (!PROVIDER_NAMES.includes(providerName)) {
    console.error(
      `Error: unknown provider "${providerName}". Available: ${PROVIDER_NAMES.join(", ")}`
    );
    process.exitCode = 1;
    return;
  }

  const requiredVar = REQUIRED_ENV_VAR[providerName];
  if (requiredVar && !process.env[requiredVar]) {
    console.error(
      `Error: set the ${requiredVar} environment variable first (provider: ${providerName}).`
    );
    process.exitCode = 1;
    return;
  }

  const promptArgs = args.filter(
    (arg, i) => !consumedIndices.has(i) && !BOOLEAN_FLAGS.has(arg)
  );

  const skills = discoverSkills();
  console.error(
    `[mini-agent] provider: ${providerName} | ${skills.length} skill(s) available: ` +
      (skills.map((s) => s.name).join(", ") || "none")
  );

  const session = createSession(skills, { eager, providerName });

  const oneShotPrompt = promptArgs.join(" ").trim();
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

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exitCode = 1; // avoid process.exit(): it can abort mid-stream teardown
});
