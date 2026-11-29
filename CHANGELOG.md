# Changelog

## 0.5.0

### Added

- Session handoff, off by default. `agentbrief handoff init | show [--json] | save | check` and the MCP tools `get_handoff` and `write_handoff` keep one notes file, `.brief/state/handoff.md`, that the next agent session reads to resume. Git facts are read from git each time, saves are guarded by `expected_revision` and a lock, oversized saves are refused, and secrets are redacted. With handoff off, generated files are unchanged byte for byte.

### Changed

- `watch` ignores `backups`, `inbox`, and `state` by path segment instead of by substring, so a source such as `inbox-notes.md` is no longer skipped, and `state\handoff.md` is skipped on Windows too.

## 0.4.1

### Fixed

- `eval` ignored `chars_per_token` and divided by 4. With `chars_per_token = 3`, the two arms were measured with different rules: the task alone at 4 characters per token, the brief arm as the generated file at 3 plus the task at 4. Both arms are now the length of the prompt they record divided by `chars_per_token`, and a project with no `brief.toml` uses the default 4.
- The MCP server always answered `initialize` with protocol version `2024-11-05`, whatever the client asked for. It now returns the client's version when it supports it (`2025-11-25`, `2025-06-18`, `2024-11-05`) and its latest otherwise. `2025-03-26` is not offered because it requires JSON-RPC batches, which this server does not read.

## 0.4.0

The README quick start now works on a TypeScript repository, and `check` stops blocking commits over text that is not a real problem.

### Fixed

- `init --project --yes` followed by `compile` and `check` exited 1 on any repo with a `tsconfig.json`. A stack the repo looks like but that has no file in `~/.brief/stacks/` is now skipped with a note. A stack you name in `stacks` with no file is still an error.
- `check` reported backtick text such as `feat/login` or `application/json` as a missing path. Paths found in prose are now warnings; paths in `paths:` front matter stay errors. `@scope/pkg` is not treated as a path.
- Any symbolic link in a path stopped the tool, including a dotfiles-managed `~/.claude`. Links are now refused only inside the project. Outside it they are followed, and a linked file is written through so the link stays.
- A framework agentbrief cannot detect (NestJS, Hono, Astro…) was an error. It is now a warning that it could not be checked.
- Front matter `applies_to: ["src/api/**"]` produced a rule with a broken glob. Inline `[a, b]` lists now work, and `#` inside quotes is kept.
- `brief.toml` read a multi-line array as empty and ignored `chars_per_token = 3.5`. Both now work, and escapes are decoded in one pass.
- `capture --include-outside` captured the same text again after it was accepted.
- MCP `propose_rule` on the stack layer without `file` targeted `stacks/preferences.md`. It now asks for the file.
- Two proposals with the same title in the same second shared an id and the second overwrote the first.

### Changed

- Front matter and `brief.toml` that agentbrief cannot read now stop compilation with the file and line, instead of being read wrongly. This covers nested maps, `|` blocks, unquoted TOML strings, and unknown lines.
- `--native` no longer turns on a target that `brief.toml` sets to `false`. `init --lean` now leaves Cursor, Windsurf, and Grok unset instead of writing `false`. If you created a lean config with an earlier version and want `--native` to work, delete those three lines.
- The pre-commit hook fails the commit when the command fails, even if your own hook lines follow it. It follows `core.hooksPath` (husky) and works in git worktrees.
- `hook install --mode compile` runs the new `compile --project --stage`, which `git add`s the files it regenerated and the manifest.
- `hook ci` pins the workflow to the installed version.

## 0.3.1 and earlier

See the git history.
