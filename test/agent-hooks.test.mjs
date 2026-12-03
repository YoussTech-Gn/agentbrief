import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { utimes } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { installClaudeHooks, sessionStartOutput, stopOutput, uninstallClaudeHooks } from "../dist/agent-hooks.js";
import { initHandoff, writeHandoff } from "../dist/handoff.js";
import { cliPath, makeWorkspace, read, write } from "./helpers.mjs";

test("install merges into existing settings, is idempotent, and uninstall removes only ours", async () => {
  const ws = await makeWorkspace();
  try {
    const file = path.join(ws.cwd, ".claude", "settings.json");
    const mine = { type: "command", command: "echo mine" };
    await write(file, JSON.stringify({ model: "x", hooks: { Stop: [{ hooks: [mine] }] } }));
    const first = await installClaudeHooks(ws.cwd);
    assert.equal(first.action, "updated");
    assert.ok(first.backup);
    const settings = JSON.parse(await read(file));
    assert.equal(settings.model, "x");
    assert.equal(settings.hooks.Stop.length, 2);
    assert.equal(settings.hooks.SessionStart[0].matcher, "startup|resume|compact");
    assert.equal((await installClaudeHooks(ws.cwd)).action, "unchanged");
    assert.equal((await uninstallClaudeHooks(ws.cwd)).action, "removed");
    const after = JSON.parse(await read(file));
    assert.deepEqual(after, { model: "x", hooks: { Stop: [{ hooks: [mine] }] } });
    assert.equal((await uninstallClaudeHooks(ws.cwd)).action, "unchanged");
  } finally {
    await ws.cleanup();
  }
});

test("install refuses settings it cannot parse, and --local uses settings.local.json", async () => {
  const ws = await makeWorkspace();
  try {
    await write(path.join(ws.cwd, ".claude", "settings.json"), "{ not json");
    await assert.rejects(installClaudeHooks(ws.cwd), /not valid JSON/);
    const res = await installClaudeHooks(ws.cwd, true);
    assert.match(res.file, /settings\.local\.json$/);
    assert.equal(res.action, "installed");
  } finally {
    await ws.cleanup();
  }
});

test("session start is silent without a handoff and injects it when one exists", async () => {
  const ws = await makeWorkspace();
  try {
    assert.equal(await sessionStartOutput(ws.cwd), null);
    await initHandoff(ws.cwd, "Ship the thing");
    const out = JSON.parse(await sessionStartOutput(ws.cwd));
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(out.hookSpecificOutput.additionalContext, /Ship the thing/);
    await writeHandoff(ws.cwd, { status: "done" });
    assert.equal(await sessionStartOutput(ws.cwd), null);
  } finally {
    await ws.cleanup();
  }
});

test("stop blocks once, only when work happened after the handoff", async () => {
  const ws = await makeWorkspace();
  try {
    execFileSync("git", ["init", "-q"], { cwd: ws.cwd });
    assert.equal(await stopOutput(ws.cwd, {}), null, "no handoff, no block");
    await initHandoff(ws.cwd, "Do work");
    await write(path.join(ws.cwd, "a.txt"), "x");
    // Handoff is newer than the file: nothing to ask for.
    const old = new Date(Date.now() - 60_000);
    await utimes(path.join(ws.cwd, "a.txt"), old, old);
    assert.equal(await stopOutput(ws.cwd, {}), null);
    // The file changes after the handoff was written.
    const later = new Date(Date.now() + 60_000);
    await utimes(path.join(ws.cwd, "a.txt"), later, later);
    const blocked = JSON.parse(await stopOutput(ws.cwd, {}));
    assert.equal(blocked.decision, "block");
    assert.match(blocked.reason, /write_handoff/);
    assert.equal(await stopOutput(ws.cwd, { stop_hook_active: true }), null, "never loops");
    await writeHandoff(ws.cwd, { status: "blocked" });
    assert.equal(await stopOutput(ws.cwd, {}), null);
  } finally {
    await ws.cleanup();
  }
});

test("the agent-hook command reads the hook payload from stdin and never fails the session", async () => {
  const ws = await makeWorkspace();
  try {
    await initHandoff(ws.cwd, "Via the cli");
    const run = (arg, stdin) => spawnSync(process.execPath, [cliPath, "agent-hook", arg], { cwd: ws.root, input: stdin, encoding: "utf8" });
    const start = run("session-start", JSON.stringify({ cwd: ws.cwd }));
    assert.equal(start.status, 0);
    assert.match(JSON.parse(start.stdout).hookSpecificOutput.additionalContext, /Via the cli/);
    const junk = run("stop", "not json");
    assert.equal(junk.status, 0);
    assert.equal(run("bogus", "{}").status, 0);
  } finally {
    await ws.cleanup();
  }
});
