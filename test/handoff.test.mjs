import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { handleMcpRequest } from "../dist/mcp.js";
import { archiveHandoff, checkHandoff, initHandoff, markStepDone, readHandoff, redact, renderHandoff, writeHandoff } from "../dist/handoff.js";
import { evalBrief } from "../dist/eval.js";
import { compileBrief } from "../dist/compile.js";
import { compileOptions, makeWorkspace, read, write } from "./helpers.mjs";
import path from "node:path";

test("handoff round trip keeps flat front matter and merges sections", async () => {
  const ws = await makeWorkspace();
  try {
    await initHandoff(ws.cwd, "Migrate auth to JWT", "claude");
    await writeHandoff(ws.cwd, {
      sections: { plan: ["Add token service", "Migrate login", "Migrate refresh"], next_step: "Run `npm test` and fix refresh.spec.ts" },
      tool: "claude",
    });
    const second = await writeHandoff(ws.cwd, { sections: { decisions: "Use jose, not jsonwebtoken." }, status: "ready_for_handoff" });
    assert.equal(second.revision, 3);
    const doc = await readHandoff(ws.cwd);
    assert.equal(doc.data.status, "ready_for_handoff");
    assert.equal(doc.sections.goal, "Migrate auth to JWT");
    assert.match(doc.sections.plan, /- \[ \] Migrate login/);
    assert.match(doc.sections.decisions, /jose/);
    const tick = await markStepDone(ws.cwd, 2);
    assert.equal(tick.remaining, 2);
    assert.match((await readHandoff(ws.cwd)).sections.plan, /- \[x\] Migrate login/);
    await assert.rejects(markStepDone(ws.cwd, 9), /1 to 3/);
    assert.deepEqual(await checkHandoff(ws.cwd), []);
  } finally {
    await ws.cleanup();
  }
});

test("write_handoff refuses a stale revision and redacts secrets", async () => {
  const ws = await makeWorkspace();
  try {
    await initHandoff(ws.cwd, "Ship feature");
    const first = await writeHandoff(ws.cwd, { sections: { decisions: "token = abcdef123456 was used" } });
    assert.equal(first.redactions, 1);
    assert.doesNotMatch(await read(first.file), /abcdef123456/);
    await assert.rejects(writeHandoff(ws.cwd, { sections: { goal: "x" }, expectedRevision: 1 }), /revision 2/);
    await assert.rejects(writeHandoff(ws.cwd, { status: "nope" }), /status must be/);
    assert.equal(redact("Bearer abcdefghijklmnop1234").count, 1);
  } finally {
    await ws.cleanup();
  }
});

test("rendered handoff carries git facts and the state folder stays out of compiled files", async () => {
  const ws = await makeWorkspace();
  try {
    execFileSync("git", ["init", "-q"], { cwd: ws.cwd });
    execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init"], { cwd: ws.cwd });
    await write(path.join(ws.cwd, ".brief", "brief.toml"), 'version = 1\n');
    await write(path.join(ws.cwd, ".brief", "project.md"), "# Project\n\nUse tabs.\n");
    await write(path.join(ws.cwd, "src.txt"), "x\n");
    // A tracked file modified in the work tree starts its status line with a space.
    await write(path.join(ws.cwd, "a-tracked.txt"), "a\n");
    execFileSync("git", ["add", "a-tracked.txt"], { cwd: ws.cwd });
    execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "-qm", "add"], { cwd: ws.cwd });
    await write(path.join(ws.cwd, "a-tracked.txt"), "b\n");
    await initHandoff(ws.cwd, "Do the thing");
    await writeHandoff(ws.cwd, { sections: { next_step: "Edit src.txt" } });
    const text = await renderHandoff(ws.cwd);
    assert.match(text, /Branch: .* at [0-9a-f]+/);
    assert.match(text, /src\.txt/);
    assert.match(text, / {2}- a-tracked\.txt/);
    assert.doesNotMatch(text, /\.brief\/state/);
    await compileBrief(compileOptions(ws, { scopes: ["project"] }));
    assert.doesNotMatch(await read(path.join(ws.cwd, "AGENTS.md")), /Do the thing/);
    const archived = await archiveHandoff(ws.cwd);
    assert.match(archived, /history/);
    assert.equal(await readHandoff(ws.cwd), null);
  } finally {
    await ws.cleanup();
  }
});

test("check flags a vague next step and a hand-written secret", async () => {
  const ws = await makeWorkspace();
  try {
    await initHandoff(ws.cwd, "Goal here");
    await writeHandoff(ws.cwd, { sections: { next_step: "continue" } });
    const problems = await checkHandoff(ws.cwd);
    assert.equal(problems.length, 1);
    assert.equal(problems[0].level, "warning");
  } finally {
    await ws.cleanup();
  }
});

test("mcp negotiates the protocol version and serves resources and handoff tools", async () => {
  const ws = await makeWorkspace();
  try {
    await write(path.join(ws.cwd, ".brief", "brief.toml"), 'version = 1\n');
    await write(path.join(ws.cwd, ".brief", "project.md"), "# Project\n\nUse tabs.\n");
    const ctx = { ...compileOptions(ws), version: "t" };
    const known = await handleMcpRequest({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }, ctx);
    assert.equal(known.result.protocolVersion, "2024-11-05");
    const unknown = await handleMcpRequest({ id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, ctx);
    assert.equal(unknown.result.protocolVersion, "2025-06-18");
    assert.ok(unknown.result.capabilities.resources);
    const list = await handleMcpRequest({ id: 3, method: "resources/list" }, ctx);
    assert.deepEqual(list.result.resources.map((r) => r.uri), ["brief://project", "brief://handoff"]);
    const proj = await handleMcpRequest({ id: 4, method: "resources/read", params: { uri: "brief://project" } }, ctx);
    assert.match(proj.result.contents[0].text, /Use tabs/);
    const call = (name, args) => handleMcpRequest({ id: 5, method: "tools/call", params: { name, arguments: args } }, ctx);
    assert.match((await call("get_handoff", {})).result.content[0].text, /No handoff found/);
    await initHandoff(ws.cwd, "Via mcp");
    const wrote = await call("write_handoff", { plan: ["one", "two"], next_step: "Run `npm test`", tool: "codex" });
    assert.equal(JSON.parse(wrote.result.content[0].text).revision, 2);
    const ticked = await call("mark_step_done", { step: 1 });
    assert.equal(JSON.parse(ticked.result.content[0].text).remaining, 1);
    assert.match((await call("get_handoff", {})).result.content[0].text, /\[x\] one/);
  } finally {
    await ws.cleanup();
  }
});

test("eval token estimate follows chars_per_token", async () => {
  const ws = await makeWorkspace();
  try {
    await write(path.join(ws.cwd, ".brief", "brief.toml"), "version = 1\n[budget]\nchars_per_token = 2\n");
    await write(path.join(ws.cwd, ".brief", "project.md"), "# Project\n\nUse tabs.\n");
    await write(path.join(ws.cwd, "task.md"), "x".repeat(40));
    const result = await evalBrief({ ...compileOptions(ws), task: path.join(ws.cwd, "task.md"), outDir: path.join(ws.root, "out") });
    assert.equal(result.withoutBriefTokens, 20);
    assert.ok(result.withBriefTokens > 20);
  } finally {
    await ws.cleanup();
  }
});

test("an Arabic goal gets a usable task id, and a done handoff with open steps is flagged", async () => {
  const ws = await makeWorkspace();
  try {
    await initHandoff(ws.cwd, "ابنِ صفحة تسجيل دخول بسيطة");
    const doc = await readHandoff(ws.cwd);
    assert.match(doc.data.taskId, /^task-\d{8}t\d{4}$/);
    const result = await writeHandoff(ws.cwd, { sections: { plan: ["one", "two"] }, status: "done" });
    assert.match(result.warnings[0], /2 plan step/);
    assert.ok((await checkHandoff(ws.cwd)).some((p) => /not ticked/.test(p.message)));
    await markStepDone(ws.cwd, 1);
    const last = await markStepDone(ws.cwd, 2);
    assert.equal(last.remaining, 0);
    assert.ok(!(await checkHandoff(ws.cwd)).some((p) => /not ticked/.test(p.message)));
  } finally {
    await ws.cleanup();
  }
});
