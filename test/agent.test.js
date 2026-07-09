/**
 * Tests for the agent loop, run against a fake Provider (no API key, no
 * network). This is the real production loop (createSession + runTurn) with
 * only the model backend swapped out — see helpers.js.
 *
 * These cover the behavior the assignment grades: the system prompt carries
 * skill metadata only, skill bodies enter context exclusively through a
 * use_skill tool round-trip, and unrelated prompts never load them at all.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPrompt, createSession, parseExplicitActivation, runTurn } from "../src/agent.js";
import { discoverSkills } from "../src/skills.js";
import { endTurn, fakeProvider, makeProject, toolUse } from "./helpers.js";

// A sentinel that must never appear in context unless the skill is activated.
const SECRET = "SECRET-INSTRUCTIONS-do-not-load-eagerly";

const TEST_SKILL = `---
name: my-skill
description: Does a thing. Use when the user asks for the thing.
---
# My Skill

## When to Use

- hint-marker: only visible in eager mode

## Instructions

${SECRET}
`;

// A second sentinel for a skill flagged disable-model-invocation: it must
// never appear in the model-visible catalog, but a user's explicit /token
// activation must still be able to reach it.
const HIDDEN_SECRET = "SECRET-HIDDEN-explicit-only-instructions";

const HIDDEN_SKILL = `---
name: hidden-skill
description: Hidden from the model catalog; explicit activation only.
disable-model-invocation: true
---
# Hidden Skill

${HIDDEN_SECRET}
`;

function testSkills() {
  return discoverSkills(makeProject({ "my-skill": TEST_SKILL }));
}

function testSkillsWithHidden() {
  return discoverSkills(makeProject({ "my-skill": TEST_SKILL, "hidden-skill": HIDDEN_SKILL }));
}

/** Capture every console.error call made during `fn`, joined by newline —
 * this is the only way to observe --verbose's context report, which writes
 * directly to stderr rather than returning anything. */
async function captureStderr(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines.join("\n");
}

test("system prompt carries metadata for every skill, never the body", () => {
  const skills = testSkills();
  const prompt = buildSystemPrompt(skills);

  assert.match(prompt, /my-skill/);
  assert.match(prompt, /Does a thing/);
  assert.ok(!prompt.includes(SECRET), "instructions body must not be in level 1");
});

test("eager mode adds activation hints to the system prompt — still not the body", () => {
  const skills = testSkills();
  const eager = buildSystemPrompt(skills, { eager: true });

  assert.match(eager, /When to use:/);
  assert.match(eager, /hint-marker: only visible in eager mode/);
  assert.ok(!eager.includes(SECRET), "eager must not leak instructions");
  assert.ok(
    !buildSystemPrompt(skills).includes("hint-marker"),
    "hints must appear only with eager on"
  );
});

test("buildSystemPrompt omits the skills catalog and rules entirely when there are no skills", () => {
  const prompt = buildSystemPrompt([]);

  assert.match(prompt, /You are mini-agent/, "base persona paragraph must still be present");
  assert.ok(
    !prompt.includes("You have access to"),
    "must not render an empty skills catalog header"
  );
  assert.ok(
    !prompt.includes("Rules for using skills"),
    "must not render skill rules when there are no skills to apply them to"
  );
});

test("createSession reports the injected provider's name", () => {
  const skills = testSkills();
  const session = createSession(skills, { provider: fakeProvider([endTurn()]) });
  assert.equal(session.providerName, "fake");
});

test("unrelated prompt: model answers directly, skill body never enters context", async () => {
  const skills = testSkills();
  const provider = fakeProvider([endTurn()]);
  const session = createSession(skills, { provider });

  await runTurn(session, "what's the weather?", skills);

  assert.equal(provider.sessions.length, 1, "one session, created once");
  const [record] = provider.sessions;
  assert.equal(record.steps.length, 1, "no tool round-trips");
  assert.ok(!JSON.stringify(record).includes(SECRET), "context is body-free");
  assert.equal(record.steps[0], "what's the weather?");
});

test("matching prompt: use_skill loads the body, and only then it enters context", async () => {
  const skills = testSkills();
  const provider = fakeProvider([
    toolUse({ name: "use_skill", input: { name: "my-skill" } }),
    endTurn(),
  ]);
  const session = createSession(skills, { provider });

  await runTurn(session, "do the thing", skills);

  const [record] = provider.sessions;
  // system + tools (bound once at session creation) must never carry the body.
  assert.ok(!JSON.stringify({ system: record.system, tools: record.tools }).includes(SECRET));
  // Step 1 is the raw user prompt: body absent. Step 2 is the tool results: body present.
  assert.ok(!JSON.stringify(record.steps[0]).includes(SECRET), "first step must be body-free");
  assert.ok(JSON.stringify(record.steps[1]).includes(SECRET), "second step must carry the body");

  const [result] = record.steps[1];
  assert.equal(result.id, "tu_1");
  assert.match(result.content, new RegExp(SECRET));
  assert.notEqual(result.isError, true);
});

test("disableModelInvocation skills are hidden entirely from the model-visible catalog", () => {
  const skills = testSkillsWithHidden();
  const provider = fakeProvider([endTurn()]);
  createSession(skills, { provider });

  const [record] = provider.sessions;
  assert.match(record.system, /my-skill/);
  assert.match(record.system, /Does a thing/);
  assert.ok(!record.system.includes("hidden-skill"), "hidden skill's name leaked into the system prompt");
  assert.ok(
    !record.system.includes("Hidden from the model catalog"),
    "hidden skill's description leaked into the system prompt"
  );

  const useSkillTool = record.tools.find((t) => t.name === "use_skill");
  assert.ok(useSkillTool, "use_skill tool must still exist for the visible skill");
  const enumValues = useSkillTool.input_schema.properties.name.enum;
  assert.ok(enumValues.includes("my-skill"));
  assert.ok(!enumValues.includes("hidden-skill"), "hidden skill must be absent from use_skill's enum");
});

test("multiple tool calls in one response get results in order, in one step", async () => {
  const skills = testSkills();
  const provider = fakeProvider([
    toolUse(
      { name: "use_skill", input: { name: "my-skill" }, id: "tu_a" },
      { name: "use_skill", input: { name: "no-such-skill" }, id: "tu_b" }
    ),
    endTurn(),
  ]);
  const session = createSession(skills, { provider });

  await runTurn(session, "do things", skills);

  const [record] = provider.sessions;
  const results = record.steps[1];
  assert.equal(results.length, 2);
  assert.deepEqual(results.map((r) => r.id), ["tu_a", "tu_b"]);
  assert.match(results[1].content, /no skill named/);
});

test("a tool that throws becomes an isError result and the loop continues", async () => {
  const skills = testSkills();
  const provider = fakeProvider([
    toolUse({ name: "read_file", input: { path: "does-not-exist.txt" } }),
    endTurn(),
  ]);
  const session = createSession(skills, { provider });

  await runTurn(session, "read it", skills);

  const [record] = provider.sessions;
  const [result] = record.steps[1];
  assert.equal(result.isError, true);
  assert.match(result.content, /^Error:/);
  assert.equal(record.steps.length, 2, "loop must continue after the error");
});

test("the tool loop is capped so a looping model cannot run forever", async () => {
  const skills = testSkills();
  const provider = fakeProvider([
    toolUse({ name: "use_skill", input: { name: "my-skill" } }), // repeats forever
  ]);
  const session = createSession(skills, { provider });

  await runTurn(session, "loop", skills);

  const [record] = provider.sessions;
  assert.ok(
    record.steps.length <= 15,
    `expected the cap to stop the loop, saw ${record.steps.length} steps`
  );
});

test("--verbose reports the provider, level 1, and zero loaded bodies on a miss", async () => {
  const skills = testSkills();
  const provider = fakeProvider([endTurn()]);
  const session = createSession(skills, { provider });

  const stderr = await captureStderr(() => runTurn(session, "what's the weather?", skills, { verbose: true }));

  assert.match(stderr, /\[context report\]/);
  assert.match(stderr, /provider: fake/);
  assert.match(stderr, /level 1 — system prompt: \d+ chars \(~\d+ tokens\), containing only the name \+ description of 1 skill\(s\)/);
  assert.match(stderr, /level 2 — skill bodies loaded into context: none/);
  assert.ok(!stderr.includes("level 1.5"), "must not claim level 1.5 when --eager was not used");
});

test("--verbose labels level 1.5 when --eager was used", async () => {
  const skills = testSkills();
  const provider = fakeProvider([endTurn()]);
  const session = createSession(skills, { provider, eager: true });

  const stderr = await captureStderr(() => runTurn(session, "what's the weather?", skills, { verbose: true }));

  assert.match(stderr, /level 1\.5 — system prompt: \d+ chars \(~\d+ tokens\), containing name \+ description \+ activation hints \(--eager\) of 1 skill\(s\)/);
});

test("--verbose's level 1 skill count reflects only the model-visible (non-hidden) skills, not the full list", async () => {
  const skills = testSkillsWithHidden(); // 2 total: 1 visible, 1 disable-model-invocation
  const provider = fakeProvider([endTurn()]);
  const session = createSession(skills, { provider });

  const stderr = await captureStderr(() =>
    runTurn(session, "what's the weather?", skills, { verbose: true })
  );

  assert.match(
    stderr,
    /level 1 — system prompt: \d+ chars \(~\d+ tokens\), containing only the name \+ description of 1 skill\(s\)/,
    `expected the report to count only the 1 visible skill, got: ${stderr}`
  );
  assert.ok(!stderr.includes("of 2 skill(s)"), "must not overstate the count with the hidden skill included");
});

test("--verbose marks a same-turn repeat use_skill call as deduped, distinct from the real load", async () => {
  const skills = testSkills();
  const provider = fakeProvider([
    toolUse({ name: "use_skill", input: { name: "my-skill" } }),
    toolUse({ name: "use_skill", input: { name: "my-skill" } }),
    endTurn(),
  ]);
  const session = createSession(skills, { provider });

  const stderr = await captureStderr(() =>
    runTurn(session, "do the thing twice", skills, { verbose: true })
  );

  assert.match(stderr, /level 2 — skill body loaded: my-skill \(\d+ chars, ~\d+ tokens\)/);
  assert.match(
    stderr,
    /level 2 — skill already active \(no new content loaded\): my-skill/,
    `expected the repeat activation to be reported distinctly, got: ${stderr}`
  );
});

test("--verbose marks an explicit re-activation of an already-active skill as deduped, not a fresh load", async () => {
  const skills = testSkills();
  const provider = fakeProvider([endTurn(), endTurn()]);
  const session = createSession(skills, { provider });

  await runTurn(session, "/my-skill do it", skills); // first activation: real load
  const stderr = await captureStderr(() =>
    runTurn(session, "/my-skill again", skills, { verbose: true })
  );

  assert.match(
    stderr,
    /level 2 — skill already active \(no new content loaded\): my-skill \(explicit\)/
  );
  assert.ok(
    !stderr.includes("skill body loaded: my-skill (explicit)"),
    "the deduped re-activation must not be reported as if fresh content was loaded"
  );
});

test("--verbose reports each activated skill's name and size at level 2", async () => {
  const skills = testSkills();
  const provider = fakeProvider([
    toolUse({ name: "use_skill", input: { name: "my-skill" } }),
    endTurn(),
  ]);
  const session = createSession(skills, { provider });

  const stderr = await captureStderr(() => runTurn(session, "do the thing", skills, { verbose: true }));

  assert.match(stderr, /level 2 — skill body loaded: my-skill \(\d+ chars, ~\d+ tokens\)/);
  assert.ok(!stderr.includes("loaded into context: none"));
});

test("conversation history is preserved across turns by reusing one session", async () => {
  const skills = testSkills();
  const provider = fakeProvider([endTurn(), endTurn()]);
  const session = createSession(skills, { provider });

  await runTurn(session, "first question", skills);
  await runTurn(session, "second question", skills);

  assert.equal(provider.sessions.length, 1, "must reuse one session, not create a new one per turn");
  const [record] = provider.sessions;
  assert.deepEqual(record.steps, ["first question", "second question"]);
});

test("use_skill dedup persists across turns on the same session", async () => {
  const skills = testSkills();
  const provider = fakeProvider([
    toolUse({ name: "use_skill", input: { name: "my-skill" } }),
    endTurn(),
    toolUse({ name: "use_skill", input: { name: "my-skill" } }),
    endTurn(),
  ]);
  const session = createSession(skills, { provider });

  await runTurn(session, "do the thing", skills);
  await runTurn(session, "do the thing again", skills);

  const [record] = provider.sessions;
  // steps: [0] turn1 prompt, [1] turn1 tool results (first activation),
  // [2] turn2 prompt, [3] turn2 tool results (repeat activation).
  assert.equal(record.steps.length, 4);
  assert.ok(
    JSON.stringify(record.steps[1]).includes(SECRET),
    "first activation must carry the full skill body"
  );
  assert.ok(
    !JSON.stringify(record.steps[3]).includes(SECRET),
    "second activation of the same skill must not repeat the body"
  );
  assert.match(JSON.stringify(record.steps[3]), /already activated/);
});

test("parseExplicitActivation matches a leading /skill-name token and captures the rest", () => {
  const skills = testSkills();
  const result = parseExplicitActivation("/my-skill do it", skills);

  assert.equal(result.skill.name, "my-skill");
  assert.equal(result.rest, "do it");
});

test("parseExplicitActivation returns null when the /token matches no known skill", () => {
  const skills = testSkills();
  assert.equal(parseExplicitActivation("/no-such-skill hi", skills), null);
});

test("parseExplicitActivation returns null for a prompt with no leading slash", () => {
  const skills = testSkills();
  assert.equal(parseExplicitActivation("just a prompt", skills), null);
});

test("parseExplicitActivation handles a bare skill name with no trailing text", () => {
  const skills = testSkills();
  const result = parseExplicitActivation("/my-skill", skills);

  assert.equal(result.skill.name, "my-skill");
  assert.equal(result.rest, "");
});

test("explicit /skill-name activation injects the skill body directly, with no use_skill round-trip", async () => {
  const skills = testSkills();
  const provider = fakeProvider([endTurn()]);
  const session = createSession(skills, { provider });

  await runTurn(session, "/my-skill do the thing", skills);

  const [record] = provider.sessions;
  assert.equal(record.steps.length, 1, "no tool round-trip is needed for explicit activation");
  assert.equal(typeof record.steps[0], "string", "first step input is a plain string");
  assert.match(record.steps[0], new RegExp(SECRET));
  assert.match(record.steps[0], /Now handle this request: do the thing/);
});

test("an unmatched /token falls through as an ordinary, unmodified prompt", async () => {
  const skills = testSkills();
  const provider = fakeProvider([endTurn()]);
  const session = createSession(skills, { provider });

  await runTurn(session, "/no-such-skill hello", skills);

  const [record] = provider.sessions;
  assert.equal(record.steps[0], "/no-such-skill hello", "prompt must pass through verbatim");
});

test("explicit activation reaches a disableModelInvocation skill even though it's hidden from the model", async () => {
  const skills = testSkillsWithHidden();
  const provider = fakeProvider([endTurn()]);
  const session = createSession(skills, { provider });

  await runTurn(session, "/hidden-skill do it", skills);

  const [record] = provider.sessions;
  assert.ok(!record.system.includes("hidden-skill"), "still invisible in the session's system prompt");
  assert.match(record.steps[0], new RegExp(HIDDEN_SECRET), "but explicit activation still injects its body");
});

test("dedup applies across paths: explicit activation then a model-driven use_skill call for the same skill", async () => {
  const skills = testSkills();
  const provider = fakeProvider([
    endTurn(), // turn 1: explicit activation short-circuits the loop after one step
    toolUse({ name: "use_skill", input: { name: "my-skill" } }),
    endTurn(),
  ]);
  const session = createSession(skills, { provider });

  await runTurn(session, "/my-skill do it", skills);
  await runTurn(session, "do the thing again", skills);

  const [record] = provider.sessions;
  assert.ok(record.steps[0].includes(SECRET), "explicit activation carries the full body");
  assert.equal(record.steps[1], "do the thing again");
  assert.ok(
    !JSON.stringify(record.steps[2]).includes(SECRET),
    "the model-driven use_skill call for the same skill must be deduped"
  );
  assert.match(JSON.stringify(record.steps[2]), /already activated/);
});

test("createSession + runTurn work end-to-end with an empty skills list (no crash, no catalog, no use_skill tool)", async () => {
  const provider = fakeProvider([endTurn("ok")]);
  const session = createSession([], { provider });

  await runTurn(session, "/foo bar", []);

  const [record] = provider.sessions;
  assert.ok(!record.system.includes("You have access to"), "no skills catalog rendered");
  assert.ok(
    !record.tools.some((t) => t.name === "use_skill"),
    "use_skill tool must be omitted when there are no skills"
  );
  assert.equal(
    record.steps[0],
    "/foo bar",
    "an unmatched /token must fall through unmodified when skills=[]"
  );
});

test("dedup applies across paths: a model-driven use_skill call then explicit activation for the same skill", async () => {
  const skills = testSkills();
  const provider = fakeProvider([
    toolUse({ name: "use_skill", input: { name: "my-skill" } }),
    endTurn(),
    endTurn(), // turn 2: explicit activation is deduped, single step to end the turn
  ]);
  const session = createSession(skills, { provider });

  await runTurn(session, "do the thing", skills);
  await runTurn(session, "/my-skill again", skills);

  const [record] = provider.sessions;
  assert.ok(
    JSON.stringify(record.steps[1]).includes(SECRET),
    "the first, model-driven activation carries the full body"
  );
  assert.equal(typeof record.steps[2], "string");
  assert.ok(
    !record.steps[2].includes(SECRET),
    "the second, explicit activation of the same skill must be deduped"
  );
  assert.match(record.steps[2], /already activated/);
});
