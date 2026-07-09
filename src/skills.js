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
import os from "node:os";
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
        const warnings = validateFrontmatter(frontmatter, entry.name);
        for (const warning of warnings) {
          console.error(`[skills] Loading "${relDir}/${entry.name}" leniently: ${warning}`);
        }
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
          disableModelInvocation: frontmatter["disable-model-invocation"] === true,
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
 * Multi-scope skill discovery/orchestration, per the guide's "Where to scan"
 * and "Trust considerations" sections. Scans up to three scopes, in
 * precedence order (first scope to claim a name wins on collision):
 *
 *   1. "project" (`cwd`)        — only scanned when `trustProject` is true.
 *   2. "user"    (`home`)       — always scanned (skipped if `home` is falsy).
 *   3. "built-in" (`packageRoot`) — only scanned when `packageRoot` is given.
 *
 * Each scope is scanned with the existing single-root `discoverSkills()`
 * (which itself already does first-name-wins between `.skills/` and
 * `.agents/skills/` within that one root). This function additionally
 * dedups by name ACROSS scopes and logs a warning for any later duplicate.
 *
 * When project-level skills exist on disk but `trustProject` is false, an
 * informational (not per-skill) warning is logged once explaining they were
 * not loaded and how to opt in.
 */
export function discoverAllSkills({
  cwd = process.cwd(),
  home = os.homedir(),
  packageRoot,
  trustProject = false,
} = {}) {
  const scopes = [];

  if (trustProject) {
    scopes.push({ label: "project", root: cwd });
  } else if (
    cwd &&
    (fs.existsSync(path.join(cwd, ".skills")) ||
      fs.existsSync(path.join(cwd, ".agents", "skills")))
  ) {
    console.error(
      `[skills] Project-level skills were found in "${cwd}" but were not loaded ` +
        `because this project is not trusted. Re-run with --trust-project, or set ` +
        `the MINI_AGENT_TRUST_PROJECT environment variable, to enable them.`
    );
  }

  if (home) {
    scopes.push({ label: "user", root: home });
  }

  if (packageRoot) {
    scopes.push({ label: "built-in", root: packageRoot });
  }

  const skills = [];
  const claimedBy = new Map(); // skill name -> the scope that already claimed it

  for (const scope of scopes) {
    for (const skill of discoverSkills(scope.root)) {
      const claimant = claimedBy.get(skill.name);
      if (claimant) {
        console.error(
          `[skills] Skipping "${skill.name}" from ${scope.label} scope ("${scope.root}"): ` +
            `already claimed by ${claimant.label} scope ("${claimant.root}")`
        );
        continue;
      }
      claimedBy.set(skill.name, scope);
      skills.push(skill);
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
 * List a skill's on-disk resources (level 3: scripts/, references/,
 * assets/, or anything else alongside SKILL.md), without reading their
 * contents — the agent's own file/shell tools load them on demand. Returns
 * POSIX-style relative paths (forward slashes, even on Windows) rooted at
 * `skill.dir`, excluding the top-level SKILL.md itself.
 *
 * Caps the walk at `maxFiles` entries so a huge or pathological skill
 * directory can't blow up context; `truncated` reports whether the cap was
 * hit before the walk finished.
 */
export function listSkillResources(skill, { maxFiles = 50 } = {}) {
  const files = [];
  let truncated = false;

  function walk(dir, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const relPath = relPrefix ? path.join(relPrefix, entry.name) : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), relPath);
      } else if (entry.isFile()) {
        if (relPrefix === "" && entry.name === "SKILL.md") continue;
        if (files.length >= maxFiles) {
          truncated = true;
          return;
        }
        files.push(relPath.split(path.sep).join("/"));
      }
    }
  }

  walk(skill.dir, "");
  return { files, truncated };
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

  let frontmatter;
  try {
    frontmatter = yaml.load(match[1]);
  } catch (err) {
    // Malformed-but-common YAML in the wild: an unquoted colon inside a
    // scalar value (e.g. `description: Use this skill when: the user asks
    // about PDFs`). Retry once against a patched copy that quotes such
    // values; if that ALSO fails, surface the ORIGINAL error, since the
    // patched text is only a best-effort guess and its own error message
    // would be confusing.
    try {
      frontmatter = yaml.load(patchUnquotedColons(match[1]));
    } catch {
      throw err;
    }
  }
  if (!frontmatter || typeof frontmatter !== "object") {
    throw new Error("frontmatter must be a YAML mapping");
  }
  return { frontmatter, body: match[2] };
}

/**
 * Best-effort repair for frontmatter lines like `key: value: more text`,
 * where the value contains an extra unquoted colon that makes it invalid
 * YAML (it would otherwise parse as a nested mapping). Wraps such values in
 * double quotes so `yaml.load` can retry. Lines that are already quoted, are
 * a YAML flow/block structure (`[`, `{`, `|`, `>`), or are list items
 * (`- `) are left untouched.
 */
function patchUnquotedColons(text) {
  const lines = text.split(/\r?\n/);
  const patched = lines.map((line) => {
    const m = line.match(/^(\s*)([A-Za-z0-9_-]+):[ \t](.+)$/);
    if (!m) return line;
    const [, indent, key, rawValue] = m;
    const value = rawValue.trimEnd();
    if (!value) return line;
    if (/^['"[{|>]/.test(value)) return line; // already quoted or a YAML structure
    if (/^-\s/.test(value)) return line; // list item
    if (!/:(\s|$)/.test(value)) return line; // no extra unquoted colon to fix
    const escaped = value.replace(/"/g, '\\"');
    return `${indent}${key}: "${escaped}"`;
  });
  return patched.join("\n");
}

/**
 * Enforce the spec's constraints on required frontmatter fields.
 *
 * Per the "lenient validation" guidance: only a missing/empty `name` or a
 * missing/empty `description` are fatal (thrown). Everything else --  a
 * `name` that mismatches the directory, uses disallowed characters, or
 * exceeds 64 chars; a `description` over 1024 chars; a non-boolean
 * `disable-model-invocation` value -- is loaded anyway (using the
 * frontmatter's name as-is, not the directory name, and a description
 * truncated to fit) and this function returns an array of warning strings
 * for the caller to log instead of throwing for those cases.
 */
function validateFrontmatter(fm, dirName) {
  if (typeof fm.name !== "string" || fm.name.trim().length < 1) {
    throw new Error('"name" is required and must be a non-empty string');
  }
  if (typeof fm.description !== "string" || fm.description.trim().length < 1) {
    throw new Error('"description" is required and must be a non-empty string');
  }

  const warnings = [];
  if (fm.description.length > 1024) {
    warnings.push(
      `"description" exceeds the 1024-character limit (${fm.description.length} chars) ` +
        `and was truncated`
    );
    fm.description = fm.description.slice(0, 1024);
  }
  if (fm.name.length > 64) {
    warnings.push(
      `"name" ("${fm.name}") exceeds the 64-character limit (${fm.name.length} chars)`
    );
  }
  if (!NAME_PATTERN.test(fm.name)) {
    warnings.push(
      `"name" ("${fm.name}") does not match the required lowercase-alphanumeric-and-` +
        `single-hyphen format`
    );
  }
  if (fm.name !== dirName) {
    warnings.push(
      `"name" ("${fm.name}") does not match its directory name ("${dirName}")`
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(fm, "disable-model-invocation") &&
    typeof fm["disable-model-invocation"] !== "boolean"
  ) {
    warnings.push(
      `"disable-model-invocation" (${JSON.stringify(fm["disable-model-invocation"])}) is not ` +
        `a boolean; it will be treated as false (model-invocable) unless the value is exactly \`true\``
    );
  }
  return warnings;
}
