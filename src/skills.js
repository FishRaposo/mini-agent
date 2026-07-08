/**
 * Skill discovery and loading, per the Agent Skills specification
 * (https://agentskills.io/specification).
 *
 * The spec's progressive disclosure model has three levels:
 *   1. Metadata (name + description) — loaded at startup for ALL skills.
 *   2. Instructions (the SKILL.md body) — loaded only when a skill is activated.
 *   3. Resources (scripts/, references/, assets/) — loaded on demand by the agent.
 *
 * This module implements levels 1 and 2. Level 3 happens naturally through the
 * agent's file/shell tools, since SKILL.md bodies reference resources by
 * relative path.
 *
 * It also supports an optional "level 1.5": each skill's activation hints —
 * its "When to Use" section and `compatibility` field — are extracted at
 * discovery time. They enter the model's context only when the CLI runs with
 * --eager; by default the system prompt stays name + description, per spec.
 */

import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";

// Searched in order; the first definition of a skill name wins. `.skills/` is
// the assignment's prescribed layout; `.agents/skills/` is the emerging
// cross-harness convention. The spec itself leaves skill location to the
// host, and host-folder-beats-shared-folder on name conflicts is the same
// precedence Command Code uses (https://commandcode.ai/docs/skills).
const SKILL_DIRS = [".skills", path.join(".agents", "skills")];

// Spec: 1-64 chars, lowercase alphanumerics and hyphens, no leading/trailing
// hyphen, no consecutive hyphens.
const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Scan the skill directories and return skill metadata (level 1 only).
 * Each entry is { name, description, hints, dir } — the SKILL.md body is
 * deliberately NOT kept here; it is loaded lazily by loadSkillInstructions().
 *
 * `rootDir` defaults to cwd for tests/fixtures. The CLI passes the package
 * directory so installed skills are found even when the process was started
 * from elsewhere; tools still operate on the user's cwd.
 */
export function discoverSkills(rootDir = process.cwd()) {
  const skills = [];
  const seen = new Set();

  for (const relDir of SKILL_DIRS) {
    const skillsRoot = path.join(rootDir, relDir);
    if (!fs.existsSync(skillsRoot)) continue;

    let entries;
    try {
      entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
    } catch (err) {
      // e.g. skillsRoot exists but is a file, not a directory — degrade
      // gracefully like every other malformed-skill case below, don't crash.
      console.error(`[skills] Skipping "${relDir}": ${err.message}`);
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const dir = path.join(skillsRoot, entry.name);
      const skillFile = path.join(dir, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;

      try {
        const { frontmatter, body } = parseSkillFile(
          fs.readFileSync(skillFile, "utf8")
        );
        validateFrontmatter(frontmatter, entry.name);
        if (seen.has(frontmatter.name)) {
          console.error(
            `[skills] Skipping "${relDir}/${entry.name}": shadowed by an ` +
              `earlier skill directory`
          );
          continue;
        }
        seen.add(frontmatter.name);
        skills.push({
          name: frontmatter.name,
          description: frontmatter.description,
          hints: extractActivationHints(frontmatter, body),
          dir,
        });
      } catch (err) {
        // An invalid skill should not take the agent down — skip it loudly.
        console.error(`[skills] Skipping "${entry.name}": ${err.message}`);
      }
    }
  }
  return skills;
}

/**
 * Load the full SKILL.md instructions for one skill (level 2).
 * Called only when the model decides the skill is relevant.
 */
export function loadSkillInstructions(skill) {
  const raw = fs.readFileSync(path.join(skill.dir, "SKILL.md"), "utf8");
  const { body } = parseSkillFile(raw);
  return body.trim();
}

/**
 * Extract a skill's activation hints (level 1.5): the content that tells the
 * model WHEN to use the skill, without loading the full instructions. That is
 * the `compatibility` frontmatter field plus the body's "When to Use" (or
 * "Triggers") section, if present. Returns null when the skill has neither —
 * fields like license/author/version carry no activation signal and are
 * never included.
 */
export function extractActivationHints(frontmatter, body, maxChars = 600) {
  const parts = [];
  if (typeof frontmatter.compatibility === "string") {
    parts.push(`Compatibility: ${frontmatter.compatibility}`);
  }

  const section = extractSection(body, /\b(when to use|triggers?)\b/i);
  if (section) parts.push(section);

  if (parts.length === 0) return null;
  const hints = parts.join("\n");
  return hints.length > maxChars ? hints.slice(0, maxChars).trimEnd() + " …" : hints;
}

/** Return the content under the first heading matching `titlePattern`. */
function extractSection(body, titlePattern) {
  const lines = body.split(/\r?\n/);
  const heading = /^(#{1,6})\s+(.*)$/;
  const fence = /^```/;

  const start = lines.findIndex((line) => {
    const m = line.match(heading);
    return m && titlePattern.test(m[2]);
  });
  if (start === -1) return null;

  const depth = lines[start].match(heading)[1].length;
  const section = [];
  let inFence = false;
  for (const line of lines.slice(start + 1)) {
    if (fence.test(line)) inFence = !inFence;
    // A '#'-prefixed line inside a fenced example (e.g. sample output) is
    // not a real heading — only treat it as a section boundary outside a fence.
    if (!inFence) {
      const m = line.match(heading);
      if (m && m[1].length <= depth) break; // next sibling/parent heading ends it
    }
    section.push(line);
  }
  return section.join("\n").trim() || null;
}

/** Split a SKILL.md file into YAML frontmatter and markdown body. */
function parseSkillFile(raw) {
  raw = raw.replace(/^\uFEFF/, ""); // tolerate a UTF-8 BOM (common on Windows)
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new Error("SKILL.md must start with YAML frontmatter delimited by ---");
  }
  const frontmatter = yaml.load(match[1]);
  if (!frontmatter || typeof frontmatter !== "object") {
    throw new Error("frontmatter must be a YAML mapping");
  }
  return { frontmatter, body: match[2] };
}

/** Enforce the spec's constraints on required frontmatter fields. */
function validateFrontmatter(fm, dirName) {
  if (typeof fm.name !== "string" || fm.name.length < 1 || fm.name.length > 64) {
    throw new Error('"name" is required and must be 1-64 characters');
  }
  if (!NAME_PATTERN.test(fm.name)) {
    throw new Error(
      '"name" may only contain lowercase letters, digits, and single hyphens'
    );
  }
  if (fm.name !== dirName) {
    throw new Error(`"name" (${fm.name}) must match the directory name (${dirName})`);
  }
  if (
    typeof fm.description !== "string" ||
    fm.description.trim().length < 1 ||
    fm.description.length > 1024
  ) {
    throw new Error('"description" is required and must be 1-1024 characters');
  }
}
