import { stat } from "node:fs/promises";
import path from "node:path";
import { gitFacts, readHandoff, renderHandoff } from "./handoff.js";
import { guardRoot, readText, stamp, writeText } from "./util.js";

/**
 * Claude Code hooks that make the handoff happen without the user asking.
 *
 *   SessionStart  puts the handoff in the new session's context.
 *   Stop          once, asks the agent to update the handoff if it did work
 *                 after the handoff was last written.
 *
 * Both are opt-in twice: `agentbrief agent-hooks install` writes them, and
 * they do nothing in a project that has no handoff file.
 *
 * Not included on purpose: PreCompact blocking and a context-percentage
 * trigger. Neither is verified against current Claude Code behaviour.
 */

/** Marks the commands we own, so install and uninstall never touch yours. */
const OWNED = "agentbrief agent-hook ";

const SESSION_START_CMD = `${OWNED}session-start`;
const STOP_CMD = `${OWNED}stop`;
const START_MATCHER = "startup|resume|compact";

type Json = Record<string, unknown>;

export interface InstallResult {
  action: "installed" | "updated" | "unchanged" | "removed";
  file: string;
  backup?: string;
}

export function claudeSettingsPath(cwd: string, local: boolean): string {
  return path.join(cwd, ".claude", local ? "settings.local.json" : "settings.json");
}

export async function installClaudeHooks(cwd: string, local = false): Promise<InstallResult> {
  guardRoot(cwd);
  const file = claudeSettingsPath(cwd, local);
  const { settings, text } = await load(file);
  const before = JSON.stringify(settings);
  const hooks = ensureObject(settings, "hooks", file);
  addEntry(hooks, "SessionStart", { matcher: START_MATCHER, hooks: [command(SESSION_START_CMD)] }, SESSION_START_CMD, file);
  addEntry(hooks, "Stop", { hooks: [command(STOP_CMD)] }, STOP_CMD, file);
  if (JSON.stringify(settings) === before) return { action: "unchanged", file };
  const backup = await backupOf(cwd, file, text);
  await writeText(file, `${JSON.stringify(settings, null, 2)}\n`);
  return { action: text === null ? "installed" : "updated", file, ...(backup ? { backup } : {}) };
}

export async function uninstallClaudeHooks(cwd: string, local = false): Promise<InstallResult> {
  guardRoot(cwd);
  const file = claudeSettingsPath(cwd, local);
  const { settings, text } = await load(file);
  if (text === null || !isObject(settings["hooks"])) return { action: "unchanged", file };
  const hooks = settings["hooks"] as Json;
  let changed = false;
  for (const event of Object.keys(hooks)) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) continue;
    const kept: unknown[] = [];
    for (const entry of entries) {
      if (!isObject(entry) || !Array.isArray(entry["hooks"])) {
        kept.push(entry);
        continue;
      }
      const rest = (entry["hooks"] as unknown[]).filter((h) => !isOwned(h));
      if (rest.length === (entry["hooks"] as unknown[]).length) kept.push(entry);
      else {
        changed = true;
        if (rest.length > 0) kept.push({ ...entry, hooks: rest });
      }
    }
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }
  if (!changed) return { action: "unchanged", file };
  if (Object.keys(hooks).length === 0) delete settings["hooks"];
  const backup = await backupOf(cwd, file, text);
  await writeText(file, `${JSON.stringify(settings, null, 2)}\n`);
  return { action: "removed", file, ...(backup ? { backup } : {}) };
}

/** Text for the SessionStart hook to print, or null to stay silent. */
export async function sessionStartOutput(cwd: string): Promise<string | null> {
  const doc = await readHandoff(cwd);
  if (!doc || doc.data.status === "done") return null;
  const context = [
    "A handoff from earlier work on this project exists. Read it before you start, and continue from its next step.",
    "Keep it current: call write_handoff when you decide something, hit a dead end, or finish a step, and mark_step_done for plan steps.",
    "",
    await renderHandoff(cwd),
  ].join("\n");
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
}

/**
 * Text for the Stop hook to print, or null to let the agent stop.
 * Blocks once: Claude Code sets `stop_hook_active` on the follow-up stop.
 */
export async function stopOutput(cwd: string, input: { stop_hook_active?: unknown }): Promise<string | null> {
  if (input.stop_hook_active === true) return null;
  const doc = await readHandoff(cwd);
  if (!doc || doc.data.status === "done" || doc.data.status === "blocked") return null;
  const written = Date.parse(doc.data.updated);
  if (Number.isNaN(written)) return null;
  const newest = await newestChange(cwd);
  if (newest === null || newest <= written + 1000) return null;
  return JSON.stringify({
    decision: "block",
    reason:
      "Files changed after the handoff was last written. Before you stop, call write_handoff with what you decided, what you tried that failed, and the exact next step, and mark_step_done for finished plan steps.",
  });
}

async function newestChange(cwd: string): Promise<number | null> {
  const facts = gitFacts(cwd);
  let newest: number | null = null;
  for (const rel of facts.changedFiles) {
    // Renames show as "old -> new"; the new name is what exists.
    const name = rel.includes(" -> ") ? (rel.split(" -> ").pop() ?? rel) : rel;
    try {
      const info = await stat(path.join(cwd, name.replace(/^"|"$/g, "")));
      if (info.isFile() && (newest === null || info.mtimeMs > newest)) newest = info.mtimeMs;
    } catch {
      /* deleted or unreadable: not evidence of new work */
    }
  }
  return newest;
}

function command(cmd: string): Json {
  return { type: "command", command: cmd };
}

function isOwned(hook: unknown): boolean {
  return isObject(hook) && typeof hook["command"] === "string" && hook["command"].startsWith(OWNED);
}

function addEntry(hooks: Json, event: string, entry: Json, cmd: string, file: string): void {
  const existing = hooks[event];
  if (existing !== undefined && !Array.isArray(existing)) {
    throw new Error(`${file}: "hooks.${event}" is not a list, so agentbrief will not edit it.`);
  }
  const list = (existing as unknown[] | undefined) ?? [];
  const has = list.some((e) => isObject(e) && Array.isArray(e["hooks"]) && (e["hooks"] as unknown[]).some((h) => isObject(h) && h["command"] === cmd));
  if (!has) list.push(entry);
  hooks[event] = list;
}

function ensureObject(parent: Json, key: string, file: string): Json {
  const value = parent[key];
  if (value === undefined) {
    const fresh: Json = {};
    parent[key] = fresh;
    return fresh;
  }
  if (!isObject(value)) throw new Error(`${file}: "${key}" is not an object, so agentbrief will not edit it.`);
  return value;
}

async function load(file: string): Promise<{ settings: Json; text: string | null }> {
  const text = await readText(file);
  if (text === null || !text.trim()) return { settings: {}, text };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${error instanceof Error ? error.message : String(error)}). Fix it or remove it, then run this again.`);
  }
  if (!isObject(parsed)) throw new Error(`${file} must contain a JSON object.`);
  return { settings: parsed, text };
}

async function backupOf(cwd: string, file: string, text: string | null): Promise<string | undefined> {
  if (text === null) return undefined;
  const dest = path.join(cwd, ".brief", "backups", `${path.basename(file)}.${stamp()}`);
  await writeText(dest, text);
  return dest;
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
