#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { captureEdits } from "./capture.js";
import { checkBrief } from "./check.js";
import { compileBrief } from "./compile.js";
import { evalBrief } from "./eval.js";
import {
  checkHandoff,
  formatForHuman,
  initHandoff,
  readHandoff,
  SECTIONS,
  viewToJson,
  writeHandoff,
  type Sections,
} from "./handoff.js";
import { parseFrontMatter } from "./frontmatter.js";
import { installHook, uninstallHook, writeCiWorkflow, type HookMode } from "./hook.js";
import { initBrief } from "./init.js";
import { serveMcp } from "./mcp.js";
import { checkFailed, formatCheck, formatCompile } from "./print.js";
import { acceptProposal, listPending, proposeChange, rejectProposal } from "./proposals.js";
import { syncBrief } from "./sync.js";
import type { CompileReport, LayerName, Profile, Scope, Variant } from "./types.js";
import { readText, toPosix } from "./util.js";
import { watchBrief } from "./watch.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

const HELP = `agentbrief — one builder brief, compiled into every AI coding tool

Install globally with \`npm install -g @coddrex/agentbrief\` (or \`npm install -g github:YoussTech-Gn/agentbrief\`).

Usage
  agentbrief init [--global] [--project] [--yes] [--lean]
  agentbrief compile [--global] [--project] [--variant short|full] [--lean|--native] [--force] [--dry-run] [--stage]
  agentbrief check [--global] [--project] [--strict] [--variant short|full]
  agentbrief capture [--global] [--project] [--include-outside]
  agentbrief hook <install|uninstall|ci> [--mode check|compile] [--force]
  agentbrief mcp
  agentbrief sync [--remote <git-url>]
  agentbrief propose --title <text> (--body <text> | --body-file <path>) [--layer personal|stack|project] [--file <path>] [--action append|prepend]
  agentbrief review [--accept <id|all>] [--reject <id>] [--reason <text>]
  agentbrief watch
  agentbrief eval [--task <file>]
  agentbrief handoff init
  agentbrief handoff show [--json]
  agentbrief handoff save --expected-revision <n> [--tool <name>] [--session <id>] [--status in_progress|blocked|done]
                          [--task <text>] [--goal <text>] [--decisions <text>] [--tried <text>] [--next <text>]
                          [--questions <text>] [--body-file <markdown with ## sections>]
  agentbrief handoff check

The personal layer lives in ~/.brief (override with BRIEF_HOME). The project layer lives in .brief/.
Generated files are marked with brief:generated. Hand-written text outside those markers is kept.
`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
      yes: { type: "boolean", short: "y", default: false },
      global: { type: "boolean", short: "g", default: false },
      project: { type: "boolean", short: "p", default: false },
      force: { type: "boolean", short: "f", default: false },
      "dry-run": { type: "boolean", default: false },
      stage: { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
      lean: { type: "boolean", default: false },
      native: { type: "boolean", default: false },
      variant: { type: "string" },
      title: { type: "string" },
      body: { type: "string" },
      "body-file": { type: "string" },
      layer: { type: "string" },
      file: { type: "string" },
      action: { type: "string" },
      source: { type: "string" },
      accept: { type: "string" },
      reject: { type: "string" },
      reason: { type: "string" },
      remote: { type: "string" },
      task: { type: "string" },
      mode: { type: "string" },
      "include-outside": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "expected-revision": { type: "string" },
      tool: { type: "string" },
      session: { type: "string" },
      status: { type: "string" },
      goal: { type: "string" },
      decisions: { type: "string" },
      tried: { type: "string" },
      next: { type: "string" },
      questions: { type: "string" },
    },
  });

  if (values.version) {
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  const command = positionals[0] ?? "help";
  if (values.help || command === "help" || command === "--help") {
    process.stdout.write(HELP);
    return;
  }

  const cwd = process.cwd();
  const home = process.env["BRIEF_HOME"] || path.join(os.homedir(), ".brief");
  const userHome = os.homedir();
  const variant = parseVariant(values.variant);
  const profile: Profile | undefined = values.lean ? "lean" : values.native ? "native" : undefined;
  const base = {
    cwd,
    briefHome: home,
    userHome,
    variant,
    scopes: scopesFrom(values.global, values.project),
    force: values.force,
    dryRun: values["dry-run"],
    profile,
    env: process.env,
  };

  switch (command) {
    case "init": {
      const result = await initBrief({
        cwd,
        briefHome: home,
        global: values.global,
        project: values.project,
        yes: values.yes || !input.isTTY,
        profile,
        prompt: values.yes || !input.isTTY ? undefined : ask,
      });
      for (const file of result.created) console.log(`created  ${file}`);
      for (const file of result.kept) console.log(`kept     ${file}`);
      for (const message of result.messages) console.log(message);
      return;
    }
    case "compile":
    case "build": {
      const report = await compileBrief(base);
      console.log(formatCompile(report));
      if (report.files.some((file) => file.status === "skipped")) process.exitCode = 1;
      if (values.stage && !values["dry-run"]) {
        const staged = stageProjectFiles(cwd, report);
        if (staged.length > 0) console.log(`staged   ${staged.join(", ")}`);
      }
      return;
    }
    case "check": {
      const report = await checkBrief({ ...base, strict: values.strict });
      console.log(formatCheck(report));
      if (checkFailed(report, values.strict)) process.exitCode = 1;
      return;
    }
    case "capture": {
      const result = await captureEdits({
        ...base,
        includeOutside: values["include-outside"],
      });
      for (const proposal of result.created) {
        console.log(`captured ${proposal.id} -> ${proposal.layer}:${proposal.file} (${proposal.source})`);
      }
      for (const item of result.skipped) {
        console.log(`skipped  ${item.displayPath} — ${item.reason}`);
      }
      if (result.created.length === 0) {
        console.log("No new edits captured from compiled files.");
      } else {
        console.log("Run `agentbrief review` to accept or reject captured proposals.");
      }
      return;
    }
    case "hook": {
      const sub = positionals[1] ?? "install";
      if (sub === "install") {
        const mode: HookMode = values.mode === "compile" ? "compile" : "check";
        const res = await installHook(cwd, mode);
        console.log(`${res.action.padEnd(9, " ")} ${res.message}`);
        return;
      }
      if (sub === "uninstall") {
        const res = await uninstallHook(cwd);
        console.log(`${res.action.padEnd(9, " ")} ${res.message}`);
        return;
      }
      if (sub === "ci") {
        const res = await writeCiWorkflow(cwd, values.force, pkg.version);
        console.log(`${res.action.padEnd(9, " ")} ${res.message}`);
        return;
      }
      throw new Error(`Unknown hook subcommand "${sub}". Use install, uninstall, or ci.`);
    }
    case "mcp": {
      await serveMcp({ ...base, version: pkg.version });
      return;
    }
    case "sync": {
      const result = syncBrief(home, values.remote);
      for (const message of result.messages) console.log(message);
      return;
    }
    case "propose": {
      const layer = await resolveLayer(values.layer, cwd);
      const file = values.file || defaultFile(layer);
      const body = await resolveBody(values.body, values["body-file"]);
      const action = values.action === "prepend" ? "prepend" : "append";
      const proposal = await proposeChange({
        cwd,
        briefHome: home,
        title: values.title ?? "",
        body,
        layer,
        file,
        action,
        source: values.source || "cli",
      });
      console.log(`pending  ${proposal.id}`);
      console.log(`layer    ${proposal.layer}`);
      console.log(`file     ${proposal.file}`);
      console.log("Nothing was changed in the source. Run `agentbrief review` to accept or reject it.");
      return;
    }
    case "review": {
      if (values.accept && values.reject) throw new Error("Pass either --accept or --reject.");
      if (values.accept) {
        const ids = values.accept === "all" ? (await listPending(cwd, home)).map((item) => item.id) : [values.accept];
        if (ids.length === 0) {
          console.log("No pending proposals.");
          return;
        }
        for (const id of ids) {
          const done = await acceptProposal(cwd, home, id);
          console.log(`accepted ${done.id} -> ${done.layer}:${done.file}`);
        }
        console.log("Source updated. Run `agentbrief compile` when you want tools to see it.");
        return;
      }
      if (values.reject) {
        const done = await rejectProposal(cwd, home, values.reject, values.reason);
        console.log(`rejected ${done.id}`);
        return;
      }
      if (!input.isTTY) {
        const pending = await listPending(cwd, home);
        if (pending.length === 0) console.log("No pending proposals.");
        for (const item of pending) console.log(`${item.id}\t${item.layer}\t${item.file}\t${item.title}`);
        if (pending.length > 0) console.log("Re-run with --accept <id> or --reject <id>.");
        return;
      }
      await reviewInteractive(cwd, home);
      return;
    }
    case "watch": {
      const report = await compileBrief(base);
      console.log(formatCompile(report));
      console.log("Watching source layers. Ctrl-C stops.");
      const close = watchBrief(base, (line) => console.log(line));
      await new Promise<void>((resolve) => {
        process.once("SIGINT", () => {
          close();
          resolve();
        });
      });
      return;
    }
    case "eval": {
      const result = await evalBrief({ ...base, task: values.task });
      console.log(`stub     wrote ${result.outFile}`);
      console.log(`tokens   without ${result.withoutBriefTokens}, with brief ${result.withBriefTokens}`);
      console.log("No model was called. See evals/README.md.");
      return;
    }
    case "handoff": {
      const sub = positionals[1] ?? "show";
      const opts = { cwd, briefHome: home };
      if (sub === "init") {
        const result = await initHandoff(opts);
        for (const file of result.created) console.log(`created  ${file}`);
        for (const message of result.messages) console.log(message);
        return;
      }
      if (sub === "show") {
        const view = await readHandoff(opts);
        console.log(values.json ? JSON.stringify(viewToJson(view), null, 2) : formatForHuman(view));
        if (!view.enabled || view.error) process.exitCode = 1;
        return;
      }
      if (sub === "check") {
        const result = await checkHandoff(opts);
        for (const error of result.errors) console.log(`error    ${error}`);
        for (const warning of result.warnings) console.log(`warning  ${warning}`);
        console.log(`${result.errors.length} error(s), ${result.warnings.length} warning(s)`);
        if (result.errors.length > 0) process.exitCode = 1;
        return;
      }
      if (sub === "save") {
        const raw = values["expected-revision"];
        if (raw === undefined || !/^\d+$/.test(raw)) {
          throw new Error("handoff save needs --expected-revision <n>: the revision `agentbrief handoff show` printed, or 0 for the first save.");
        }
        const sections: Partial<Sections> = values["body-file"] ? await sectionsFromFile(values["body-file"]) : {};
        const flags: Record<keyof Sections, string | undefined> = {
          goal: values.goal,
          decisions: values.decisions,
          tried: values.tried,
          next: values.next,
          questions: values.questions,
        };
        for (const { key } of SECTIONS) if (flags[key] !== undefined) sections[key] = flags[key];
        const result = await writeHandoff({
          ...opts,
          expectedRevision: Number(raw),
          fromTool: values.tool,
          fromSession: values.session,
          status: values.status,
          task: values.task,
          sections,
        });
        console.log(`saved    ${result.path} revision ${result.revision} (${result.bytes} bytes)`);
        if (result.redacted > 0) console.log(`redacted ${result.redacted} value(s) that looked like secrets (${result.redactedKinds.join(", ")})`);
        return;
      }
      throw new Error(`Unknown handoff subcommand "${sub}". Use init, show, save, or check.`);
    }
    default:
      throw new Error(`Unknown command "${command}".\n\n${HELP}`);
  }
}

/**
 * `git add` the project files this compile wrote, plus the manifest. Used by
 * the compile-mode pre-commit hook so the commit carries what it regenerated.
 * Only files agentbrief owns are staged, never the source layers.
 */
function stageProjectFiles(cwd: string, report: CompileReport): string[] {
  const files = report.files
    .filter((file) => file.scope === "project" && (file.status === "wrote" || file.status === "merged"))
    .map((file) => file.manifestKey);
  if (files.length === 0) return [];
  const manifest = path.join(".brief", "manifest.json");
  if (existsSync(path.join(cwd, manifest))) files.push(toPosix(manifest));
  execFileSync("git", ["add", "--", ...files], { cwd, stdio: ["ignore", "ignore", "inherit"] });
  return files;
}

/** Read `## Goal`, `## Next step`, … sections from a markdown file. Front matter in it is ignored. */
async function sectionsFromFile(file: string): Promise<Partial<Sections>> {
  const text = await readText(file);
  if (text === null) throw new Error(`Could not read ${file}.`);
  const { body } = parseFrontMatter(text);
  const out: Partial<Sections> = {};
  for (const part of body.replace(/\r\n/g, "\n").split(/^## +/m).slice(1)) {
    const newline = part.indexOf("\n");
    const heading = (newline === -1 ? part : part.slice(0, newline)).trim().toLowerCase();
    const known = SECTIONS.find((s) => s.heading.toLowerCase() === heading);
    if (known) out[known.key] = newline === -1 ? "" : part.slice(newline + 1).trim();
  }
  if (Object.keys(out).length === 0) {
    throw new Error(`${file} has none of the handoff sections (${SECTIONS.map((s) => `## ${s.heading}`).join(", ")}).`);
  }
  return out;
}

function parseVariant(value: string | undefined): Variant | undefined {
  if (value === undefined) return undefined;
  if (value === "short" || value === "full") return value;
  throw new Error('--variant must be "short" or "full".');
}

function scopesFrom(global: boolean, project: boolean): Scope[] | undefined {
  if (global && project) return ["global", "project"];
  if (global) return ["global"];
  if (project) return ["project"];
  return undefined;
}

async function resolveLayer(value: string | undefined, cwd: string): Promise<LayerName> {
  if (value === "personal" || value === "stack" || value === "project") return value;
  if (value) throw new Error('--layer must be "personal", "stack", or "project".');
  const project = await readText(path.join(cwd, ".brief", "brief.toml"));
  return project === null ? "personal" : "project";
}

function defaultFile(layer: LayerName): string {
  if (layer === "project") return "project.md";
  if (layer === "stack") throw new Error("A stack proposal needs --file <stack-id>.");
  return "preferences.md";
}

async function resolveBody(body: string | undefined, bodyFile: string | undefined): Promise<string> {
  if (bodyFile) {
    const text = await readText(bodyFile);
    if (text === null) throw new Error(`Could not read ${bodyFile}.`);
    return text;
  }
  if (body) return body;
  if (input.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString("utf8");
}

async function ask(question: string, fallback: string): Promise<string> {
  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(`${question} [${fallback}]: `);
    return answer.trim() || fallback;
  } finally {
    rl.close();
  }
}

async function reviewInteractive(cwd: string, briefHome: string): Promise<void> {
  const pending = await listPending(cwd, briefHome);
  if (pending.length === 0) {
    console.log("No pending proposals.");
    return;
  }
  const rl = readline.createInterface({ input, output });
  try {
    for (const proposal of pending) {
      console.log(`\n${proposal.id}  ${proposal.layer} -> ${proposal.file} (${proposal.action})`);
      console.log(proposal.title);
      console.log(proposal.body);
      const answer = (await rl.question("[a]ccept  [r]eject  [s]kip  [q]uit: ")).trim().toLowerCase();
      if (answer === "q" || answer === "quit") return;
      if (answer === "a" || answer === "accept") {
        await acceptProposal(cwd, briefHome, proposal.id);
        console.log("accepted");
      } else if (answer === "r" || answer === "reject") {
        const reason = await rl.question("Reason (optional): ");
        await rejectProposal(cwd, briefHome, proposal.id, reason);
        console.log("rejected");
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "brief failed";
  console.error(message);
  process.exitCode = 1;
});
