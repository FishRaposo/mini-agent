/**
 * Tests for the tool layer: definitions handed to the model and the
 * executors behind them. Runs offline; fetch is stubbed, shell commands
 * use `node -e` so they work on any platform with Node installed.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildTools, executeTool } from "../src/tools.js";
import { discoverSkills } from "../src/skills.js";
import { makeProject } from "./helpers.js";

const SKILL = `---
name: my-skill
description: Does a thing.
---
# Body

The instructions.
`;

function testSkills() {
  return discoverSkills(makeProject({ "my-skill": SKILL }));
}

// --- tool definitions ---

test("use_skill is offered with an enum of exactly the discovered skill names", () => {
  const tools = buildTools(testSkills());
  const useSkill = tools.find((t) => t.name === "use_skill");

  assert.ok(useSkill);
  assert.deepEqual(useSkill.input_schema.properties.name.enum, ["my-skill"]);
});

test("use_skill is omitted when no skills are installed", () => {
  const names = buildTools([]).map((t) => t.name);
  assert.ok(!names.includes("use_skill"));
  assert.deepEqual(names, ["run_command", "read_file", "fetch_url"]);
});

test("use_skill is listed first when skills are present", () => {
  const names = buildTools(testSkills()).map((t) => t.name);
  assert.deepEqual(names, ["use_skill", "run_command", "read_file", "fetch_url"]);
});

// --- use_skill executor ---

test("use_skill returns the skill's instruction body", async () => {
  const skills = testSkills();
  const result = await executeTool("use_skill", { name: "my-skill" }, skills);
  assert.match(result, /The instructions\./);
});

test("use_skill reports unknown skills instead of throwing", async () => {
  const result = await executeTool("use_skill", { name: "nope" }, testSkills());
  assert.match(result, /no skill named "nope"/);
});

// --- run_command executor ---

test("run_command returns command output", async () => {
  const result = await executeTool(
    "run_command",
    { command: `node -e "console.log('hello from a command')"` },
    []
  );
  assert.match(result, /hello from a command/);
});

test("run_command combines stdout and stderr on success, not just on failure", async () => {
  const result = await executeTool(
    "run_command",
    { command: `node -e "console.error('stderr line'); console.log('stdout line')"` },
    []
  );
  assert.match(result, /stdout line/);
  assert.match(result, /stderr line/);
});

test("run_command reports failures with the command's output", async () => {
  const result = await executeTool(
    "run_command",
    { command: `node -e "console.error('boom'); process.exit(3)"` },
    []
  );
  assert.match(result, /^Command failed:/);
  assert.match(result, /boom/);
});

test("run_command combines partial stdout with stderr on failure", async () => {
  const result = await executeTool(
    "run_command",
    { command: `node -e "console.log('partial out'); console.error('boom'); process.exit(3)"` },
    []
  );
  assert.match(result, /^Command failed:/);
  assert.match(result, /partial out/);
  assert.match(result, /boom/);
});

test("run_command labels empty output instead of returning nothing", async () => {
  const result = await executeTool("run_command", { command: `node -e ""` }, []);
  assert.equal(result, "(command produced no output)");
});

test("run_command truncates oversized output to protect context", async () => {
  const result = await executeTool(
    "run_command",
    { command: `node -e "process.stdout.write('x'.repeat(30000))"` },
    []
  );
  assert.ok(result.length < 30000, "output must be truncated");
  assert.match(result, /\(output truncated\)$/);
});

// --- read_file executor ---

test("read_file returns file contents relative to cwd", async () => {
  const root = makeProject({});
  const file = path.join(root, "note.txt");
  fs.writeFileSync(file, "file contents here");

  const result = await executeTool("read_file", { path: file }, []);
  assert.equal(result, "file contents here");
});

test("read_file throws on a missing file (the loop reports it as is_error)", async () => {
  await assert.rejects(
    executeTool("read_file", { path: "no/such/file.txt" }, []),
    /ENOENT/
  );
});

// --- fetch_url executor ---

test("fetch_url returns the response text", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => "page text" });

  const result = await executeTool("fetch_url", { url: "https://example.com" }, []);
  assert.equal(result, "page text");
});

test("fetch_url reports HTTP errors", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  globalThis.fetch = async () => ({ ok: false, status: 404, text: async () => "" });

  const result = await executeTool("fetch_url", { url: "https://example.com/x" }, []);
  assert.equal(result, "Fetch failed: HTTP 404");
});

test("fetch_url reports a timeout instead of hanging forever", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  globalThis.fetch = async (url, opts) => {
    assert.ok(opts.signal instanceof AbortSignal, "a timeout AbortSignal must be passed to fetch");
    const err = new Error("This operation was aborted");
    err.name = "AbortError";
    throw err;
  };

  const result = await executeTool("fetch_url", { url: "https://example.com" }, []);
  assert.equal(result, "Fetch failed: timed out after 30s");
});

test("fetch_url truncates oversized responses to protect context", async (t) => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const bigText = "x".repeat(30000);
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => bigText });

  const result = await executeTool("fetch_url", { url: "https://example.com" }, []);
  assert.ok(result.length < 30000, "output must be truncated");
  assert.match(result, /\(output truncated\)$/);
});

// --- unknown tool ---

test("unknown tool names are reported, not thrown", async () => {
  const result = await executeTool("teleport", {}, []);
  assert.match(result, /unknown tool "teleport"/);
});
