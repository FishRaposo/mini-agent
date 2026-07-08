/**
 * Tool definitions and executors for the agent loop.
 *
 * `use_skill` is the heart of the Agent Skills integration: the model sees
 * only skill names + descriptions in its system prompt, and calls this tool
 * to pull a skill's full instructions into context (progressive disclosure,
 * level 2). The remaining tools let the agent actually carry skills out —
 * run git commands, read project files, fetch referenced URLs.
 */

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadSkillInstructions } from "./skills.js";

const COMMAND_TIMEOUT_MS = 30_000;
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

/** Execute one tool call and return its result as a string. */
export async function executeTool(name, input, skills) {
  switch (name) {
    case "use_skill": {
      const skill = skills.find((s) => s.name === input.name);
      if (!skill) return `Error: no skill named "${input.name}"`;
      console.error(`\n[skill activated: ${skill.name}]`);
      return loadSkillInstructions(skill);
    }

    case "run_command": {
      console.error(`\n[running: ${input.command}]`);
      try {
        const output = execSync(input.command, {
          encoding: "utf8",
          timeout: COMMAND_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return truncate(output) || "(command produced no output)";
      } catch (err) {
        const output = [err.stdout, err.stderr].filter(Boolean).join("\n");
        return `Command failed: ${truncate(output) || err.message}`;
      }
    }

    case "read_file": {
      const filePath = path.resolve(process.cwd(), input.path);
      console.error(`\n[reading: ${input.path}]`);
      return truncate(fs.readFileSync(filePath, "utf8"));
    }

    case "fetch_url": {
      console.error(`\n[fetching: ${input.url}]`);
      const res = await fetch(input.url);
      if (!res.ok) return `Fetch failed: HTTP ${res.status}`;
      return truncate(await res.text());
    }

    default:
      return `Error: unknown tool "${name}"`;
  }
}

function truncate(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return text.slice(0, MAX_OUTPUT_CHARS) + "\n...(output truncated)";
}
