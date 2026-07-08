/**
 * The agent loop: any Provider (see providers/index.js) + tools, run until
 * the model finishes.
 *
 * Skill matching is model-driven, as the Agent Skills spec intends: the system
 * prompt carries only each skill's name + description (~100 tokens per skill),
 * and the model decides — from the description alone — whether a request
 * matches a skill. Only then does the `use_skill` tool bring the full
 * SKILL.md body into context. Unrelated prompts never load skill
 * instructions at all. This loop is provider-agnostic by construction: it
 * only ever calls session.step() and never touches a provider's wire format.
 */

import { createProvider } from "./providers/index.js";
import { buildTools, executeTool } from "./tools.js";

const MAX_ITERATIONS = 15; // safety cap on the tool loop

export function buildSystemPrompt(skills, { eager = false } = {}) {
  // Level 1 per spec: name + description only. With --eager (level 1.5), each
  // entry also carries the skill's activation hints ("When to Use" section,
  // compatibility) — still never the instructions body.
  const skillList = skills
    .map((s) => {
      let entry = `- ${s.name}: ${s.description}`;
      if (eager && s.hints) {
        const indented = s.hints.replace(/^/gm, "    ");
        entry += `\n  When to use:\n${indented}`;
      }
      return entry;
    })
    .join("\n");

  return `You are mini-agent, a coding agent running as a CLI in the user's \
current working directory. You can run shell commands, read files, and fetch \
URLs to get work done.

You have access to the following skills (per the Agent Skills specification):

${skillList}

Rules for using skills:
- If the user's request matches a skill's description, you MUST call the \
use_skill tool to load that skill's instructions BEFORE answering, and then \
follow those instructions exactly — including any required output format.
- If no skill matches the request, do NOT load any skill. Just help the user \
directly.
- Never activate more than one skill unless the task genuinely requires it.
- Never emit user-facing text before or between tool calls — no "let me \
check" narration. Gather what you need silently, then answer. If an activated \
skill requires a specific header or output format, your response must BEGIN \
with it, exactly as specified.`;
}

/**
 * Start a conversation against one provider. The returned session is a
 * long-lived handle: call runTurn() with it repeatedly (one-shot mode calls
 * it once; the REPL calls it per user message) and conversation history is
 * preserved automatically, since the provider's Session owns it internally —
 * callers never thread a message array themselves.
 *
 * `provider`, if given, is used directly instead of resolving `providerName`
 * through the registry — this is how tests inject a fake provider without
 * duplicating this function's setup logic.
 */
export function createSession(skills, { eager = false, providerName, provider } = {}) {
  provider ??= createProvider(providerName);
  const system = buildSystemPrompt(skills, { eager });
  const tools = buildTools(skills);
  const inner = provider.createSession({ system, tools });

  return {
    step: inner.step,
    providerName: provider.name,
    systemPromptChars: system.length,
    eager,
  };
}

/** Run one user turn to completion: repeatedly step the session, executing
 * any requested tool calls, until the model returns a final answer. */
export async function runTurn(session, userPrompt, skills, { verbose = false } = {}) {
  const activatedSkills = []; // skill bodies pulled into context this turn
  let input = userPrompt;

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const { toolCalls } = await session.step(input, {
      onText: (delta) => process.stdout.write(delta),
    });

    if (!toolCalls || toolCalls.length === 0) {
      process.stdout.write("\n");
      if (verbose) printContextReport(session, skills, activatedSkills);
      return;
    }

    // Execute every requested tool call and feed all results back together.
    const results = [];
    for (const call of toolCalls) {
      let content;
      let isError = false;
      try {
        content = await executeTool(call.name, call.input, skills);
      } catch (err) {
        content = `Error: ${err.message}`;
        isError = true;
      }
      if (call.name === "use_skill" && !isError) {
        activatedSkills.push({ name: call.input.name, chars: content.length });
      }
      results.push({ id: call.id, name: call.name, content, isError });
    }
    input = results;
  }

  console.error("\n[agent stopped: too many tool iterations]");
  if (verbose) printContextReport(session, skills, activatedSkills);
}

/**
 * Make progressive disclosure observable: show what skill content actually
 * entered the model's context this turn. On unrelated prompts this proves the
 * negative case — descriptions in, zero skill bodies loaded.
 */
function printContextReport(session, skills, activatedSkills) {
  const approxTokens = (chars) => Math.round(chars / 4); // rough heuristic
  const level1 = session.eager
    ? "name + description + activation hints (--eager) of"
    : "only the name + description of";

  console.error("\n[context report]");
  console.error(`  provider: ${session.providerName}`);
  console.error(
    `  level 1${session.eager ? ".5" : ""} — system prompt: ${session.systemPromptChars} chars ` +
      `(~${approxTokens(session.systemPromptChars)} tokens), containing ${level1} ` +
      `${skills.length} skill(s)`
  );
  if (activatedSkills.length === 0) {
    console.error("  level 2 — skill bodies loaded into context: none");
  } else {
    for (const { name, chars } of activatedSkills) {
      console.error(
        `  level 2 — skill body loaded: ${name} ` +
          `(${chars} chars, ~${approxTokens(chars)} tokens)`
      );
    }
  }
}
