/**
 * Tests for the skills layer: discovery, frontmatter parsing, and the
 * validation rules from the Agent Skills specification.
 *
 * Runs offline (no API key needed): `npm test`
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  discoverSkills,
  extractActivationHints,
  loadSkillInstructions,
} from "../src/skills.js";
import { makeProject } from "./helpers.js";

const VALID_SKILL = `---
name: my-skill
description: Does a thing. Use when the user asks for the thing.
---

# My Skill

Step-by-step instructions go here.
`;

test("discovers a valid skill and exposes only its metadata", () => {
  const root = makeProject({ "my-skill": VALID_SKILL });
  const skills = discoverSkills(root);

  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "my-skill");
  assert.match(skills[0].description, /Does a thing/);
  // Progressive disclosure: discovery must not carry the instructions body.
  assert.ok(!("body" in skills[0]) && !("instructions" in skills[0]));
});

test("loads the SKILL.md body only on demand, without frontmatter", () => {
  const root = makeProject({ "my-skill": VALID_SKILL });
  const [skill] = discoverSkills(root);
  const body = loadSkillInstructions(skill);

  assert.match(body, /^# My Skill/);
  assert.match(body, /Step-by-step instructions/);
  assert.ok(!body.includes("---"), "frontmatter must be stripped");
});

test("returns an empty list when .skills/ does not exist", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mini-agent-test-"));
  assert.deepEqual(discoverSkills(root), []);
});

test("ignores directories without a SKILL.md", () => {
  const root = makeProject({ "not-a-skill": null });
  assert.deepEqual(discoverSkills(root), []);
});

test("rejects a name that does not match the directory name", () => {
  const root = makeProject({
    "some-dir": VALID_SKILL, // frontmatter says "my-skill"
  });
  assert.deepEqual(discoverSkills(root), []);
});

test("rejects invalid name formats from the spec", () => {
  const invalidNames = [
    "My-Skill", // uppercase
    "my--skill", // consecutive hyphens
    "-my-skill", // leading hyphen
    "my-skill-", // trailing hyphen
    "a".repeat(65), // too long
  ];
  for (const name of invalidNames) {
    const root = makeProject({
      [name]: `---\nname: ${name}\ndescription: test skill\n---\nbody`,
    });
    assert.deepEqual(discoverSkills(root), [], `"${name}" should be rejected`);
  }
});

test("rejects a missing or oversized description", () => {
  const noDescription = makeProject({
    "my-skill": "---\nname: my-skill\n---\nbody",
  });
  assert.deepEqual(discoverSkills(noDescription), []);

  const tooLong = makeProject({
    "my-skill": `---\nname: my-skill\ndescription: ${"x".repeat(1025)}\n---\nbody`,
  });
  assert.deepEqual(discoverSkills(tooLong), []);
});

test("rejects a file without YAML frontmatter", () => {
  const root = makeProject({ "my-skill": "# Just markdown, no frontmatter\n" });
  assert.deepEqual(discoverSkills(root), []);
});

test("tolerates a UTF-8 BOM and CRLF line endings (Windows files)", () => {
  const windowsFile =
    "\uFEFF---\r\nname: my-skill\r\ndescription: Windows-flavored skill.\r\n---\r\nbody\r\n";
  const root = makeProject({ "my-skill": windowsFile });
  const skills = discoverSkills(root);

  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "my-skill");
  assert.equal(loadSkillInstructions(skills[0]), "body");
});

test("accepts optional spec fields (license, metadata) without complaint", () => {
  const root = makeProject({
    "my-skill": `---
name: my-skill
description: Skill with optional fields.
license: MIT
metadata:
  author: someone
  version: "1.0"
---
body`,
  });
  assert.equal(discoverSkills(root).length, 1);
});

test("discovers skills from .agents/skills/ as well (cross-harness layout)", () => {
  const root = makeProject(
    { "my-skill": VALID_SKILL },
    path.join(".agents", "skills")
  );
  const skills = discoverSkills(root);

  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "my-skill");
});

test(".skills/ takes precedence when the same skill exists in both layouts", () => {
  const shadowed = VALID_SKILL.replace("Does a thing", "SHADOWED copy");
  const root = makeProject({ "my-skill": VALID_SKILL });
  makeProject({ "my-skill": shadowed }, path.join(".agents", "skills"), root);

  const skills = discoverSkills(root);
  assert.equal(skills.length, 1, "the duplicate must be skipped");
  assert.match(skills[0].description, /Does a thing/);
  assert.ok(!skills[0].description.includes("SHADOWED"));
});

test("a broken skill does not take down valid ones", () => {
  const root = makeProject({
    "good-skill": `---\nname: good-skill\ndescription: works fine\n---\nbody`,
    "bad-skill": "no frontmatter at all",
  });
  const skills = discoverSkills(root);
  assert.deepEqual(
    skills.map((s) => s.name),
    ["good-skill"]
  );
});

// --- activation hints (the optional --eager "level 1.5") ---

test("extracts the 'When to Use' section as activation hints", () => {
  const body = `# My Skill

Intro paragraph.

## When to Use This Skill

- User asks for the thing
- User mentions things

## What This Skill Does

Detailed instructions that must NOT leak into hints.
`;
  const hints = extractActivationHints({}, body);
  assert.match(hints, /User asks for the thing/);
  assert.ok(!hints.includes("Detailed instructions"), "must stop at next heading");
});

test("includes the compatibility field in hints, but never provenance fields", () => {
  const frontmatter = {
    compatibility: "Requires git",
    license: "MIT",
    metadata: { author: "someone", version: "1.0" },
  };
  const hints = extractActivationHints(frontmatter, "# No trigger section here");
  assert.equal(hints, "Compatibility: Requires git");
});

test("returns null when a skill has no activation signal", () => {
  assert.equal(extractActivationHints({}, "# Skill\n\nJust instructions."), null);
});

test("matches 'Triggers' headings case-insensitively at any depth", () => {
  const hints = extractActivationHints({}, "### TRIGGERS\n- on demand\n");
  assert.equal(hints, "- on demand");
});

test("caps oversized hint sections", () => {
  const body = `## When to Use\n${"- a very long trigger line\n".repeat(100)}`;
  const hints = extractActivationHints({}, body);
  assert.ok(hints.length <= 610, `hints too long: ${hints.length}`);
  assert.match(hints, /…$/);
});

test("discovery exposes hints without ever exposing the body", () => {
  const root = makeProject({
    "my-skill": `---
name: my-skill
description: Does a thing.
---
# My Skill

## When to Use

- when the user asks

## Instructions

Secret sauce that belongs to level 2.
`,
  });
  const [skill] = discoverSkills(root);
  assert.match(skill.hints, /when the user asks/);
  assert.ok(!skill.hints.includes("Secret sauce"));
  assert.ok(!("body" in skill) && !("instructions" in skill));
});
