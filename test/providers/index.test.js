/**
 * Tests for the provider registry/factory.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createProvider, PROVIDER_NAMES } from "../../src/providers/index.js";

test("PROVIDER_NAMES lists the known providers", () => {
  assert.deepEqual([...PROVIDER_NAMES].sort(), ["anthropic", "gemini"]);
});

test("createProvider resolves a known provider by name", () => {
  assert.equal(createProvider("gemini").name, "gemini");
  assert.equal(createProvider("anthropic").name, "anthropic");
});

test("createProvider defaults to anthropic (the assignment's required default)", () => {
  assert.equal(createProvider().name, "anthropic");
});

test("createProvider throws a clear, listing error for an unknown name", () => {
  assert.throws(() => createProvider("does-not-exist"), /Unknown provider "does-not-exist"/);
  assert.throws(() => createProvider("does-not-exist"), /anthropic/);
  assert.throws(() => createProvider("does-not-exist"), /gemini/);
});

test("resolving a provider does not require an API key (key checks are lazy)", () => {
  const hadKey = "ANTHROPIC_API_KEY" in process.env;
  const original = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    assert.doesNotThrow(() => createProvider("anthropic"));
  } finally {
    if (hadKey) process.env.ANTHROPIC_API_KEY = original;
  }
});
