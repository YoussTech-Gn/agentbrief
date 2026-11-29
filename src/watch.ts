import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { compileBrief } from "./compile.js";
import { formatCompile } from "./print.js";
import type { CompileOptions } from "./types.js";

/** Folders under `.brief/` (and `~/.brief/`) that hold agentbrief's own state, not sources. */
const IGNORED_DIRS = new Set(["backups", "inbox", "state"]);

/**
 * True when a path reported by fs.watch (relative to the watched folder) is
 * not a source layer. Compared by path segment, so `state/handoff.md` and
 * `state\\handoff.md` are ignored and `docs/statement.md` is not.
 */
export function isIgnoredWatchPath(relative: string): boolean {
  const segments = relative.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => IGNORED_DIRS.has(segment))) return true;
  const last = segments[segments.length - 1] ?? "";
  return last === "manifest.json" || last.endsWith(".tmp") || last.endsWith(".lock");
}

/** Recompile when a source layer changes. Ignores manifests, backups, the inbox, and handoff state. */
export function watchBrief(options: CompileOptions, log: (line: string) => void): () => void {
  let timer: NodeJS.Timeout | undefined;
  const run = (): void => {
    compileBrief(options)
      .then((report) => log(formatCompile(report)))
      .catch((error: unknown) => log(error instanceof Error ? error.message : "compile failed"));
  };
  const schedule = (filename: string | null): void => {
    if (!filename) return;
    if (isIgnoredWatchPath(filename)) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, 200);
  };
  const watchers: FSWatcher[] = [];
  for (const dir of [options.briefHome, path.join(options.cwd, ".brief")]) {
    try {
      watchers.push(watch(dir, { recursive: true }, (_event, file) => schedule(file ? file.toString() : null)));
    } catch {
      /* The directory is created by init. Watching a missing one is a no-op. */
    }
  }
  return () => {
    if (timer) clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  };
}
