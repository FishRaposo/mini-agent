#!/usr/bin/env node
/**
 * mini-agent — a mini coding agent CLI implementing the Agent Skills spec.
 *
 * Usage:
 *   node index.js "your prompt"     one-shot mode
 *   node index.js                   interactive mode (REPL)
 *
 * Flags:
 *   --verbose, -v    print a context report per turn, showing exactly which
 *                    skill content entered the model's context (proves the
 *                    progressive disclosure behavior)
 *   --eager          also pre-load each skill's activation hints (its "When
 *                    to Use" section and compatibility field) into the system
 *                    prompt — a "level 1.5" between the spec's metadata and
 *                    full instructions. Never loads instruction bodies.
 */

import readline from "node:readline/promises";
import { discoverSkills } from "./src/skills.js";
import { runTurn } from "./src/agent.js";

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("Error: set the ANTHROPIC_API_KEY environment variable first.");
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const FLAGS = new Set(["--verbose", "-v", "--eager"]);
  const verbose = args.includes("--verbose") || args.includes("-v");
  const eager = args.includes("--eager");
  const promptArgs = args.filter((a) => !FLAGS.has(a));

  const skills = discoverSkills();
  console.error(
    `[mini-agent] ${skills.length} skill(s) available: ` +
      (skills.map((s) => s.name).join(", ") || "none")
  );

  const oneShotPrompt = promptArgs.join(" ").trim();
  if (oneShotPrompt) {
    await runTurn(oneShotPrompt, [], skills, { verbose, eager });
    return;
  }

  // Interactive mode: keep conversation history across turns.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let history = [];
  console.error('[mini-agent] interactive mode — type "exit" to quit\n');

  while (true) {
    const prompt = (await rl.question("you> ")).trim();
    if (!prompt) continue;
    if (prompt === "exit" || prompt === "quit") break;
    history = await runTurn(prompt, history, skills, { verbose, eager });
    console.log();
  }
  rl.close();
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exitCode = 1; // avoid process.exit(): it can abort mid-stream teardown
});
