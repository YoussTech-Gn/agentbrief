import path from "node:path";
import { guardRoot, readText, stamp, writeText } from "./util.js";

/**
 * Writes the project-level MCP entry that lets each tool call `agentbrief mcp`.
 * Every tool reads a different file, which is the part people get wrong.
 *
 *   Claude Code  .mcp.json
 *   Cursor       .cursor/mcp.json
 *   Gemini CLI   .gemini/settings.json
 *
 * Codex keeps its servers in the user's ~/.codex/config.toml, so we print the
 * command instead of editing a file outside the project.
 */

export const MCP_NAME = "agentbrief";

export interface McpConfigTarget {
  id: "claude" | "cursor" | "gemini";
  file: string;
}

export const MCP_TARGETS: McpConfigTarget[] = [
  { id: "claude", file: ".mcp.json" },
  { id: "cursor", file: ".cursor/mcp.json" },
  { id: "gemini", file: ".gemini/settings.json" },
];

export const CODEX_COMMAND = `codex mcp add ${MCP_NAME} -- agentbrief mcp`;

export interface McpConfigResult {
  id: string;
  file: string;
  action: "created" | "updated" | "unchanged";
  backup?: string;
}

type Json = Record<string, unknown>;

export async function writeMcpConfig(cwd: string, only?: string[]): Promise<McpConfigResult[]> {
  guardRoot(cwd);
  const unknown = (only ?? []).filter((id) => id !== "codex" && !MCP_TARGETS.some((t) => t.id === id));
  if (unknown.length > 0) {
    throw new Error(`Unknown tool "${unknown[0]}". Use claude, cursor, gemini, or codex.`);
  }
  const results: McpConfigResult[] = [];
  for (const target of MCP_TARGETS) {
    if (only && only.length > 0 && !only.includes(target.id)) continue;
    results.push(await writeOne(cwd, target));
  }
  return results;
}

async function writeOne(cwd: string, target: McpConfigTarget): Promise<McpConfigResult> {
  const file = path.join(cwd, ...target.file.split("/"));
  const text = await readText(file);
  let settings: Json = {};
  if (text !== null && text.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      settings = parsed as Json;
    } catch {
      throw new Error(`${target.file} is not valid JSON. Fix it or move it aside; agentbrief will not overwrite it.`);
    }
  }
  const servers = settings["mcpServers"];
  if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
    throw new Error(`${target.file} has an mcpServers value that is not an object. Fix it first.`);
  }
  const map = (servers ?? {}) as Json;
  const wanted = { command: "agentbrief", args: ["mcp"] };
  if (JSON.stringify(map[MCP_NAME]) === JSON.stringify(wanted)) return { id: target.id, file, action: "unchanged" };
  map[MCP_NAME] = wanted;
  settings["mcpServers"] = map;
  let backup: string | undefined;
  if (text !== null) {
    backup = path.join(cwd, ".brief", "backups", `${target.id}-mcp-${stamp()}.json`);
    await writeText(backup, text);
  }
  await writeText(file, `${JSON.stringify(settings, null, 2)}\n`);
  return { id: target.id, file, action: text === null ? "created" : "updated", ...(backup ? { backup } : {}) };
}
