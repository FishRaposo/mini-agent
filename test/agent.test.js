/**
 * Tests for the agent loop, run against a fake SDK client (no API key).
 *
 * These cover the behavior the assignment grades: the system prompt carries
 * skill metadata only, skill bodies enter context exclusively through a
 * use_skill tool round-trip, and unrelated prompts never load them at all.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPrompt, runTurn, setClient } from "../src/agent.js";
import { discoverSkills } from "../src/skills.js";
import { endTurn, fakeClient, makeProject, toolUse } from "./helpers.js";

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

test("unrelated prompt: model answers directly, skill body never enters context", async () => {
  const skills = testSkills();
  const client = fakeClient([endTurn()]);
  setClient(client);

  const messages = await runTurn("what's the weather?", [], skills);

  assert.equal(client.requests.length, 1, "no tool round-trips");
  const request = client.requests[0];
  assert.ok(!JSON.stringify(request).includes(SECRET), "context is body-free");
  assert.equal(request.messages.at(-1).content, "what's the weather?");
  // History: the user prompt + the assistant reply, nothing else.
  assert.deepEqual(
    messages.map((m) => m.role),
    ["user", "assistant"]
  );
});

test("matching prompt: use_skill loads the body, and only then it enters context", async () => {
  const skills = testSkills();
  const client = fakeClient([
    toolUse({ name: "use_skill", input: { name: "my-skill" } }),
    endTurn(),
  ]);
  setClient(client);

  const messages = await runTurn("do the thing", [], skills);

  // First request: body absent. Second request: body present as a tool result.
  assert.ok(!JSON.stringify(client.requests[0]).includes(SECRET));
  assert.ok(JSON.stringify(client.requests[1]).includes(SECRET));

  const toolResult = messages.find((m) => Array.isArray(m.content))
    ? messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .find((b) => b.type === "tool_result")
    : null;
  assert.ok(toolResult, "a tool_result message must be in the history");
  assert.equal(toolResult.tool_use_id, "tu_1");
  assert.match(toolResult.content, new RegExp(SECRET));
  assert.notEqual(toolResult.is_error, true);
});

test("multiple tool calls in one response get results in order, in one message", async () => {
  const skills = testSkills();
  const client = fakeClient([
    toolUse(
      { name: "use_skill", input: { name: "my-skill" }, id: "tu_a" },
      { name: "use_skill", input: { name: "no-such-skill" }, id: "tu_b" }
    ),
    endTurn(),
  ]);
  setClient(client);

  const messages = await runTurn("do things", [], skills);
  const resultMessage = messages.find(
    (m) => m.role === "user" && Array.isArray(m.content)
  );

  assert.equal(resultMessage.content.length, 2);
  assert.deepEqual(
    resultMessage.content.map((b) => b.tool_use_id),
    ["tu_a", "tu_b"]
  );
  assert.match(resultMessage.content[1].content, /no skill named/);
});

test("a tool that throws becomes an is_error result and the loop continues", async () => {
  const skills = testSkills();
  const client = fakeClient([
    toolUse({ name: "read_file", input: { path: "does-not-exist.txt" } }),
    endTurn(),
  ]);
  setClient(client);

  const messages = await runTurn("read it", [], skills);
  const [result] = messages.find(
    (m) => m.role === "user" && Array.isArray(m.content)
  ).content;

  assert.equal(result.is_error, true);
  assert.match(result.content, /^Error:/);
  assert.equal(client.requests.length, 2, "loop must continue after the error");
});

test("the tool loop is capped so a looping model cannot run forever", async () => {
  const skills = testSkills();
  const client = fakeClient([
    toolUse({ name: "use_skill", input: { name: "my-skill" } }), // repeats forever
  ]);
  setClient(client);

  await runTurn("loop", [], skills);
  assert.ok(
    client.requests.length <= 15,
    `expected the cap to stop the loop, saw ${client.requests.length} requests`
  );
});

test("conversation history is preserved across turns", async () => {
  const skills = testSkills();
  const client = fakeClient([endTurn()]);
  setClient(client);

  const first = await runTurn("first question", [], skills);
  await runTurn("second question", first, skills);

  const lastRequest = client.requests.at(-1);
  const texts = JSON.stringify(lastRequest.messages);
  assert.match(texts, /first question/);
  assert.match(texts, /second question/);
});
