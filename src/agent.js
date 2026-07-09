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
import { buildTools, executeTool, formatSkillContent } from "./tools.js";

const MAX_ITERATIONS = 15; // safety cap on the tool loop

export function buildSystemPrompt(skills, { eager = false } = {}) {
  const base = `You are mini-agent, a coding agent running as a CLI in the user's \
current working directory. You can run shell commands, read files, and fetch \
URLs to get work done.`;

  // Per the guide: when there are no skills, don't show an empty catalog or
  // rules block — an empty "You have access to the following skills" section
  // would confuse the model into thinking skills exist when none do.
  if (skills.length === 0) return base;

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

  return `${base}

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
  // Per the guide's "Filtering" section: hide skills flagged
  // disable-model-invocation entirely from the model-visible catalog, rather
  // than listing them and blocking at activation time. Such skills remain
  // reachable only via explicit user activation (parseExplicitActivation),
  // which is always called with the full, unfiltered skills list.
  const visibleSkills = skills.filter((s) => !s.disableModelInvocation);
  const system = buildSystemPrompt(visibleSkills, { eager });
  const tools = buildTools(visibleSkills);
  const inner = provider.createSession({ system, tools });

  return {
    step: inner.step,
    providerName: provider.name,
    systemPromptChars: system.length,
    eager,
    activatedSkillNames: new Set(),
  };
}

/**
 * Recognize a user prompt that explicitly requests a skill by name, per the
 * guide's "User-explicit activation" pattern: a leading `/skill-name` token.
 * Only a token that exactly matches a real, discovered skill name triggers
 * activation — an unmatched `/token` (e.g. a file path the user pasted) is
 * NOT an error, it just falls through as an ordinary prompt, since blocking
 * on it would break legitimate slash-prefixed input.
 *
 * Must be called with the FULL, unfiltered skills list (not the
 * model-visible subset): disable-model-invocation skills can't be
 * auto-triggered by the model, but a user can still explicitly ask for them.
 */
export function parseExplicitActivation(prompt, skills) {
  const match = /^\/(\S+)[ \t]*([\s\S]*)$/.exec(prompt);
  if (!match) return null;
  const [, name, rest] = match;
  const skill = skills.find((s) => s.name === name);
  if (!skill) return null;
  return { skill, rest: rest.trim() };
}

/** Run one user turn to completion: repeatedly step the session, executing
 * any requested tool calls, until the model returns a final answer. */
export async function runTurn(session, userPrompt, skills, { verbose = false } = {}) {
  const activatedSkills = []; // skill bodies pulled into context this turn
  let input = userPrompt;

  const explicit = parseExplicitActivation(userPrompt, skills);
  if (explicit) {
    const { skill, rest } = explicit;
    let injected;
    const alreadyActive = session.activatedSkillNames.has(skill.name);
    if (alreadyActive) {
      injected =
        `The "${skill.name}" skill was already activated earlier in this ` +
        `conversation — its instructions are already in context.`;
    } else {
      injected = formatSkillContent(skill);
      session.activatedSkillNames.add(skill.name);
    }
    console.error(`\n[skill activated (explicit): ${skill.name}]`);
    activatedSkills.push({
      name: skill.name,
      chars: injected.length,
      explicit: true,
      deduped: alreadyActive,
    });
    input = rest
      ? `${injected}\n\nNow handle this request: ${rest}`
      : `${injected}\n\nFollow the skill's instructions above.`;
  }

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
      // Captured BEFORE execution: executeTool() adds the name to this same
      // set as a side effect of a real (non-deduped) load, so this is the
      // only point where "was it already active" can still be observed.
      const alreadyActive =
        call.name === "use_skill" && session.activatedSkillNames.has(call.input?.name);
      try {
        content = await executeTool(call.name, call.input, skills, {
          activatedSkillNames: session.activatedSkillNames,
        });
      } catch (err) {
        content = `Error: ${err.message}`;
        isError = true;
      }
      if (call.name === "use_skill" && !isError) {
        activatedSkills.push({
          name: call.input.name,
          chars: content.length,
          deduped: alreadyActive,
        });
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
  // Must match createSession()'s filtering exactly: disable-model-invocation
  // skills never enter the system prompt, so the report's level-1 count has
  // to reflect that same subset, not the full (possibly larger) skills list
  // the caller passes in for explicit-activation purposes.
  const visibleSkillCount = skills.filter((s) => !s.disableModelInvocation).length;

  console.error("\n[context report]");
  console.error(`  provider: ${session.providerName}`);
  console.error(
    `  level 1${session.eager ? ".5" : ""} — system prompt: ${session.systemPromptChars} chars ` +
      `(~${approxTokens(session.systemPromptChars)} tokens), containing ${level1} ` +
      `${visibleSkillCount} skill(s)`
  );
  if (activatedSkills.length === 0) {
    console.error("  level 2 — skill bodies loaded into context: none");
  } else {
    for (const { name, chars, explicit, deduped } of activatedSkills) {
      const suffix = explicit ? " (explicit)" : "";
      if (deduped) {
        // A no-op re-activation: no fresh skill body actually entered
        // context, so this must never be printed identically to a real load.
        console.error(`  level 2 — skill already active (no new content loaded): ${name}${suffix}`);
      } else {
        console.error(
          `  level 2 — skill body loaded: ${name}${suffix} ` +
            `(${chars} chars, ~${approxTokens(chars)} tokens)`
        );
      }
    }
  }
}
