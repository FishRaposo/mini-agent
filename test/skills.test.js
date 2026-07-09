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
  discoverAllSkills,
  discoverSkills,
  extractActivationHints,
  listSkillResources,
  loadSkillInstructions,
} from "../src/skills.js";
import { makeProject } from "./helpers.js";

/** Capture console.error output for the duration of `fn`, returning the lines logged. */
function captureConsoleError(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(" "));
  try {
    fn();
  } finally {
    console.error = original;
  }
  return lines;
}

/** Build a minimal SKILL.md's content from a name/description pair. */
function skillFile(name, description, extra = "") {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\nbody`;
}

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

test("loads a skill whose name does not match its directory (lenient), using the frontmatter name, with a warning", () => {
  const root = makeProject({
    "some-dir": VALID_SKILL, // frontmatter says "my-skill"
  });

  let skills;
  const lines = captureConsoleError(() => {
    skills = discoverSkills(root);
  });

  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "my-skill");
  assert.ok(
    lines.some(
      (l) => l.includes("some-dir") && l.includes("my-skill") && l.includes("directory")
    ),
    `expected a name/directory mismatch warning naming both, got: ${JSON.stringify(lines)}`
  );
});

test("loads skills with invalid name formats leniently (spec violations), with a warning", () => {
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

    let skills;
    const lines = captureConsoleError(() => {
      skills = discoverSkills(root);
    });

    assert.equal(skills.length, 1, `"${name}" should load`);
    assert.equal(skills[0].name, name, `loaded skill must keep the frontmatter name as-is`);
    assert.ok(
      lines.some((l) => l.includes(name)),
      `expected a warning naming "${name}", got: ${JSON.stringify(lines)}`
    );
  }
});

test("rejects a missing description", () => {
  const noDescription = makeProject({
    "my-skill": "---\nname: my-skill\n---\nbody",
  });
  assert.deepEqual(discoverSkills(noDescription), []);
});

test("loads a skill with an oversized description leniently, truncated to 1024 chars, with a warning", () => {
  const tooLong = makeProject({
    "my-skill": `---\nname: my-skill\ndescription: ${"x".repeat(1025)}\n---\nbody`,
  });

  let skills;
  const lines = captureConsoleError(() => {
    skills = discoverSkills(tooLong);
  });

  assert.equal(skills.length, 1);
  assert.equal(skills[0].description.length, 1024, "description must be truncated to fit");
  assert.ok(
    lines.some((l) => l.includes("description") && l.includes("1024") && l.includes("truncated")),
    `expected a truncation warning, got: ${JSON.stringify(lines)}`
  );
});

test("rejects a file without YAML frontmatter", () => {
  const root = makeProject({ "my-skill": "# Just markdown, no frontmatter\n" });
  assert.deepEqual(discoverSkills(root), []);
});

// --- malformed YAML fallback (unquoted colon in a scalar value) ---

test("recovers from an unquoted colon inside a frontmatter value and preserves it", () => {
  const root = makeProject({
    "my-skill": `---\nname: my-skill\ndescription: Use this skill when: the user asks about PDFs\n---\nbody`,
  });
  const skills = discoverSkills(root);

  assert.equal(skills.length, 1);
  assert.equal(
    skills[0].description,
    "Use this skill when: the user asks about PDFs"
  );
});

test("still skips a skill whose YAML is unparseable even after the colon-fallback retry", () => {
  const root = makeProject({
    // An unclosed flow sequence: not fixable by quoting a colon, so both the
    // original parse and the patched retry must fail, and the ORIGINAL
    // error should be what gets logged.
    "my-skill": `---\nname: my-skill\ndescription: [unclosed\n---\nbody`,
  });

  let skills;
  const lines = captureConsoleError(() => {
    skills = discoverSkills(root);
  });

  assert.deepEqual(skills, []);
  assert.ok(lines.length > 0, "expected a skip warning to be logged");
});

test("surfaces the ORIGINAL parse error, not the patched-retry's error, when they genuinely differ", () => {
  const root = makeProject({
    // The original text fails because the description's extra unquoted
    // colon reads as a nested mapping value that conflicts with the next
    // line's indentation ("bad indentation of a mapping entry"). The
    // colon-fallback retry quotes the description and fixes THAT problem,
    // but the retry then fails for a completely unrelated reason: the next
    // line is indented with a tab ("tab characters must not be used in
    // indentation"). Unlike the `[unclosed` case above (where both attempts
    // fail identically), this input proves which error is actually surfaced.
    "my-skill": "---\nname: my-skill\ndescription: Use when: something\n\tbad: true\n---\nbody",
  });

  let skills;
  const lines = captureConsoleError(() => {
    skills = discoverSkills(root);
  });

  assert.deepEqual(skills, []);
  assert.ok(
    lines.some((l) => l.includes("bad indentation")),
    `expected the ORIGINAL parse error to be logged, got: ${JSON.stringify(lines)}`
  );
  assert.ok(
    !lines.some((l) => l.includes("tab characters")),
    `must not surface the patched retry's error instead of the original, got: ${JSON.stringify(lines)}`
  );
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

// --- disable-model-invocation frontmatter flag ---

test("disableModelInvocation is true when the frontmatter flag is strictly boolean true", () => {
  const root = makeProject({
    "my-skill": `---\nname: my-skill\ndescription: test skill\ndisable-model-invocation: true\n---\nbody`,
  });
  const [skill] = discoverSkills(root);
  assert.equal(skill.disableModelInvocation, true);
});

test("disableModelInvocation is false when the frontmatter flag is absent", () => {
  const root = makeProject({ "my-skill": VALID_SKILL });
  const [skill] = discoverSkills(root);
  assert.equal(skill.disableModelInvocation, false);
});

test("disableModelInvocation is false when the frontmatter flag is present but false", () => {
  const root = makeProject({
    "my-skill": `---\nname: my-skill\ndescription: test skill\ndisable-model-invocation: false\n---\nbody`,
  });
  const [skill] = discoverSkills(root);
  assert.equal(skill.disableModelInvocation, false);
});

test("disableModelInvocation stays strictly false for a non-boolean truthy-looking value, with a warning", () => {
  const root = makeProject({
    "my-skill": `---\nname: my-skill\ndescription: test skill\ndisable-model-invocation: "true"\n---\nbody`,
  });

  let skills;
  const lines = captureConsoleError(() => {
    skills = discoverSkills(root);
  });

  assert.equal(skills.length, 1);
  assert.equal(
    skills[0].disableModelInvocation,
    false,
    "a quoted string is not strictly boolean true, so the skill must stay model-invocable"
  );
  assert.ok(
    lines.some((l) => l.includes("disable-model-invocation") && l.includes("not") && l.includes("boolean")),
    `expected a warning about the non-boolean value, got: ${JSON.stringify(lines)}`
  );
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

test("the shadowing warning names the shadowed skill and directory", () => {
  const shadowed = VALID_SKILL.replace("Does a thing", "SHADOWED copy");
  const root = makeProject({ "my-skill": VALID_SKILL });
  makeProject({ "my-skill": shadowed }, path.join(".agents", "skills"), root);

  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(" "));
  try {
    discoverSkills(root);
  } finally {
    console.error = original;
  }

  assert.ok(
    lines.some((l) => l.includes("my-skill") && l.includes("shadowed by an earlier skill directory")),
    `expected a shadowing warning naming "my-skill", got: ${JSON.stringify(lines)}`
  );
});

test("an invalid shadowing duplicate is still validated (and skipped on its own terms)", () => {
  const invalidDuplicate = VALID_SKILL.replace(
    "description: Does a thing. Use when the user asks for the thing.",
    ""
  );
  const root = makeProject({ "my-skill": VALID_SKILL });
  makeProject({ "my-skill": invalidDuplicate }, path.join(".agents", "skills"), root);

  const skills = discoverSkills(root);
  assert.equal(skills.length, 1, "the valid original must still be found");
  assert.match(skills[0].description, /Does a thing/);
});

test("discoverSkills skips a skills root that exists but is a file, not a directory", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mini-agent-test-"));
  fs.writeFileSync(path.join(root, ".skills"), "not a directory");
  assert.deepEqual(discoverSkills(root), [], "must degrade gracefully, not throw");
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

test("combines compatibility and a When-to-Use section together, compatibility first", () => {
  const frontmatter = { compatibility: "Requires git" };
  const body = "## When to Use\n- when asked";
  const hints = extractActivationHints(frontmatter, body);
  assert.equal(hints, "Compatibility: Requires git\n- when asked");
});

test("returns null when a skill has no activation signal", () => {
  assert.equal(extractActivationHints({}, "# Skill\n\nJust instructions."), null);
});

test("returns null (not an empty string) when a heading has no real content before the next one", () => {
  const hints = extractActivationHints({}, "## When to Use\n\n## Instructions\nDo stuff.");
  assert.equal(hints, null);
});

test("does not mistake a '#'-prefixed line inside a fenced example for a real heading", () => {
  const body = [
    "# My Skill",
    "## When to Use",
    "Use this skill when the user wants an example output. For instance:",
    "```markdown",
    "# Sample Output",
    "Some example heading that is NOT a real section boundary.",
    "```",
    "That line above is inside a code fence, not a real heading.",
    "## Real Next Section",
    "Real instructions that must never leak into hints.",
  ].join("\n");

  const hints = extractActivationHints({}, body);
  assert.match(
    hints,
    /That line above is inside a code fence/,
    "must capture content after the fence closes, not truncate at the fake heading"
  );
  assert.ok(!hints.includes("Real instructions"), "must still stop at the real next heading");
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

test("the 600-char cap is exact: 600 passes through untouched, 601 is truncated", () => {
  const prefix = "Compatibility: ";

  const atLimit = extractActivationHints({ compatibility: "x".repeat(600 - prefix.length) }, "");
  assert.equal(atLimit.length, 600);
  assert.ok(!atLimit.endsWith("…"), "exactly at the cap must not be truncated");

  const overLimit = extractActivationHints({ compatibility: "x".repeat(601 - prefix.length) }, "");
  assert.equal(overLimit.length, 602, "600 chars + ' …'");
  assert.ok(overLimit.endsWith("…"));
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

// --- listSkillResources (level 3 resource listing) ---

test("listSkillResources lists nested resource files, excluding the top-level SKILL.md", () => {
  const root = makeProject({ "my-skill": VALID_SKILL });
  const [skill] = discoverSkills(root);

  fs.mkdirSync(path.join(skill.dir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(skill.dir, "scripts", "foo.js"), "// foo");
  fs.mkdirSync(path.join(skill.dir, "references"), { recursive: true });
  fs.writeFileSync(path.join(skill.dir, "references", "bar.md"), "# bar");

  const { files, truncated } = listSkillResources(skill);

  assert.deepEqual(files.sort(), ["references/bar.md", "scripts/foo.js"]);
  assert.equal(truncated, false);
  assert.ok(
    files.every((f) => !f.includes("\\")),
    "paths must be POSIX-style (forward slashes), even on Windows"
  );
});

test("listSkillResources returns an empty list when a skill has no extra files", () => {
  const root = makeProject({ "my-skill": VALID_SKILL });
  const [skill] = discoverSkills(root);

  assert.deepEqual(listSkillResources(skill), { files: [], truncated: false });
});

test("listSkillResources truncates once maxFiles is hit", () => {
  const root = makeProject({ "my-skill": VALID_SKILL });
  const [skill] = discoverSkills(root);

  fs.writeFileSync(path.join(skill.dir, "one.txt"), "1");
  fs.writeFileSync(path.join(skill.dir, "two.txt"), "2");
  fs.writeFileSync(path.join(skill.dir, "three.txt"), "3");

  const { files, truncated } = listSkillResources(skill, { maxFiles: 2 });

  assert.equal(files.length, 2);
  assert.equal(truncated, true);
});

// --- discoverAllSkills (multi-scope orchestration) ---

test("discoverAllSkills: project beats user beats built-in on a same-named skill when trustProject=true", () => {
  const projectRoot = makeProject({
    "shared-skill": skillFile("shared-skill", "project version"),
  });
  const userRoot = makeProject({
    "shared-skill": skillFile("shared-skill", "user version"),
  });
  const builtinRoot = makeProject({
    "shared-skill": skillFile("shared-skill", "built-in version"),
  });

  const skills = discoverAllSkills({
    cwd: projectRoot,
    home: userRoot,
    packageRoot: builtinRoot,
    trustProject: true,
  });

  assert.equal(skills.length, 1);
  assert.match(skills[0].description, /project version/);
});

test("discoverAllSkills: without trustProject, a project-level skill is skipped (with an informational log) and user/built-in still load", () => {
  const projectRoot = makeProject({
    "project-only-skill": skillFile("project-only-skill", "should not load"),
  });
  const userRoot = makeProject({
    "user-skill": skillFile("user-skill", "from user scope"),
  });
  const builtinRoot = makeProject({
    "builtin-skill": skillFile("builtin-skill", "from built-in scope"),
  });

  let skills;
  const lines = captureConsoleError(() => {
    skills = discoverAllSkills({
      cwd: projectRoot,
      home: userRoot,
      packageRoot: builtinRoot,
      trustProject: false,
    });
  });

  const names = skills.map((s) => s.name).sort();
  assert.deepEqual(names, ["builtin-skill", "user-skill"]);
  assert.ok(
    lines.some(
      (l) => l.includes("not") && l.includes("trusted") && l.includes(projectRoot)
    ),
    `expected an informational not-trusted warning naming ${projectRoot}, got: ${JSON.stringify(lines)}`
  );
});

test("discoverAllSkills: without trustProject, a cwd with no project-level skill dirs at all stays completely silent", () => {
  const emptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "mini-agent-test-"));
  const userRoot = makeProject({
    "user-skill": skillFile("user-skill", "from user scope"),
  });

  let skills;
  const lines = captureConsoleError(() => {
    skills = discoverAllSkills({
      cwd: emptyCwd,
      home: userRoot,
      trustProject: false,
    });
  });

  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "user-skill");
  assert.deepEqual(
    lines,
    [],
    `must not log anything when there are no project-level skills to warn about, got: ${JSON.stringify(lines)}`
  );
});

test("discoverAllSkills: discovers a user-level skill from a fake home dir", () => {
  const emptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "mini-agent-test-"));
  const userRoot = makeProject({
    "user-skill": skillFile("user-skill", "from user scope"),
  });

  const skills = discoverAllSkills({ cwd: emptyCwd, home: userRoot });

  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "user-skill");
});

test("discoverAllSkills: loads a built-in (packageRoot) skill when nothing overrides it", () => {
  const emptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "mini-agent-test-"));
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "mini-agent-test-"));
  const builtinRoot = makeProject({
    "builtin-skill": skillFile("builtin-skill", "from built-in scope"),
  });

  const skills = discoverAllSkills({
    cwd: emptyCwd,
    home: emptyHome,
    packageRoot: builtinRoot,
  });

  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "builtin-skill");
});

test("discoverAllSkills: logs a cross-scope shadow warning naming the skill, scope, and root", () => {
  const emptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "mini-agent-test-"));
  const userRoot = makeProject({
    "shared-skill": skillFile("shared-skill", "user version"),
  });
  const builtinRoot = makeProject({
    "shared-skill": skillFile("shared-skill", "built-in version"),
  });

  let skills;
  const lines = captureConsoleError(() => {
    skills = discoverAllSkills({
      cwd: emptyCwd,
      home: userRoot,
      packageRoot: builtinRoot,
    });
  });

  assert.equal(skills.length, 1);
  assert.match(skills[0].description, /user version/);
  assert.ok(
    lines.some(
      (l) =>
        l.includes("shared-skill") &&
        l.includes("built-in") &&
        l.includes(builtinRoot) &&
        l.includes("user")
    ),
    `expected a cross-scope shadow warning naming shared-skill/built-in/user, got: ${JSON.stringify(lines)}`
  );
});
