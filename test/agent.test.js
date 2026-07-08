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
import { buildSystemPrompt, createSession, runTurn } from "../src/agent.js";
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

function testSkills() {
  return discoverSkills(makeProject({ "my-skill": TEST_SKILL }));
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
