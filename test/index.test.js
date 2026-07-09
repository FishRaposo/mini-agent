/**
 * Tests for index.js's CLI argument parsing (parseArgs), exported specifically
 * so this logic — provider precedence, flag consumption, prompt assembly —
 * is testable without spawning the CLI as a subprocess.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../index.js";

test("defaults to the anthropic provider with no flags or env var", () => {
  const result = parseArgs(["hello", "there"], {});
  assert.equal(result.providerName, "anthropic");
  assert.equal(result.prompt, "hello there");
  assert.equal(result.verbose, false);
  assert.equal(result.eager, false);
  assert.equal(result.help, false);
  assert.equal(result.providerMissingValue, false);
});

test("MINI_AGENT_PROVIDER env var sets the provider", () => {
  const result = parseArgs(["hi"], { MINI_AGENT_PROVIDER: "gemini" });
  assert.equal(result.providerName, "gemini");
});

test("--provider flag wins over MINI_AGENT_PROVIDER when both are given", () => {
  const result = parseArgs(["--provider", "gemini", "hi"], { MINI_AGENT_PROVIDER: "anthropic" });
  assert.equal(result.providerName, "gemini");
});

test("--provider's value is removed from the prompt regardless of position", () => {
  const before = parseArgs(["--provider", "gemini", "hello", "there"], {});
  assert.equal(before.prompt, "hello there");

  const after = parseArgs(["hello", "there", "--provider", "gemini"], {});
  assert.equal(after.prompt, "hello there");
});

test("boolean flags (--verbose, -v, --eager, --help) are consumed and never leak into the prompt", () => {
  const result = parseArgs(["--verbose", "--eager", "--help", "hello", "there"], {});
  assert.equal(result.verbose, true);
  assert.equal(result.eager, true);
  assert.equal(result.help, true);
  assert.equal(result.prompt, "hello there");
});

test("-v is equivalent to --verbose", () => {
  assert.equal(parseArgs(["-v"], {}).verbose, true);
});

test("-h is equivalent to --help", () => {
  assert.equal(parseArgs(["-h"], {}).help, true);
});

test("flags and --provider can be interleaved with the prompt in any order", () => {
  const result = parseArgs(["hello", "--verbose", "--provider", "gemini", "there", "--eager"], {});
  assert.equal(result.providerName, "gemini");
  assert.equal(result.verbose, true);
  assert.equal(result.eager, true);
  assert.equal(result.prompt, "hello there");
});

test("no prompt args yields an empty prompt string (signals interactive mode)", () => {
  assert.equal(parseArgs([], {}).prompt, "");
  assert.equal(parseArgs(["--verbose"], {}).prompt, "");
});

test("--provider as the last arg with no value is flagged, not a crash", () => {
  // main() prints a clear "requires a name" error — parseArgs must not throw.
  const result = parseArgs(["--provider"], {});
  assert.equal(result.providerName, null);
  assert.equal(result.providerMissingValue, true);
});

test("--provider followed by another flag is treated as a missing value", () => {
  const result = parseArgs(["--provider", "--verbose", "hi"], {});
  assert.equal(result.providerMissingValue, true);
  assert.equal(result.providerName, null);
  assert.equal(result.verbose, true);
  assert.equal(result.prompt, "hi");
});

test("defaults trustProject to false with neither --trust-project nor the env var", () => {
  const result = parseArgs(["hello"], {});
  assert.equal(result.trustProject, false);
});

test("--trust-project sets trustProject true and is stripped from the prompt", () => {
  const result = parseArgs(["--trust-project", "hello", "there"], {});
  assert.equal(result.trustProject, true);
  assert.equal(result.prompt, "hello there");
});

test("MINI_AGENT_TRUST_PROJECT env var sets trustProject true", () => {
  const result = parseArgs(["hi"], { MINI_AGENT_TRUST_PROJECT: "1" });
  assert.equal(result.trustProject, true);
});

test("MINI_AGENT_TRUST_PROJECT treats falsy-looking string values as false, not just Boolean() truthiness", () => {
  for (const falsy of ["false", "False", "FALSE", "0", "no", "off"]) {
    const result = parseArgs(["hi"], { MINI_AGENT_TRUST_PROJECT: falsy });
    assert.equal(
      result.trustProject,
      false,
      `MINI_AGENT_TRUST_PROJECT="${falsy}" must be treated as disabled, not enabled`
    );
  }
});

test("MINI_AGENT_TRUST_PROJECT treats other non-empty values as true", () => {
  for (const truthy of ["true", "yes", "on", "1"]) {
    const result = parseArgs(["hi"], { MINI_AGENT_TRUST_PROJECT: truthy });
    assert.equal(result.trustProject, true, `MINI_AGENT_TRUST_PROJECT="${truthy}" must enable trust`);
  }
});

test("--trust-project and other flags/prompt words can be interleaved in any order", () => {
  const result = parseArgs(
    ["hello", "--verbose", "--trust-project", "--provider", "gemini", "there", "--eager"],
    {}
  );
  assert.equal(result.trustProject, true);
  assert.equal(result.providerName, "gemini");
  assert.equal(result.verbose, true);
  assert.equal(result.eager, true);
  assert.equal(result.prompt, "hello there");
});
