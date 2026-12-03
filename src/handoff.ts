import { execFileSync } from "node:child_process";
import path from "node:path";
import { parseFrontMatter, stringifyDocument } from "./frontmatter.js";
import type { FrontMatter } from "./types.js";
import { guardRoot, readText, slug, stamp, writeText } from "./util.js";

/**
 * A work handoff: what one agent session leaves for the next.
 *
 * It lives in `.brief/state/handoff.md`. The compiler only reads `.md` files at
 * the top of `.brief/`, so this file never leaks into CLAUDE.md or AGENTS.md.
 * The agent writes only what the model alone knows (goal, plan, decisions, what
 * failed, next step). Facts about the repository are computed from git each
 * time the handoff is shown, so they cannot go stale.
 */

export const HANDOFF_SCHEMA = "agentbrief.handoff/1";
export const STATUSES = ["in_progress", "ready_for_handoff", "done", "blocked"] as const;
export type HandoffStatus = (typeof STATUSES)[number];

const MAX_BYTES = 20_000;

/** Section keys, in file order, with the heading each one uses. */
const SECTIONS = [
  ["goal", "Goal"],
  ["plan", "Plan"],
  ["decisions", "Decisions (and why)"],
  ["tried_failed", "Tried and failed"],
  ["next_step", "Next step (exact)"],
  ["open_questions", "Open questions for human"],
] as const;

export type SectionKey = (typeof SECTIONS)[number][0];

export interface HandoffSections {
  goal?: string;
  /** One entry per step. Written as `- [ ]` lines; a leading `[x]` keeps it ticked. */
  plan?: string[];
  decisions?: string;
  tried_failed?: string;
  next_step?: string;
  open_questions?: string;
}

export interface HandoffDoc {
  data: {
    taskId: string;
    status: string;
    fromTool: string;
    revision: number;
    updated: string;
  };
  sections: Record<SectionKey, string>;
  /** Headings the file has that this version does not know. Kept as written. */
  extra: Array<{ heading: string; body: string }>;
}

export interface WriteInput {
  sections?: HandoffSections;
  status?: string;
  tool?: string;
  /** Reject the write when the file moved on since the caller read it. */
  expectedRevision?: number;
}

export interface WriteResult {
  revision: number;
  status: string;
  file: string;
  redactions: number;
  /** Things the writer should fix, such as a finished handoff with open plan steps. */
  warnings: string[];
}

export interface GitFacts {
  branch: string | null;
  head: string | null;
  changedFiles: string[];
  moreChanged: number;
}

export function handoffPath(cwd: string): string {
  return path.join(cwd, ".brief", "state", "handoff.md");
}

export function archiveDir(cwd: string): string {
  return path.join(cwd, ".brief", "state", "history");
}

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /gh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*\S{6,}/gi,
];

/** Replace anything that looks like a credential. Returns the new text and a count. */
export function redact(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, () => {
      count += 1;
      return "[redacted]";
    });
  }
  return { text: out, count };
}

export async function initHandoff(cwd: string, goal: string, tool = "unknown"): Promise<WriteResult> {
  guardRoot(cwd);
  const clean = goal.trim();
  if (!clean) throw new Error("A handoff needs a goal. Use --task \"what you are building\".");
  const existing = await readText(handoffPath(cwd));
  if (existing !== null) {
    throw new Error(`${handoffPath(cwd)} already exists. Run \`agentbrief handoff archive\` first, or update it with write_handoff.`);
  }
  // slug() drops non-ASCII, so an Arabic goal would otherwise become "note".
  const taskId = /[a-z0-9]/i.test(clean) ? slug(clean, 40) : `task-${stamp().slice(0, 13).toLowerCase()}`;
  return save(cwd, emptyDoc(taskId), { goal: clean }, { status: "in_progress", tool });
}

export async function readHandoff(cwd: string): Promise<HandoffDoc | null> {
  guardRoot(cwd);
  const text = await readText(handoffPath(cwd));
  if (text === null) return null;
  return parseHandoff(text);
}

export function parseHandoff(text: string): HandoffDoc {
  const parsed = parseFrontMatter(text);
  const d = parsed.data;
  const doc = emptyDoc(str(d["task_id"]) || "task");
  doc.data.status = str(d["status"]) || "in_progress";
  doc.data.fromTool = str(d["from_tool"]) || "unknown";
  doc.data.revision = typeof d["revision"] === "number" ? d["revision"] : 1;
  doc.data.updated = str(d["updated"]);
  const known = new Map<string, SectionKey>(SECTIONS.map(([key, heading]) => [heading, key]));
  let current: { heading: string; lines: string[] } | null = null;
  const blocks: Array<{ heading: string; lines: string[] }> = [];
  for (const line of parsed.body.replace(/\r\n/g, "\n").split("\n")) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      current = { heading: match[1] ?? "", lines: [] };
      blocks.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  for (const block of blocks) {
    const body = block.lines.join("\n").trim();
    const key = known.get(block.heading);
    if (key) doc.sections[key] = body;
    else doc.extra.push({ heading: block.heading, body });
  }
  return doc;
}

export async function writeHandoff(cwd: string, input: WriteInput): Promise<WriteResult> {
  guardRoot(cwd);
  const doc = await readHandoff(cwd);
  if (!doc) throw new Error("No handoff yet. Run `agentbrief handoff init --task \"<goal>\"` first.");
  if (input.expectedRevision !== undefined && input.expectedRevision !== doc.data.revision) {
    throw new Error(
      `The handoff is at revision ${doc.data.revision}, not ${input.expectedRevision}. Read it again with get_handoff and merge your change.`,
    );
  }
  if (input.status !== undefined && !(STATUSES as readonly string[]).includes(input.status)) {
    throw new Error(`status must be one of: ${STATUSES.join(", ")}.`);
  }
  return save(cwd, doc, input.sections ?? {}, { status: input.status, tool: input.tool });
}

/**
 * Read sections from the same markdown the file uses: `## Goal`, `## Plan`, and so on.
 * Only the sections present are returned, so a partial update leaves the rest alone.
 * Plan lines become one step each. Headings that are not sections are an error,
 * because silently dropping text is how a handoff loses what it was written for.
 */
export function sectionsFromMarkdown(text: string): HandoffSections {
  const known = new Map<string, SectionKey>(SECTIONS.map(([key, heading]) => [heading.toLowerCase(), key]));
  const out: Record<string, string | string[]> = {};
  let key: SectionKey | null = null;
  let lines: string[] = [];
  const flush = (): void => {
    if (!key) return;
    const body = lines.join("\n").trim();
    out[key] = key === "plan" ? body.split("\n").filter((l) => l.trim()).map(stripBullet) : body;
  };
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      flush();
      const found = known.get((match[1] ?? "").toLowerCase());
      if (!found) {
        throw new Error(`Unknown section "${match[1]}". Use: ${SECTIONS.map(([, h]) => h).join(", ")}.`);
      }
      key = found;
      lines = [];
    } else if (key) {
      lines.push(line);
    } else if (line.trim()) {
      throw new Error("Put text under a heading such as `## Next step (exact)`.");
    }
  }
  flush();
  return out as HandoffSections;
}

/** Tick plan step `step` (1-based). Ticking a ticked step is a no-op. */
export async function markStepDone(cwd: string, step: number): Promise<{ step: number; text: string; remaining: number; revision: number }> {
  guardRoot(cwd);
  const doc = await readHandoff(cwd);
  if (!doc) throw new Error("No handoff yet. Run `agentbrief handoff init --task \"<goal>\"` first.");
  const lines = doc.sections.plan.split("\n").filter((line) => line.trim());
  if (!Number.isInteger(step) || step < 1 || step > lines.length) {
    throw new Error(`step must be a whole number from 1 to ${lines.length}.`);
  }
  const line = lines[step - 1] ?? "";
  const ticked = line.replace(/^(\s*-\s*)\[ \]/, "$1[x]");
  lines[step - 1] = ticked;
  const result = await save(cwd, doc, { plan: lines.map(stripBullet) }, {});
  return {
    step,
    text: stripBullet(ticked).replace(/^\[x\]\s*/, ""),
    remaining: lines.filter((l) => /^\s*-\s*\[ \]/.test(l)).length,
    revision: result.revision,
  };
}

/** The handoff as an agent should read it: written sections plus fresh git facts. */
export async function renderHandoff(cwd: string): Promise<string> {
  const doc = await readHandoff(cwd);
  if (!doc) return "No handoff found. Start one with `agentbrief handoff init --task \"<goal>\"`.";
  const facts = gitFacts(cwd);
  const out: string[] = [
    `# Handoff: ${doc.data.taskId}`,
    "",
    `Status: ${doc.data.status} · revision ${doc.data.revision} · last written by ${doc.data.fromTool} at ${doc.data.updated}`,
    "",
  ];
  for (const [key, heading] of SECTIONS) {
    out.push(`## ${heading}`, "", doc.sections[key] || "_empty_", "");
  }
  for (const extra of doc.extra) out.push(`## ${extra.heading}`, "", extra.body || "_empty_", "");
  out.push("## Repository facts (computed from git just now)", "");
  if (facts.branch === null) {
    out.push("- Not a git repository, or git is not installed.");
  } else {
    out.push(`- Branch: ${facts.branch} at ${facts.head ?? "no commits yet"}`);
    if (facts.changedFiles.length === 0) out.push("- Working tree clean.");
    else {
      out.push(`- Uncommitted changes (${facts.changedFiles.length + facts.moreChanged}):`);
      for (const file of facts.changedFiles) out.push(`  - ${file}`);
      if (facts.moreChanged > 0) out.push(`  - ...and ${facts.moreChanged} more`);
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}

export interface HandoffProblem {
  level: "error" | "warning";
  message: string;
}

/** Problems with the file itself. Does not need git. */
export async function checkHandoff(cwd: string): Promise<HandoffProblem[]> {
  guardRoot(cwd);
  const text = await readText(handoffPath(cwd));
  if (text === null) return [{ level: "error", message: "No handoff file at .brief/state/handoff.md." }];
  const problems: HandoffProblem[] = [];
  let doc: HandoffDoc;
  try {
    doc = parseHandoff(text);
  } catch (error) {
    return [{ level: "error", message: error instanceof Error ? error.message : String(error) }];
  }
  const fm = parseFrontMatter(text).data;
  if (fm["schema"] !== HANDOFF_SCHEMA) problems.push({ level: "error", message: `schema should be ${HANDOFF_SCHEMA}.` });
  if (!(STATUSES as readonly string[]).includes(doc.data.status)) {
    problems.push({ level: "error", message: `status "${doc.data.status}" is not one of ${STATUSES.join(", ")}.` });
  }
  if (redact(text).count > 0) problems.push({ level: "error", message: "The handoff contains something that looks like a secret." });
  if (Buffer.byteLength(text) > MAX_BYTES) problems.push({ level: "warning", message: `The handoff is over ${MAX_BYTES} bytes. A new session reads all of it.` });
  if (!doc.sections.goal) problems.push({ level: "error", message: "Goal is empty." });
  for (const message of consistencyWarnings(doc)) {
    if (message.startsWith("Status is done")) problems.push({ level: "warning", message });
  }
  if (doc.data.status === "in_progress" || doc.data.status === "ready_for_handoff") {
    const next = doc.sections.next_step;
    if (!next) problems.push({ level: "warning", message: "Next step is empty, so the next session has nowhere to start." });
    else if (!/[`/\\.]|\b(run|add|fix|make|write|update|remove|rename|test)\b/i.test(next)) {
      problems.push({ level: "warning", message: "Next step names no file, command, or action. Make it exact." });
    }
  }
  return problems;
}

/** Move the handoff into history/ so a new task can start. */
export async function archiveHandoff(cwd: string): Promise<string> {
  guardRoot(cwd);
  const text = await readText(handoffPath(cwd));
  if (text === null) throw new Error("No handoff to archive.");
  const doc = parseHandoff(text);
  const dest = path.join(archiveDir(cwd), `${stamp()}-${slug(doc.data.taskId, 30)}.md`);
  await writeText(dest, text);
  const { unlink } = await import("node:fs/promises");
  await unlink(handoffPath(cwd));
  return dest;
}

export function gitFacts(cwd: string): GitFacts {
  const git = (args: string[], trim = true): string | null => {
    try {
      const out = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      // Porcelain lines start with a meaningful space (" M file"); trimming would eat it.
      return trim ? out.trim() : out;
    } catch {
      return null;
    }
  };
  if (git(["rev-parse", "--is-inside-work-tree"]) !== "true") return { branch: null, head: null, changedFiles: [], moreChanged: 0 };
  // A repository with no commits yet has a branch name but no HEAD.
  const branch = git(["symbolic-ref", "--short", "HEAD"]) ?? git(["rev-parse", "--abbrev-ref", "HEAD"]) ?? "(detached)";
  const head = git(["rev-parse", "--short", "HEAD"]);
  // -uall lists files inside untracked folders instead of just the folder.
  const status = (git(["status", "--porcelain", "-uall"], false) ?? "").split("\n").filter(Boolean);
  // Our own state folder changes on every write; it is not the user's work.
  const files = status.map((line) => line.slice(3).trim()).filter((f) => !f.startsWith(".brief/state/"));
  return { branch, head, changedFiles: files.slice(0, 30), moreChanged: Math.max(0, files.length - 30) };
}

function emptyDoc(taskId: string): HandoffDoc {
  return {
    data: { taskId, status: "in_progress", fromTool: "unknown", revision: 0, updated: "" },
    sections: { goal: "", plan: "", decisions: "", tried_failed: "", next_step: "", open_questions: "" },
    extra: [],
  };
}

async function save(
  cwd: string,
  doc: HandoffDoc,
  sections: HandoffSections,
  meta: { status?: string | undefined; tool?: string | undefined },
): Promise<WriteResult> {
  let redactions = 0;
  const clean = (value: string): string => {
    const r = redact(value.trim());
    redactions += r.count;
    return r.text;
  };
  for (const [key] of SECTIONS) {
    const value = sections[key];
    if (value === undefined) continue;
    doc.sections[key] = key === "plan" ? planText(value as string[], clean) : clean(value as string);
  }
  if (meta.status) doc.data.status = meta.status;
  if (meta.tool) doc.data.fromTool = clean(meta.tool);
  doc.data.revision += 1;
  doc.data.updated = new Date().toISOString();
  const text = serialize(doc);
  if (Buffer.byteLength(text) > MAX_BYTES) {
    throw new Error(`The handoff would be over ${MAX_BYTES} bytes. Shorten decisions or the plan; a new session reads all of it.`);
  }
  const file = handoffPath(cwd);
  await writeText(file, text);
  return { revision: doc.data.revision, status: doc.data.status, file, redactions, warnings: consistencyWarnings(doc) };
}

/** The doc says one thing in two places; flag when they disagree. */
function consistencyWarnings(doc: HandoffDoc): string[] {
  const out: string[] = [];
  const open = doc.sections.plan.split("\n").filter((line) => /^\s*-\s*\[ \]/.test(line)).length;
  if (doc.data.status === "done" && open > 0) {
    out.push(`Status is done but ${open} plan step(s) are not ticked. Call mark_step_done for each finished step, or set the status to in_progress.`);
  }
  if ((doc.data.status === "in_progress" || doc.data.status === "ready_for_handoff") && !doc.sections.next_step) {
    out.push("Next step is empty, so the next session has nowhere to start.");
  }
  return out;
}

function planText(steps: string[], clean: (value: string) => string): string {
  return steps
    .map((raw) => clean(raw).replace(/^\s*[-*]\s*/, ""))
    .filter(Boolean)
    .map((step) => {
      const done = /^\[[xX]\]\s*/.test(step);
      const body = step.replace(/^\[[ xX]\]\s*/, "");
      return `- [${done ? "x" : " "}] ${body}`;
    })
    .join("\n");
}

function stripBullet(line: string): string {
  return line.replace(/^\s*-\s*/, "");
}

function serialize(doc: HandoffDoc): string {
  const data: FrontMatter = {
    schema: HANDOFF_SCHEMA,
    task_id: doc.data.taskId,
    status: doc.data.status,
    from_tool: doc.data.fromTool,
    revision: doc.data.revision,
    updated: doc.data.updated,
  };
  const parts: string[] = [];
  for (const [key, heading] of SECTIONS) parts.push(`## ${heading}\n\n${doc.sections[key]}`.trimEnd());
  for (const extra of doc.extra) parts.push(`## ${extra.heading}\n\n${extra.body}`.trimEnd());
  return stringifyDocument(data, parts.join("\n\n"));
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}
