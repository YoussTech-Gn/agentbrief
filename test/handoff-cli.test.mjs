import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import path from "node:path";
import { compileBrief } from "../dist/compile.js";
import { initHandoff, readHandoff, sectionsFromMarkdown } from "../dist/handoff.js";
import { writeMcpConfig } from "../dist/mcp-config.js";
import { cliPath, compileOptions, makeWorkspace, read, write } from "./helpers.mjs";

function run(ws, args, input) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: ws.cwd,
    input,
    encoding: "utf8",
    env: { ...process.env, BRIEF_HOME: ws.briefHome, HOME: ws.userHome, USERPROFILE: ws.userHome },
  });
}

test("sectionsFromMarkdown reads known sections and rejects stray text", () => {
  const s = sectionsFromMarkdown("## Plan\n- [x] one\n- [ ] two\n\n## Next step (exact)\nRun `npm test`\n");
  assert.deepEqual(s.plan, ["[x] one", "[ ] two"]);
  assert.equal(s.next_step, "Run `npm test`");
  assert.equal(s.goal, undefined);
  assert.throws(() => sectionsFromMarkdown("## Notes\nhi"), /Unknown section/);
  assert.throws(() => sectionsFromMarkdown("loose text"), /under a heading/);
});

test("handoff write reads stdin and keeps backticks; step ticks a plan line", async () => {
  const ws = await makeWorkspace();
  try {
    await initHandoff(ws.cwd, "Ship it", "claude");
    const res = run(ws, ["handoff", "write", "--tool", "cursor", "--status", "ready_for_handoff"], "## Plan\n- [ ] first\n- [ ] second\n\n## Next step (exact)\nRun `node --test` in app/\n");
    assert.equal(res.status, 0, res.stderr);
    const doc = await readHandoff(ws.cwd);
    assert.equal(doc.data.fromTool, "cursor");
    assert.equal(doc.data.status, "ready_for_handoff");
    assert.match(doc.sections.next_step, /`node --test`/);
    const step = run(ws, ["handoff", "step", "1"]);
    assert.equal(step.status, 0, step.stderr);
    assert.match((await readHandoff(ws.cwd)).sections.plan, /- \[x\] first/);
    const stale = run(ws, ["handoff", "write", "--expected-revision", "1"], "## Goal\nx\n");
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /revision/);
  } finally {
    await ws.cleanup();
  }
});

test("handoff write from a file and with nothing to write", async () => {
  const ws = await makeWorkspace();
  try {
    await initHandoff(ws.cwd, "Ship it");
    await write(path.join(ws.cwd, "update.md"), "## Decisions (and why)\nUse X because Y.\n");
    assert.equal(run(ws, ["handoff", "write", "--file", "update.md"]).status, 0);
    assert.match((await readHandoff(ws.cwd)).sections.decisions, /Use X/);
    const empty = run(ws, ["handoff", "write"], "");
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /Nothing to write/);
  } finally {
    await ws.cleanup();
  }
});

test("mcp-config writes each tool's file, merges, is idempotent, and refuses bad JSON", async () => {
  const ws = await makeWorkspace();
  try {
    await write(path.join(ws.cwd, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } }, keep: 1 }));
    const first = await writeMcpConfig(ws.cwd);
    assert.deepEqual(first.map((r) => r.action), ["updated", "created", "created"]);
    const claude = JSON.parse(await read(path.join(ws.cwd, ".mcp.json")));
    assert.equal(claude.keep, 1);
    assert.equal(claude.mcpServers.other.command, "x");
    assert.deepEqual(claude.mcpServers.agentbrief, { command: "agentbrief", args: ["mcp"] });
    const cursor = JSON.parse(await read(path.join(ws.cwd, ".cursor", "mcp.json")));
    assert.equal(cursor.mcpServers.agentbrief.command, "agentbrief");
    assert.ok(JSON.parse(await read(path.join(ws.cwd, ".gemini", "settings.json"))).mcpServers.agentbrief);
    assert.deepEqual((await writeMcpConfig(ws.cwd)).map((r) => r.action), ["unchanged", "unchanged", "unchanged"]);
    await write(path.join(ws.cwd, ".cursor", "mcp.json"), "{ nope");
    await assert.rejects(writeMcpConfig(ws.cwd, ["cursor"]), /not valid JSON/);
    await assert.rejects(writeMcpConfig(ws.cwd, ["vim"]), /Unknown tool/);
    assert.match(run(ws, ["mcp-config", "codex"]).stdout, /codex mcp add agentbrief/);
  } finally {
    await ws.cleanup();
  }
});

test("compiled brief mentions the handoff only when the project has one", async () => {
  const ws = await makeWorkspace();
  try {
    await write(path.join(ws.cwd, ".brief", "project.md"), "# Project\n\nUse tabs.\n");
    await compileBrief(compileOptions(ws, { scopes: ["project"] }));
    assert.doesNotMatch(await read(path.join(ws.cwd, "AGENTS.md")), /handoff/i);
    await initHandoff(ws.cwd, "Ship it");
    await compileBrief(compileOptions(ws, { scopes: ["project"] }));
    const agents = await read(path.join(ws.cwd, "AGENTS.md"));
    assert.match(agents, /## Handoff/);
    assert.match(agents, /agentbrief handoff write/);
    assert.match(agents, /handoff archive/);
  } finally {
    await ws.cleanup();
  }
});
