/**
 * The agent loop: Claude (Sonnet) + tools, run until the model finishes.
 *
 * Skill matching is model-driven, as the Agent Skills spec intends: the system
 * prompt carries only each skill's name + description (~100 tokens per skill),
 * and Claude decides — from the description alone — whether a request matches
 * a skill. Only then does the `use_skill` tool bring the full SKILL.md body
 * into context. Unrelated prompts never load skill instructions at all.
 */

import Anthropic from "@anthropic-ai/sdk";
import { buildTools, executeTool } from "./tools.js";

const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5";
const MAX_TOKENS = 8192;
const MAX_ITERATIONS = 15; // safety cap on the tool loop

let client;
function getClient() {
  client ??= new Anthropic(); // reads ANTHROPIC_API_KEY from the environment
  return client;
}

/** Test seam: inject a fake SDK client so the loop can run without an API key. */
export function setClient(fake) {
  client = fake;
}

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
 * Run one user turn through the agent loop. Streams assistant text to stdout
 * and returns the updated conversation history.
 */
export async function runTurn(
  userPrompt,
  history,
  skills,
  { verbose = false, eager = false } = {}
) {
  const tools = buildTools(skills);
  const systemPrompt = buildSystemPrompt(skills, { eager });
  const messages = [...history, { role: "user", content: userPrompt }];
  const activatedSkills = []; // skill bodies pulled into context this turn

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const stream = getClient().messages.stream({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      system: systemPrompt,
      tools,
      messages,
    });

    stream.on("text", (delta) => process.stdout.write(delta));
    const response = await stream.finalMessage();
    messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason !== "tool_use") {
      process.stdout.write("\n");
      if (verbose) printContextReport(systemPrompt, skills, activatedSkills, eager);
      return messages;
    }

    // Execute every tool call in this response and send all results back
    // together in a single user message.
    const toolResults = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      let result;
      let isError = false;
      try {
        result = await executeTool(block.name, block.input, skills);
      } catch (err) {
        result = `Error: ${err.message}`;
        isError = true;
      }
      if (block.name === "use_skill" && !isError) {
        activatedSkills.push({ name: block.input.name, chars: result.length });
      }
      toolResults.push({
        type: "tool_result",
        tool_use_id: block.id,
        content: result,
        is_error: isError,
      });
    }
    messages.push({ role: "user", content: toolResults });
  }

  console.error("\n[agent stopped: too many tool iterations]");
  if (verbose) printContextReport(systemPrompt, skills, activatedSkills, eager);
  return messages;
}

/**
 * Make progressive disclosure observable: show what skill content actually
 * entered the model's context this turn. On unrelated prompts this proves the
 * negative case — descriptions in, zero skill bodies loaded.
 */
function printContextReport(systemPrompt, skills, activatedSkills, eager) {
  const approxTokens = (chars) => Math.round(chars / 4); // rough heuristic
  const level1 = eager
    ? "name + description + activation hints (--eager) of"
    : "only the name + description of";

  console.error("\n[context report]");
  console.error(
    `  level 1${eager ? ".5" : ""} — system prompt: ${systemPrompt.length} chars ` +
      `(~${approxTokens(systemPrompt.length)} tokens), containing ${level1} ` +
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
