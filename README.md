# Blast Radius

A Claude Code mod that holds a risky shell command and shows you what it would change before it runs.

> **Unofficial modified version.** The original is an example mod by Anthropic, from [anthropics/claude-code-playground](https://github.com/anthropics/claude-code-playground/tree/569c5283d9a0a7ee7938df85bb32e4f48cbb8c86/claude-code/mods/blast-radius). This repository is not affiliated with or endorsed by Anthropic.

## Changes from the original

The first commit is the original at commit `569c528`; later commits are the changes.

- Works on Windows, using `bash` and `sleep` from Git for Windows.
- Holds risky PowerShell commands as well as Bash ones.
- Doesn't hold a command only because quoted text or a heredoc mentions a risky one.
- Force pushes: every refspec is measured, and a crafted refspec can no longer make the pane say "drops no commits" ([upstream issue #27](https://github.com/anthropics/claude-code-playground/issues/27)). Deletions, `--all` and `--mirror` are reported as such.
- Migrations: the project's own status command no longer runs before you choose Proceed or Cancel (also from issue #27). The original ran it to list the pending migrations.

## What this shows

When Claude calls Bash or PowerShell with one of the commands below, Blast Radius stops the call, works out what the command would touch, and opens a pane with two buttons: **Proceed** runs the command, **Cancel** refuses it. Claude sees the refusal and the reason.

| Command | What the pane shows |
|---|---|
| `rm -r`, `rm -f`, `rm -rf` | The files it would delete, with the count and total size. Globs and `~` are expanded. |
| `Remove-Item -Recurse` or `-Force`, and its aliases (PowerShell) | The same, measured with PowerShell. Items outside the file system, such as registry keys, are listed by name. |
| `git reset --hard` | The files with uncommitted changes, from `git status --porcelain`, and `git diff --shortstat`. |
| `git checkout -- .`, `git restore .` | The files with unstaged changes. |
| `git clean` | The untracked paths it would remove, from `git clean -n` with the same flags. |
| `git push --force` (also `-f`, `--force-with-lease`, `+ref`) | The commits on the remote branch that your HEAD doesn't have, which the push would drop. |
| `manage.py migrate`, `db:migrate`, `alembic upgrade`, `prisma migrate`, any other `migrate` | That migrations would run. The pending ones aren't listed, because that would run your project's code before you choose. |

The `git` and database rows apply in both shells. If a path is a variable, or comes from a pipeline, the pane says it can't determine what would change instead of guessing.

Every other command runs as normal. If the command line moves first, with `cd dir &&`, `pushd`/`popd` or `git -C dir`, Blast Radius measures in that folder. A `cd` inside `( ... )` only applies inside the parentheses, as in the shell.

The patterns it demonstrates:

- Holding a `tool.call` until the user answers, and returning `{ deny }` with a reason Claude can act on.
- Drawing the same report in a `Pane`, or in the `AbovePrompt` band when the terminal is too narrow for a pane.
- Measuring with `$.process.run`, passing paths as arguments so nothing in them runs as shell.

## Demo

`rm -rf build` held, with the files it would delete:

![Blast Radius holding rm -rf build in a pane](screenshots/blast-radius-pane.png)

After Cancel, Claude reports that nothing was deleted:

![Claude reports the command was cancelled](screenshots/blast-radius-cancelled.png)

The second try, after Proceed:

![Claude reports the folder was deleted after Proceed](screenshots/blast-radius-proceeded.png)

`git reset --hard` in a 120-column terminal, where the report is drawn in the band above the prompt:

![Blast Radius showing git reset --hard in the band above the prompt](screenshots/blast-radius-band.png)

## How it was built

This section is from the original README, with notes on the Windows changes added at the end.

- **Model:** built with Claude in Claude Code. The test runs and screenshots used Claude Sonnet 5. The mod itself doesn't call a model.
- **Prompt(s):** the mod started as one of ten ideas Claude wrote for mods. This is the idea as written:

  > **Blast Radius.** _See what a command will touch, before it runs._ When Claude runs a risky shell command, like `rm`, `git reset`, or a migration, the mod opens a pane. The pane lists the files and branches the command would change. The developer presses Proceed, or Cancel. It uses `tool.call` to hold the call, and `ui.render` on `Pane`, with `Button` elements. It adds a safety check, and it doesn't remove any, so it's safe to show. _A bigger project,_ because each command needs its own dry run.

  The build prompt, which picked this idea and two others by number:

  > implement 1,2,7. give me zips for them. test them in claude code and get me screenshots of what they look like when used.

- **Transcript:** not shared. The build ran in an internal workspace.
- **Iterations:**
  - A hook has a 10-second budget for its own code, which is far too short to wait for a person. Time spent inside a `$` call doesn't count, so the hold is a loop that waits on `$.process.run(["sleep", "0.25"])` until a button's `onPress` sets the decision.
  - A pane needs room. In a narrow terminal Claude Code doesn't place it, so the mod checks `isPlaced` and draws the report in the `AbovePrompt` band instead.
  - Cancel has the focus when the pane opens, so pressing Enter refuses the command rather than running it.
  - An independent review before release found two problems in the measuring step, both fixed. A file named like a `find` action (for example `-delete`) that a glob matched could be read as an action while measuring, so relative paths now go to `find` with `./` in front. And a `cd` earlier on the command line was ignored, so the wrong folder was measured; the mod now follows `cd` and `git -C`. The same review led to smaller fixes: overlapping holds are queued, and the buttons always answer the command shown; an error while holding refuses the command; `git clean -e`, `src:dst` and `HEAD` force pushes are measured correctly; and sizes use `du -k`, which works on macOS as well as Linux.
  - Tested in Claude Code, before those fixes: `rm -rf build` was held for more than 30 seconds, Cancel kept the files and Proceed deleted them; `git reset --hard` listed the two changed files and Cancel kept them; `git clean -fdx` was held. Force pushes and migrations were checked against the command classifier only, not run. The fixes are covered by tests of the classifier, the measuring step and the hold queue, run with Node against a stand-in for Claude Code; they haven't been re-run in a live session.

  - On Windows, every hold ended in an error: `sleep` usually isn't on the `PATH`, `bash` can be the WSL launcher (which reported existing files as missing), and Git Bash's `/c/dir` paths can't be used as a working folder. The mod now takes `bash` and `sleep` from Git for Windows, uses `C:/dir` paths, and includes the reason when it refuses a command because of an error.
  - PowerShell commands are read with PowerShell's own parser, so text inside a string isn't mistaken for a command.
  - Bash commands were split without regard to quotes, so writing a file or a commit message that mentioned `migrate` or `rm -rf` was held. Quoted text and heredocs are now treated as data, unless something on the line runs text, such as `bash`, `ssh` or `eval`.

## Run it

**Requirements:**

- Claude Code 2.1.287 or later, where mods load by default. The mod was built and tested on 2.1.280, and `claude plugin validate` passes on 2.1.285.
- `bash`, `git`, `find` and `du` on your `PATH`. On Windows, Git for Windows with `git` on the `PATH`; the rest are found from there. For PowerShell commands, `pwsh` or Windows PowerShell.
- For the side pane, a terminal about 144 columns wide or more. Narrower terminals get the band above the prompt.

No environment variables or configuration.

**Steps:**

1. Install it:

   ```bash
   claude plugin marketplace add Tharavol/blast-radius
   claude plugin install blast-radius@tharavol-blast-radius
   ```

   If the original is installed, uninstall it first, so a command isn't held twice:

   ```bash
   claude plugin uninstall blast-radius@claude-code-playground-mods
   ```

2. Or try a clone for one session:

   ```bash
   git clone https://github.com/Tharavol/blast-radius.git
   claude --plugin-dir ./blast-radius
   ```

3. Ask Claude to run something risky in a throwaway repo, for example "delete the build folder with rm -rf build".

**Using the pane:**

- Press `1` for Proceed or `2` for Cancel. You can also click a button, or Tab to it and press Enter.
- In the band above the prompt, `1` or `2` works while the input is empty.
- If nobody answers within 10 minutes, the command is refused.
- If you interrupt the turn (Esc), the command is refused.

## Notes / limitations

- It reads the command text. It doesn't parse shell fully: aliases, `trap` commands, `xargs rm`, `find -delete`, scripts that call `rm` (including one written earlier on the same line), and wrappers such as `timeout 5 rm`, `doas rm`, `time -p rm` or `env -i rm` aren't caught.
- Only the first risky part of a command line is measured, and the pane shows the command on one line, cut off if it's long. Proceed runs the whole line as written.
- It follows `cd`, `pushd`, `popd` and `git -C` on the same line. `cd -`, and a folder that doesn't exist, can't be measured; the pane says so and still holds the command. Otherwise it starts from the session's working folder.
- In a narrow terminal the report is drawn in the band above the prompt, which only one mod can use at a time. If another mod that draws there (such as Replay Theater or Token Weather from claude-code-playground) takes the band, the Proceed and Cancel buttons may not show, and the command is refused after 10 minutes. Use a wider terminal, or turn the other mod off, when you rely on Blast Radius.
- One command is held at a time. A second risky call, from a subagent for example, waits until the first is answered.
- In PowerShell, `cmd /c`, a nested `powershell -Command`, .NET calls such as `[IO.Directory]::Delete()`, and `Clear-Content` aren't caught. Checking a command that names a watched word starts PowerShell, which adds a fraction of a second.
- It only watches the Bash and PowerShell tools. File edits and other tools aren't held.
- The `rm` count is approximate: a path matched twice is counted twice, and a file name with a line break is not counted. The list shows the first 10 files. Counts come from `find` and sizes from `du -k`, so a size is the space on disk, to the nearest kilobyte. A very large tree can take a few seconds to measure.
- The force-push list uses your last fetch of the remote branch. Without one, it can't list the dropped commits, and it says so. When the push names no remote, it assumes `origin`.
- It holds migrations but doesn't list the pending ones. To see them, press Cancel and run the tool's own status command (for example `python3 manage.py showmigrations`).
- A few harmless commands are held too, such as a commit whose message contains `; rm -rf` when `bash` is also run on that line.
- It checks one command at a time. It holds a call, but it doesn't sandbox it: after you press Proceed, the command runs as written.
- This is a safety net, not a permission system. Use [permission rules](https://code.claude.com/docs/en/settings) for a hard block.

## Dependencies

| Name | Version | License (SPDX) | Source |
| --- | --- | --- | --- |
| None | | | |

The mod has no packages to install. It calls tools that are already on the machine (listed under Requirements).

## Third-party notices

Git is a trademark of Software Freedom Conservancy. Python is a registered trademark of the Python Software Foundation. npm is a trademark of npm, Inc. Django is a registered trademark of the Django Software Foundation. Rails and Ruby on Rails are trademarks of David Heinemeier Hansson. Prisma is a trademark of Prisma Data, Inc. Alembic is an open-source project of the SQLAlchemy authors. Use of these names here is descriptive and implies no endorsement.

## Develop

```bash
claude plugin validate .
claude plugin test .
```

## License

Apache-2.0. See [LICENSE](LICENSE). Original work copyright 2026 Anthropic PBC; modifications by Tharavol. Provided as-is, with no support or maintenance implied.
