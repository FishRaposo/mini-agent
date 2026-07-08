/**
 * Tests for the Gemini provider adapter: does it correctly translate between
 * mini-agent's normalized Session contract and Gemini's OpenAI-compatible
 * wire format? A fake `fetch` is injected via
 * createGeminiProvider({ fetchImpl }) — no network, no API key.
 */

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createGeminiProvider } from "../../src/providers/gemini.js";

// Unlike the Anthropic provider (where injecting a fake `client` bypasses
// its key check entirely), this adapter checks GEMINI_API_KEY independently
// of the injected fetch — it's a real key requirement, not a transport
// detail. Tests that only care about translation logic need a placeholder
// key present; the one test that exercises the "unset" path removes it
// temporarily and restores this placeholder afterward.
const PLACEHOLDER_KEY = "test-key-not-real";
let hadKeyBefore;
let originalKey;

before(() => {
  hadKeyBefore = "GEMINI_API_KEY" in process.env;
  originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = PLACEHOLDER_KEY;
});

after(() => {
  if (hadKeyBefore) process.env.GEMINI_API_KEY = originalKey;
  else delete process.env.GEMINI_API_KEY;
});

/**
 * Mimics the global fetch() surface this adapter touches. A `responses`
 * entry that is an Error instance makes that call reject — for testing
 * failure/rollback behavior.
 */
function fakeFetch(responses) {
  const requests = [];
  const impl = async (url, opts) => {
    requests.push({ url, body: JSON.parse(opts.body) });
    const body = responses[Math.min(requests.length - 1, responses.length - 1)];
    if (body instanceof Error) throw body;
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { requests, impl };
}

test("translates a text-only OpenAI-shaped response into {text, toolCalls: []}", async () => {
  const { impl } = fakeFetch([{ choices: [{ message: { role: "assistant", content: "hello" } }] }]);
  const provider = createGeminiProvider({ fetchImpl: impl });
  const session = provider.createSession({ system: "sys", tools: [] });

  const result = await session.step("hi");
  assert.equal(result.text, "hello");
  assert.deepEqual(result.toolCalls, []);
});

test("translates tool_calls into normalized toolCalls with parsed input", async () => {
  const { impl } = fakeFetch([
    {
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", function: { name: "use_skill", arguments: '{"name":"x"}' } }],
          },
        },
      ],
    },
  ]);
  const provider = createGeminiProvider({ fetchImpl: impl });
  const session = provider.createSession({ system: "sys", tools: [] });

  const result = await session.step("hi");
  assert.deepEqual(result.toolCalls, [{ id: "c1", name: "use_skill", input: { name: "x" } }]);
});

test("translates Anthropic-shaped tool defs (input_schema) to OpenAI-shaped (parameters)", async () => {
  const { impl, requests } = fakeFetch([{ choices: [{ message: { content: "ok" } }] }]);
  const provider = createGeminiProvider({ fetchImpl: impl });
  const tools = [{ name: "t", description: "d", input_schema: { type: "object", properties: {} } }];
  const session = provider.createSession({ system: "sys", tools });

  await session.step("hi");

  assert.deepEqual(requests[0].body.tools, [
    { type: "function", function: { name: "t", description: "d", parameters: tools[0].input_schema } },
  ]);
});

test("sends the system prompt as the first message, exactly once across turns", async () => {
  const { impl, requests } = fakeFetch([
    { choices: [{ message: { content: "a" } }] },
    { choices: [{ message: { content: "b" } }] },
  ]);
  const provider = createGeminiProvider({ fetchImpl: impl });
  const session = provider.createSession({ system: "sys-prompt", tools: [] });

  await session.step("first");
  await session.step("second");

  const messages = requests[1].body.messages;
  assert.equal(messages[0].role, "system");
  assert.equal(messages[0].content, "sys-prompt");
  assert.equal(
    messages.filter((m) => m.role === "system").length,
    1,
    "system must appear once, not duplicated per turn"
  );
});

test("feeds tool results back as role:tool messages", async () => {
  const { impl, requests } = fakeFetch([{ choices: [{ message: { content: "done" } }] }]);
  const provider = createGeminiProvider({ fetchImpl: impl });
  const session = provider.createSession({ system: "sys", tools: [] });

  await session.step([{ id: "c1", name: "use_skill", content: "body text", isError: false }]);

  assert.deepEqual(requests[0].body.messages.at(-1), {
    role: "tool",
    tool_call_id: "c1",
    content: "body text",
  });
});

test("marks a failed tool result explicitly, since OpenAI tool messages have no error field", async () => {
  const { impl, requests } = fakeFetch([{ choices: [{ message: { content: "done" } }] }]);
  const provider = createGeminiProvider({ fetchImpl: impl });
  const session = provider.createSession({ system: "sys", tools: [] });

  await session.step([{ id: "c1", name: "read_file", content: "Error: ENOENT", isError: true }]);

  assert.deepEqual(requests[0].body.messages.at(-1), {
    role: "tool",
    tool_call_id: "c1",
    content: "[ERROR] Error: ENOENT",
  });
});

test("chains a tool_calls response into a tool-result step, sending correctly ordered messages", async () => {
  const { impl, requests } = fakeFetch([
    {
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", function: { name: "use_skill", arguments: '{"name":"x"}' } }],
          },
        },
      ],
    },
    { choices: [{ message: { content: "done" } }] },
  ]);
  const provider = createGeminiProvider({ fetchImpl: impl });
  const session = provider.createSession({ system: "sys", tools: [] });

  await session.step("do the thing");
  await session.step([{ id: "c1", name: "use_skill", content: "skill body", isError: false }]);

  const sentOnSecondCall = requests[1].body.messages;
  assert.deepEqual(
    sentOnSecondCall.map((m) => m.role),
    ["system", "user", "assistant", "tool"],
    "history must be system, user, assistant (with tool_calls), tool — not skip or duplicate"
  );
  assert.equal(sentOnSecondCall[1].content, "do the thing");
  assert.deepEqual(sentOnSecondCall[2].tool_calls, [
    { id: "c1", function: { name: "use_skill", arguments: '{"name":"x"}' } },
  ]);
  assert.deepEqual(sentOnSecondCall[3], {
    role: "tool",
    tool_call_id: "c1",
    content: "skill body",
  });
});

test("rolls back the pushed message when a call fails, so the session stays valid", async () => {
  const { impl, requests } = fakeFetch([
    new Error("simulated network failure"),
    { choices: [{ message: { content: "ok" } }] },
  ]);
  const provider = createGeminiProvider({ fetchImpl: impl });
  const session = provider.createSession({ system: "sys-prompt", tools: [] });

  await assert.rejects(session.step("first attempt"), /simulated network failure/);
  await session.step("second attempt");

  const sentOnSecondCall = requests[1].body.messages;
  assert.deepEqual(
    sentOnSecondCall,
    [
      { role: "system", content: "sys-prompt" },
      { role: "user", content: "second attempt" },
    ],
    "the failed first attempt must not leave an orphaned message behind"
  );
});

test("handles a response with both non-empty text and tool_calls independently", async () => {
  const { impl } = fakeFetch([
    {
      choices: [
        {
          message: {
            role: "assistant",
            content: "narrating before calling a tool",
            tool_calls: [{ id: "c1", function: { name: "use_skill", arguments: "{}" } }],
          },
        },
      ],
    },
  ]);
  const provider = createGeminiProvider({ fetchImpl: impl });
  const session = provider.createSession({ system: "sys", tools: [] });

  const result = await session.step("hi");
  assert.equal(result.text, "narrating before calling a tool");
  assert.deepEqual(result.toolCalls, [{ id: "c1", name: "use_skill", input: {} }]);
});

test("throws a clear error when GEMINI_API_KEY is unset", async () => {
  const original = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const { impl } = fakeFetch([{ choices: [{ message: { content: "x" } }] }]);
    const provider = createGeminiProvider({ fetchImpl: impl });
    const session = provider.createSession({ system: "sys", tools: [] });
    await assert.rejects(session.step("hi"), /GEMINI_API_KEY/);
  } finally {
    if (original !== undefined) process.env.GEMINI_API_KEY = original;
  }
});

test("surfaces non-OK HTTP responses as a descriptive error", async () => {
  const fetchImpl = async () => ({ ok: false, status: 429, text: async () => "rate limited" });
  const provider = createGeminiProvider({ fetchImpl });
  const session = provider.createSession({ system: "sys", tools: [] });

  await assert.rejects(session.step("hi"), /429/);
});
