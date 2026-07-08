/**
 * Shared test helpers: throwaway .skills/ fixtures and a fake Provider.
 *
 * fakeProvider() implements the same Provider/Session contract real
 * providers do (see src/providers/index.js): createSession({system, tools})
 * -> { step(input) -> {text, toolCalls} }. It's injected via createSession()'s
 * `provider` option, so runTurn() tests exercise the real production loop
 * against scripted, provider-agnostic responses — no SDK-shaped fixtures
 * needed. Every createSession() call and every step() call is recorded, so
 * tests can assert on exactly what a real provider would have been asked to
 * send (system, tools, and the sequence of turns).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Create a throwaway project root containing a skills tree (default .skills/). */
export function makeProject(skillFiles, baseDir = ".skills", root = null) {
  root ??= fs.mkdtempSync(path.join(os.tmpdir(), "mini-agent-test-"));
  for (const [dirName, content] of Object.entries(skillFiles)) {
    const dir = path.join(root, baseDir, dirName);
    fs.mkdirSync(dir, { recursive: true });
    if (content !== null) {
      fs.writeFileSync(path.join(dir, "SKILL.md"), content);
    }
  }
  return root;
}

/**
 * A fake provider that replays scripted { text, toolCalls } responses in
 * order, per session, per step. When the script runs out, the last response
 * repeats (useful for loop-cap tests).
 */
export function fakeProvider(responses) {
  const sessions = []; // one entry per createSession() call: { system, tools, steps }
  return {
    name: "fake",
    sessions,
    createSession({ system, tools }) {
      const record = { system, tools, steps: [] };
      sessions.push(record);
      return {
        async step(input) {
          record.steps.push(input);
          const i = Math.min(record.steps.length - 1, responses.length - 1);
          return responses[i];
        },
      };
    },
  };
}

/** A final assistant response (ends the agent loop). */
export function endTurn(text = "") {
  return { text, toolCalls: [] };
}

/** An assistant response requesting one or more tool calls. */
export function toolUse(...calls) {
  return {
    text: "",
    toolCalls: calls.map(({ name, input, id }, i) => ({ id: id ?? `tu_${i + 1}`, name, input })),
  };
}
