/**
 * Tool definitions and executors for the agent loop.
 *
 * `use_skill` is the heart of the Agent Skills integration: the model sees
 * only skill names + descriptions in its system prompt, and calls this tool
 * to pull a skill's full instructions into context (progressive disclosure,
 * level 2). The remaining tools let the agent actually carry skills out —
 * run git commands, read project files, fetch referenced URLs.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadSkillInstructions, listSkillResources } from "./skills.js";

const COMMAND_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_CHARS = 20_000;

export function buildTools(skills) {
  // Omitted when no skills are installed (an empty enum is invalid JSON Schema).
  const skillTool = {
    name: "use_skill",
    description:
      "Load the full instructions of an available skill. Call this BEFORE " +
      "responding whenever the user's request matches a skill's description, " +
      "then follow the returned instructions exactly.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          enum: skills.map((s) => s.name),
          description: "The name of the skill to activate.",
        },
      },
      required: ["name"],
    },
  };

  return [
    ...(skills.length > 0 ? [skillTool] : []),
    {
      name: "run_command",
      description:
        "Run a shell command in the current working directory (e.g. git log, " +
        "ls). Returns combined stdout/stderr.",
      input_schema: {
        type: "object",
        properties: {
          command: { type: "string", description: "The shell command to run." },
        },
        required: ["command"],
      },
    },
    {
      name: "read_file",
      description: "Read a text file from the local filesystem.",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file, relative to cwd." },
        },
        required: ["path"],
      },
    },
    {
      name: "fetch_url",
      description:
        "Fetch a URL and return its text content. Use for guideline files or " +
        "references that a skill points to.",
      input_schema: {
        type: "object",
        properties: {
          url: { type: "string", description: "The URL to fetch." },
        },
        required: ["url"],
      },
    },
  ];
}

const XML_ATTR_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

/**
 * Escape a value for safe interpolation into a double-quoted XML/HTML-style
 * attribute. Frontmatter validation is lenient about `name` (spec violations
 * are warnings, not fatal — see skills.js's validateFrontmatter), so a
 * malicious or malformed name could otherwise contain a `"` or `<`/`>` and
 * break out of the <skill_content name="..."> wrapper's attribute, injecting
 * fake tags into the model's context.
 */
function escapeXmlAttr(value) {
  return String(value).replace(/[&<>"]/g, (c) => XML_ATTR_ESCAPES[c]);
}

/**
 * Build the structured wrapper the guide recommends around an activated
 * skill's content: the raw instruction body, the skill's absolute directory
 * (so relative resource paths in the body are unambiguous), and a listing of
 * bundled resource files (level 3), if any.
 */
export function formatSkillContent(skill) {
  const body = loadSkillInstructions(skill);
  const { files, truncated } = listSkillResources(skill);

  let resourcesBlock = "";
  if (files.length > 0) {
    const fileLines = files.map((f) => `  <file>${f}</file>`);
    if (truncated) fileLines.push("  <!-- listing truncated -->");
    resourcesBlock = `\n\n<skill_resources>\n${fileLines.join("\n")}\n</skill_resources>`;
  }

  return (
    `<skill_content name="${escapeXmlAttr(skill.name)}">\n` +
    `${body}\n\n` +
    `Skill directory: ${skill.dir}\n` +
    `Relative paths in this skill are relative to the skill directory.` +
    `${resourcesBlock}\n` +
    `</skill_content>`
  );
}

/** Execute one tool call and return its result as a string. */
export async function executeTool(name, input, skills, context = {}) {
  switch (name) {
    case "use_skill": {
      const skill = skills.find((s) => s.name === input.name);
      if (!skill) return `Error: no skill named "${input.name}"`;

      if (skill.disableModelInvocation) {
        return (
          `Error: the skill "${skill.name}" cannot be activated by the model. ` +
          `It is restricted to explicit activation by the user only.`
        );
      }

      if (context.activatedSkillNames?.has(skill.name)) {
        console.error(`\n[skill already active: ${skill.name}]`);
        return (
          `The "${skill.name}" skill was already activated earlier in this ` +
          `conversation — its instructions are already in context.`
        );
      }

      console.error(`\n[skill activated: ${skill.name}]`);
      context.activatedSkillNames?.add(skill.name);
      return formatSkillContent(skill);
    }

    case "run_command": {
      console.error(`\n[running: ${input.command}]`);
      // spawnSync (unlike execSync) exposes stdout AND stderr on every exit
      // path, not just on failure — execSync's return value is stdout-only,
      // silently dropping stderr from a successful command.
      const result = spawnSync(input.command, {
        shell: true,
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (result.error) {
        return `Command failed: ${result.error.message}`;
      }
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
      if (result.status !== 0) {
        return `Command failed: ${truncate(output) || `exit code ${result.status}`}`;
      }
      return truncate(output) || "(command produced no output)";
    }

    case "read_file": {
      const filePath = path.resolve(process.cwd(), input.path);
      console.error(`\n[reading: ${input.path}]`);
      return truncate(fs.readFileSync(filePath, "utf8"));
    }

    case "fetch_url": {
      console.error(`\n[fetching: ${input.url}]`);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(input.url, { signal: controller.signal });
        if (!res.ok) return `Fetch failed: HTTP ${res.status}`;
        return truncate(await res.text());
      } catch (err) {
        if (err.name === "AbortError") {
          return `Fetch failed: timed out after ${FETCH_TIMEOUT_MS / 1000}s`;
        }
        return `Fetch failed: ${err.message}`;
      } finally {
        clearTimeout(timer);
      }
    }

    default:
      return `Error: unknown tool "${name}"`;
  }
}

function truncate(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return text.slice(0, MAX_OUTPUT_CHARS) + "\n...(output truncated)";
}
