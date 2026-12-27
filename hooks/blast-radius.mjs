// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0
// Modified by Tharavol, 2026: Windows and PowerShell support, fewer false
// alarms on quoted text, and stricter force-push reports. See README.md.
//
// Blast Radius: holds a risky Bash or PowerShell command and shows what it would
// change.
//
// tool.call (Bash, PowerShell): if the command is risky, work out its blast
// radius, open a pane with Proceed and Cancel, and hold the call until one is
// pressed.
// ui.render (Pane): draws the report. If the surface won't place the pane (a
// narrow terminal), the same report is drawn in the AbovePrompt band instead.
//
// Holding: a hook has 10 s of its own time, but time spent inside a `$` call
// (other than `$.clock.sleep`) is free. So the hold loop waits on a short sleep
// process until a button's onPress sets the decision.
//
// The host reads `on(...)` and `$.noun.method(...)` from source, so they are
// spelled literally, and helpers that take `$` are top-level functions.

const PANE_ID = "blast-radius";
const POLL_SECONDS = "0.25";
const HOLD_LIMIT_MS = 10 * 60 * 1000;
const LIST_MAX = 10;

// The call being held, or null. Only one is held at a time.
let held = null;

export function register(on) {
  on("tool.call", { tool: "Bash" }, async ($, e, next) => {
    const risk = classify(String(e.command ?? ""));
    return risk === null ? next(e) : hold($, e, next, risk);
  }).catch(refuse);

  on("tool.call", { tool: "PowerShell" }, async ($, e, next) => {
    const risk = await classifyPowerShell($, String(e.command ?? ""));
    return risk === null ? next(e) : hold($, e, next, risk);
  }).catch(refuse);

  on("ui.render", { component: "Pane" }, ($, e, next) => {
    if (e.requestId !== PANE_ID || held === null || held.report === null) {
      return next(e);
    }
    return draw($.ui.resolve(e), held);
  });

  on("ui.render", { component: "AbovePrompt" }, ($, e, next) => {
    if (held === null || held.report === null || held.where !== "band") {
      return next(e);
    }
    return draw($.ui.resolve(e), held);
  });
}

/** Stands in for a tool.call hook that failed: a command it never judged doesn't run. */
function refuse($, e, next) {
  return next.called ? next(e) : { deny: "Blast Radius failed while checking this command, so it did not run. Do not retry it unless the user asks you to." };
}

/** Holds one risky call until the user answers, then runs or refuses it. */
async function hold($, e, next, risk) {
  // One hold at a time. If another risky call is already held (a subagent's,
  // say), wait until it is answered. `held` is claimed with no await between
  // the check and the claim, so two waiting calls can't both get through.
  while (held !== null) {
    if (next.signal.aborted) {
      return { deny: "Blast Radius held this command and did not run it: the turn was interrupted. Do not retry it unless the user asks you to." };
    }
    await pause($);
  }
  const mine = { command: String(e.command), risk, report: null, decision: null, where: "pane" };
  held = mine;

  let opened = { isPlaced: false };
  let decision;
  let summary = risk.label;
  let failure = "";
  try {
    // Measure where the command will run: the session folder, moved by any
    // `cd dir &&` or `git -C dir` earlier in the same command line.
    const sessionCwd = await $.session.cwd();
    const cwd = risk.dir ? await resolveDir($, sessionCwd, risk) : sessionCwd;
    mine.report = cwd === null
      ? { summary: `${risk.label} in ${risk.dir}`, lines: [], note: `Couldn't find the folder ${risk.dir}, so I couldn't measure what this would change.` }
      : await measure($, risk, cwd);
    summary = mine.report.summary;

    try {
      opened = await $.ui.open({ id: PANE_ID, title: "Blast Radius", focus: true, rows: paneRows(mine.report) });
    } catch (error) {
      opened = { isPlaced: false, reason: `no-surface: ${errorText(error)}` };
    }
    if (!opened.isPlaced) {
      mine.where = "band";
      // With no surface to draw on, the band wouldn't show either: ask in a dialog.
      if (String(opened.reason ?? "").startsWith("no-surface")) {
        mine.decision = await askInDialog($, mine);
      }
    }
    $.ui.invalidate("ui.render");

    const startedAt = await $.clock.now();
    while (mine.decision === null) {
      if (next.signal.aborted) {
        mine.decision = "interrupted";
        break;
      }
      if ((await $.clock.now()) - startedAt > HOLD_LIMIT_MS) {
        mine.decision = "timeout";
        break;
      }
      await pause($);
    }
  } catch (error) {
    mine.decision = "error"; // anything unexpected refuses the command
    failure = errorText(error);
  } finally {
    decision = mine.decision;
    // Close this call's pane before releasing the hold, so the next call's
    // pane can't be the one that gets closed.
    try {
      if (opened.isPlaced) {
        await $.ui.close({ id: PANE_ID });
      }
    } catch {
      // the pane is already gone
    }
    if (held === mine) {
      held = null;
    }
    $.ui.invalidate("ui.render");
  }

  if (decision === "proceed") {
    $.ui.toast("Blast Radius: running it");
    return next(e);
  }
  const why = {
    cancel: "the user pressed Cancel",
    timeout: "no answer within 10 minutes",
    interrupted: "the turn was interrupted",
    error: `Blast Radius hit an error while holding it (${failure})`,
  }[decision] ?? "no answer was recorded";
  return {
    deny: `Blast Radius held this command and did not run it: ${why}. It would have: ${summary}. Do not retry it unless the user asks you to.`,
  };
}

/** The same question in Claude Code's own dialog. Rejects if nobody can be asked. */
async function askInDialog($, mine) {
  const { report } = mine;
  const files = report.lines.length > 0 ? ` Including: ${report.lines.slice(0, 5).join(", ")}.` : "";
  const answer = await $.ui.ask(
    `Blast Radius is holding: ${mine.command.slice(0, 300)}\nIt would: ${report.summary}.${files} ${report.note ?? ""}\nRun it?`,
    { header: "Blast Radius", options: ["Cancel", "Proceed"] },
  );
  return answer === "Proceed" ? "proceed" : "cancel";
}

function errorText(error) {
  return String(error?.message ?? error).trim().slice(0, 200);
}

// ---- The tools on this machine --------------------------------------------

let tools = null;

/**
 * { windows, bash, sleep }. On Windows, `bash` on the PATH is often the WSL
 * launcher, which sees other paths, and `sleep` is often missing, so both are
 * taken from Git for Windows. bash is null if it isn't there.
 */
async function findTools($) {
  if (tools !== null) {
    return tools;
  }
  if ((await $.env.get("OS")) !== "Windows_NT") {
    tools = { windows: false, bash: "bash", sleep: ["sleep", POLL_SECONDS] };
    return tools;
  }
  const works = async (argv) => {
    try {
      return (await $.process.run(argv, { timeoutMs: 5000 })).exitCode === 0;
    } catch {
      return false;
    }
  };
  let root = "";
  try {
    // For example C:/Program Files/Git/ucrt64/libexec/git-core.
    const run = await $.process.run(["git", "--exec-path"], { timeoutMs: 5000 });
    root = run.stdout.trim().replace(/[\\/][^\\/]+[\\/]libexec[\\/]git-core$/, "");
  } catch {
    // no git on the PATH
  }
  let bash = null;
  for (const path of [await $.env.get("CLAUDE_CODE_GIT_BASH_PATH"), root && `${root}/bin/bash.exe`]) {
    if (bash === null && path && await works([path, "-c", "exit 0"])) {
      bash = path;
    }
  }
  const sleep = `${root}/usr/bin/sleep.exe`;
  tools = {
    windows: true,
    bash,
    sleep: root && await works([sleep, "0"])
      ? [sleep, POLL_SECONDS]
      : ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `Start-Sleep -Milliseconds ${POLL_SECONDS * 1000}`],
  };
  return tools;
}

async function pause($) {
  await $.process.run((await findTools($)).sleep, { timeoutMs: 5000 });
}

async function runBash($, script, args, init) {
  const { bash } = await findTools($);
  if (bash === null) {
    throw new Error("Git Bash was not found. Install Git for Windows, or set CLAUDE_CODE_GIT_BASH_PATH.");
  }
  return await $.process.run([bash, "-c", script, "blast-radius", ...args], init);
}

// ---- What counts as risky -------------------------------------------------

// sudo options that take a value, so the value isn't read as the command.
const SUDO_VALUE_OPTIONS = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"]);
// Commands that never run a migration, whatever words they are given.
const READ_ONLY = new Set(["ls", "cat", "echo", "printf", "grep", "rg", "find", "less", "head", "tail", "cd", "git"]);

/** A folder a later `cd arg` moves to, given the folder so far (null = the session folder). */
function joinDir(dir, arg) {
  if (arg === undefined || arg === "~" || /^(?:[\\/]|~[\\/]|[A-Za-z]:)/.test(arg)) {
    return arg ?? "~";
  }
  return dir ? `${dir}/${arg}` : arg;
}

// Commands that run text they are given. With one of these on the line, quoted
// text and heredocs are read as commands too; otherwise they are only data.
const RUNNERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "eval", "source", "ssh", "su", "wsl", "cmd", "pwsh", "powershell"]);

/** The first risky command in a Bash command line, or null. */
function classify(command) {
  const { items } = readShell(command.replace(/\r\n/g, "\n"));
  const runsText = items.some(({ words }) => words?.some((w, i) =>
    RUNNERS.has(w.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "")) || (i === 0 && (w === "." || w.startsWith("$")))));
  // dir is where a `cd` earlier on the line moved to; null means the session folder.
  return classifyItems(items, { dir: null, pushed: [] }, runsText);
}

function classifyItems(items, state, runsText) {
  const scopes = []; // dir to restore when a ( subshell ) closes
  for (const item of items) {
    if (item.open) {
      scopes.push(state.dir);
      continue;
    }
    if (item.close) {
      if (scopes.length > 0) {
        state.dir = scopes.pop(); // a cd inside ( ... ) doesn't outlive it
      }
      continue;
    }
    const risk = classifySegment([...item.words], state.dir, state.pushed);
    if (risk !== null && risk.cd === undefined) {
      return risk;
    }
    if (risk !== null) {
      state.dir = risk.cd; // a cd, pushd or popd moved the folder
    }
    for (const text of runsText ? item.data : []) {
      const inner = classifyItems(readShell(text).items, { dir: state.dir, pushed: [] }, true);
      if (inner !== null) {
        return inner;
      }
    }
  }
  return null;
}

/**
 * Splits shell text into { words, data } commands, with { open } and { close }
 * around each subshell. `data` is the command's quoted text and heredoc bodies.
 * A $( ... ) or `...` is listed as a subshell before the command that uses it.
 * Stops at an unmatched ) when `nested`; `end` is where it stopped.
 */
function readShell(text, start = 0, nested = false) {
  const items = [];
  let words = [];
  let data = [];
  let word = null; // null between words; "" for an empty quoted one
  let skip = false; // the next word is a redirect's target, not an argument
  let heredocs = [];
  let depth = 0;
  let i = start;

  const endWord = () => {
    if (word !== null && !skip) {
      words.push(word);
    }
    if (word !== null) {
      skip = false;
    }
    word = null;
  };
  const endCommand = () => {
    endWord();
    skip = false;
    if (words.length > 0 || data.length > 0) {
      items.push({ words, data });
    }
    words = [];
    data = [];
  };
  /** Reads the $( ... ) or `...` at `at` in `source` into items; returns where it ends. */
  const substitution = (source, at) => {
    let inner;
    let end;
    if (source[at] === "`") {
      end = at + 1;
      while (end < source.length && source[end] !== "`") {
        end += source[end] === "\\" ? 2 : 1;
      }
      inner = readShell(source.slice(at + 1, end).replace(/\\([`\\$])/g, "$1")).items;
      end += 1;
    } else {
      const read = readShell(source, at + 2, true);
      inner = read.items;
      end = read.end + 1;
    }
    items.push({ open: true }, ...inner, { close: true });
    return end;
  };
  /** Reads text where only \, $( ) and ` ` are special, up to `stop`. */
  const expandable = (source, at, stop) => {
    let value = "";
    let k = at;
    while (k < source.length && source[k] !== stop) {
      if (source[k] === "\\" && k + 1 < source.length) {
        value += /[$`"\\\n]/.test(source[k + 1]) ? source[k + 1] : source.slice(k, k + 2);
        k += 2;
      } else if (source[k] === "`" || source.startsWith("$(", k)) {
        const end = substitution(source, k);
        value += source.slice(k, end);
        k = end;
      } else {
        value += source[k];
        k += 1;
      }
    }
    return { value, end: k + 1 };
  };
  const quoted = ({ value, end }) => {
    word = (word ?? "") + value;
    if (/\s/.test(value)) {
      data.push(value);
    }
    i = end;
  };

  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      if (text[i + 1] !== "\n") {
        word = (word ?? "") + (text[i + 1] ?? "");
      }
      i += 2;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      quoted({ value: text.slice(i + 1, end < 0 ? text.length : end), end: end < 0 ? text.length : end + 1 });
    } else if (text.startsWith("$'", i)) {
      const body = /^(?:[^'\\]|\\[\s\S])*/.exec(text.slice(i + 2))[0];
      quoted({ value: body, end: i + 3 + body.length });
    } else if (c === '"') {
      quoted(expandable(text, i + 1, '"'));
    } else if (c === "`" || text.startsWith("$(", i) || text.startsWith("<(", i) || text.startsWith(">(", i)) {
      const end = substitution(text, i);
      word = (word ?? "") + text.slice(i, end);
      i = end;
    } else if (text.startsWith("${", i)) {
      const { value, end } = expandable(text, i + 2, "}");
      word = `${word ?? ""}\${${value}}`;
      i = end;
    } else if (c === "#" && word === null) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end;
    } else if (c === "\n") {
      endCommand();
      i += 1;
      for (const { tag, tabs, literal, into } of heredocs) {
        const body = [];
        while (i < text.length) {
          const end = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
          const line = text.slice(i, end);
          i = Math.min(end + 1, text.length);
          if ((tabs ? line.replace(/^\t+/, "") : line) === tag) {
            break;
          }
          body.push(line);
        }
        into.push(body.join("\n"));
        if (!literal) {
          expandable(body.join("\n"), 0, undefined); // its $( ... ) runs, whoever reads it
        }
      }
      heredocs = [];
    } else if (/\s/.test(c)) {
      endWord();
      i += 1;
    } else if (c === "<" || c === ">" || text.startsWith("&>", i)) {
      if (/^\d+$/.test(word ?? "")) {
        word = null; // the 2 in 2>
      }
      endWord();
      const heredoc = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([^\s<>|&;()'"]+))/.exec(text.slice(i));
      const tag = heredoc && (heredoc[2] ?? heredoc[3] ?? heredoc[5]);
      const tabs = heredoc?.[1] === "-";
      // Without its closing line it isn't a heredoc (1 << 2, say), and what follows is still read.
      if (heredoc && text.slice(i).split("\n").slice(1).some((l) => (tabs ? l.replace(/^\t+/, "") : l) === tag)) {
        heredocs.push({ tag, tabs, literal: heredoc[5] === undefined || heredoc[4] !== "", into: data });
        i += heredoc[0].length;
      } else {
        i += /^(?:<<<|<<|&>>|&>|>>|>&|<&|>\||<>|<|>)/.exec(text.slice(i))[0].length;
        skip = true;
      }
    } else if (c === "(" && /[?*+@!]$/.test(word ?? "")) {
      const end = text.indexOf(")", i); // an extended glob, such as !(keep)
      word += text.slice(i, end < 0 ? text.length : end + 1);
      i = end < 0 ? text.length : end + 1;
    } else if (c === "(") {
      endCommand();
      items.push({ open: true });
      depth += 1;
      i += 1;
    } else if (c === ")") {
      endCommand();
      if (nested && depth === 0) {
        return { items, end: i };
      }
      items.push({ close: true });
      depth = Math.max(0, depth - 1);
      i += 1;
    } else if (c === ";" || c === "|" || c === "&") {
      endCommand();
      i += 1;
    } else {
      word = (word ?? "") + c;
      i += 1;
    }
  }
  endCommand();
  return { items, end: i };
}

// Words that can come before the real command without changing what it does.
const PREFIXES = new Set(["command", "exec", "env", "nohup", "time", "if", "elif", "while", "until", "then", "do", "else", "!", "{", "}"]);

/** One command's words: a risk, { cd } for a folder change, or null. */
function classifySegment(words, dir, pushed) {
  {
    while (words.length > 0 && (PREFIXES.has(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
      words.shift(); // also a leading VAR=value
    }
    if (words[0] === "sudo") {
      words.shift();
      while (words.length > 0 && words[0].startsWith("-")) {
        const option = words.shift();
        if (SUDO_VALUE_OPTIONS.has(option)) {
          words.shift();
        }
      }
    }
    while (words.length > 0 && (PREFIXES.has(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
      words.shift();
    }
    if (words[0] === "nice") {
      words.shift();
      if (words[0] === "-n") {
        words.splice(0, 2);
      } else if (/^-\d+$/.test(words[0] ?? "")) {
        words.shift();
      }
    }
    return classifyWords(words, dir, pushed);
  }
}

/** The same, for a command already split into words. */
function classifyWords(words, dir, pushed) {
  {
    const [first, ...args] = words;
    if (first === undefined) {
      return null;
    }
    const cmd = first.replace(/^\\/, ""); // \rm skips aliases; it's still rm
    if (cmd === "cd") {
      return { cd: args[0] === "-" ? "-" : joinDir(dir, args[0]) };
    }
    if (cmd === "pushd") {
      pushed.push(dir);
      return { cd: joinDir(dir, args[0]) };
    }
    if (cmd === "popd") {
      return { cd: pushed.length > 0 ? pushed.pop() : "-" };
    }
    if (cmd === "rm" || cmd.endsWith("/rm")) {
      const flags = args.filter((a) => a.startsWith("-"));
      const recursive = flags.some((f) => f === "--recursive" || (/^-[^-]/.test(f) && /[rR]/.test(f)));
      const force = flags.some((f) => f === "--force" || (/^-[^-]/.test(f) && f.includes("f")));
      if (recursive || force) {
        const targets = args.filter((a) => !a.startsWith("-") || a === "-");
        return { kind: "rm", label: `rm ${flags.join(" ")}`.trim(), targets, dir };
      }
    }
    if (cmd === "git") {
      // Git's own options come before the subcommand; -C moves where it runs.
      let gitDir = dir;
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) {
        if (args[i] === "-C" && i + 1 < args.length) {
          gitDir = joinDir(gitDir, args[i + 1]);
          i += 2;
        } else if (args[i] === "-c" && i + 1 < args.length) {
          i += 2;
        } else {
          i += 1;
        }
      }
      const sub = args[i];
      const rest = args.slice(i + 1);
      if (sub === "reset" && rest.includes("--hard")) {
        return { kind: "git-reset", label: "git reset --hard", args: rest, dir: gitDir };
      }
      if (sub === "clean") {
        return { kind: "git-clean", label: "git clean", args: rest, dir: gitDir };
      }
      if (sub === "push" && rest.some((a) => a === "--force" || a === "-f" || a.startsWith("--force-with-lease") || /^\+/.test(a))) {
        return { kind: "git-push-force", label: "git push --force", args: rest, dir: gitDir };
      }
      const stagedOnly = sub === "restore" && rest.includes("--staged") && !rest.includes("--worktree") && !rest.includes("-W");
      if ((sub === "checkout" || sub === "restore") && rest.includes(".") && !stagedOnly) {
        return { kind: "git-checkout", label: `git ${sub} -- .`, args: rest, dir: gitDir };
      }
    }
    if (READ_ONLY.has(cmd)) {
      return null;
    }
    // A word with a space in it was quoted text, such as a message or a title.
    const joined = words.filter((w) => !/\s/.test(w)).join(" ");
    if (/\balembic\s+upgrade\b/.test(joined)) {
      return { kind: "migrate", tool: "alembic", label: "alembic upgrade", dir };
    }
    if (/\bdb:migrate(?!:status\b)/.test(joined)) {
      return { kind: "migrate", tool: "rails", label: "db:migrate", dir };
    }
    if (/\bprisma\s+migrate\b/.test(joined)) {
      return { kind: "migrate", tool: "prisma", label: "prisma migrate", dir };
    }
    if (/\bmanage\.py\s+migrate\b/.test(joined)) {
      return { kind: "migrate", tool: "django", label: "manage.py migrate", dir };
    }
    if (args.includes("migrate")) {
      return { kind: "migrate", tool: "unknown", label: "migrate", dir };
    }
  }
  return null;
}

// Resolves a `cd` target to an absolute folder, or null if it doesn't exist.
// The target is passed as an argument, never as source. In Git Bash, `pwd -W`
// gives C:/dir, which other programs can use; /c/dir only works inside it.
const CD_SCRIPT = `unset CDPATH; d="$1"; case "$d" in "~") d="$HOME";; "~/"*) d="$HOME/\${d#\\~/}";; esac
cd -- "$d" 2>/dev/null || exit 1
case "$OSTYPE" in msys*|cygwin*) pwd -W;; *) pwd -P;; esac`;

// A variable, a command substitution, an extended glob such as !(keep), or braces
// such as {a,b}: words only the shell can expand.
const UNEXPANDED = /[$`]|[?*+@!]\(|\{[^{}]*(?:,|\.\.)[^{}]*\}/;

async function resolveDir($, sessionCwd, risk) {
  if (risk.dir === "-" || UNEXPANDED.test(risk.dir)) {
    return null; // `cd -` and `cd "$dir"` depend on the shell's state
  }
  const init = { cwd: sessionCwd, timeoutMs: 15000 };
  const run = risk.shell === "powershell"
    ? await runPowerShell($, PS_RESOLVE, risk.dir, init)
    : await runBash($, CD_SCRIPT, [risk.dir], init);
  const out = run.stdout.trim();
  return run.exitCode === 0 && out !== "" ? out : null;
}

// ---- Measuring the blast radius -------------------------------------------

/** The words of a risk whose value isn't known, so measuring them would mislead. */
function unknownWords(risk) {
  return risk.unknown ?? (risk.targets ?? risk.args ?? []).filter((a) => UNEXPANDED.test(a));
}

/** { summary, lines, note } for the pane. Never throws: a failed read is said, not hidden. */
async function measure($, risk, cwd) {
  try {
    if (risk.kind === "unread") {
      return { summary: `${risk.label} (could not read it)`, lines: [], note: `It names a command that can delete or discard work, but it could not be parsed: ${risk.why}` };
    }
    const unknown = unknownWords(risk);
    if (unknown.length > 0 && risk.kind !== "migrate") {
      return { summary: `${risk.label} (can't determine what it would change)`, lines: [], note: `Only the shell knows the value of: ${unknown.join(" ")}` };
    }
    if (risk.kind === "remove-item") {
      return await measureRemoveItem($, risk, cwd);
    }
    if (risk.kind === "rm") {
      return await measureRm($, risk, cwd);
    }
    if (risk.kind === "migrate") {
      return await measureMigrations($, risk, cwd);
    }
    return await measureGit($, risk, cwd);
  } catch (error) {
    return { summary: `${risk.label} (could not measure it)`, lines: [], note: `Could not measure: ${errorText(error)}` };
  }
}

// The paths are passed to bash as arguments, never as source, so nothing in
// them runs. compgen -G expands a glob without command substitution. In Git
// Bash, /usr/bin goes first, so `find` isn't the Windows program of that name.
const RM_SCRIPT = `
case "$OSTYPE" in msys*|cygwin*) PATH="/usr/bin:$PATH";; esac
shopt -s nullglob dotglob
paths=()
for p in "$@"; do
  case "$p" in "~"|"~/"*) p="$HOME\${p#\\~}";; esac
  if [[ "$p" == *[*?[]* ]]; then
    while IFS= read -r m; do paths+=("$m"); done < <(compgen -G "$p")
  elif [[ -e "$p" || -L "$p" ]]; then
    paths+=("$p")
  fi
done
if (( \${#paths[@]} == 0 )); then echo "0 0 0"; exit 0; fi
# A relative path gets ./ in front, so find never reads a name like -delete as an action.
for i in "\${!paths[@]}"; do case "\${paths[$i]}" in /*|[A-Za-z]:[\\\\/]*) ;; *) paths[$i]="./\${paths[$i]}";; esac; done
files=$(find "\${paths[@]}" \\( -type f -o -type l \\) 2>/dev/null | wc -l | tr -d ' ')
kb=$(du -skc "\${paths[@]}" 2>/dev/null | tail -n1 | cut -f1)
echo "$files $(( \${kb:-0} * 1024 )) \${#paths[@]}"
find "\${paths[@]}" \\( -type f -o -type l \\) 2>/dev/null | head -n ${LIST_MAX}
`;

async function measureRm($, risk, cwd) {
  if (risk.targets.length === 0) {
    return { summary: "rm with no paths", lines: [], note: "No paths to expand." };
  }
  const run = await runBash($, RM_SCRIPT, risk.targets, { cwd, timeoutMs: 15000 });
  if (run.exitCode !== 0) {
    throw new Error(run.stderr.trim() || `bash exited with ${run.exitCode}`);
  }
  const [head, ...rest] = run.stdout.split("\n").filter((l) => l !== "");
  const [files, bytes, found] = (head ?? "0 0 0").split(" ").map(Number);
  if (!found) {
    return { summary: `delete nothing: no file matches ${risk.targets.join(" ")}`, lines: [], note: "The paths don't exist, so rm has nothing to remove." };
  }
  if (!files) {
    return { summary: `delete ${found} ${found === 1 ? "path" : "paths"} with no files in ${found === 1 ? "it" : "them"}`, lines: [], note: `Paths: ${risk.targets.join(" ")}` };
  }
  return {
    summary: `delete ${files} ${files === 1 ? "file" : "files"} (about ${size(bytes)})`,
    lines: rest.map((l) => l.replace(/^\.\//, "")),
    more: Math.max(0, files - rest.length),
    note: `Paths: ${risk.targets.join(" ")}`,
  };
}

async function measureGit($, risk, cwd) {
  if (risk.kind === "git-push-force") {
    return await measurePush($, risk, cwd);
  }
  if (risk.kind === "git-clean") {
    const flags = [];
    const paths = [];
    for (let i = 0; i < risk.args.length; i += 1) {
      const a = risk.args[i];
      if (a === "--") {
        paths.push(...risk.args.slice(i + 1));
        break;
      }
      if (a === "-e" || a === "--exclude") {
        flags.push(a, risk.args[i + 1] ?? "");
        i += 1;
      } else if (a.startsWith("--exclude=") || /^-e./.test(a)) {
        flags.push(a);
      } else if (/^-[a-zA-Z]+$/.test(a)) {
        const kept = a.replace(/[finq]/g, ""); // -n is added below; -f, -i and -q would change the dry run
        if (kept !== "-") {
          flags.push(kept);
        }
      } else if (!a.startsWith("-")) {
        paths.push(a);
      }
    }
    const run = await $.process.run(["git", "clean", "-n", ...flags, "--", ...paths], { cwd, timeoutMs: 15000 });
    if (run.exitCode !== 0) {
      return { summary: "git clean (could not dry-run it)", lines: [], note: run.stderr.trim().slice(0, 200) };
    }
    const gone = run.stdout.split("\n").filter((l) => l.startsWith("Would remove ")).map((l) => l.slice(13));
    return {
      summary: gone.length === 0 ? "remove nothing: no untracked files match" : `remove ${gone.length} untracked ${gone.length === 1 ? "path" : "paths"}`,
      lines: gone.slice(0, LIST_MAX),
      more: Math.max(0, gone.length - LIST_MAX),
      note: "From git clean -n. Untracked files are not in git, so they can't be recovered.",
    };
  }
  const status = await $.process.run(["git", "status", "--porcelain"], { cwd, timeoutMs: 15000 });
  if (status.exitCode !== 0) {
    return { summary: `${risk.label} (not a git repo here?)`, lines: [], note: status.stderr.trim().slice(0, 200) };
  }
  const rows = status.stdout.split("\n").filter((l) => l.length > 3 && !l.startsWith("??"));
  // reset --hard drops staged and unstaged changes; checkout -- . drops unstaged ones.
  const lost = risk.kind === "git-reset" ? rows : rows.filter((l) => l[1] !== " ");
  const stat = await $.process.run(["git", "diff", "--shortstat", risk.kind === "git-reset" ? "HEAD" : "--"], { cwd, timeoutMs: 15000 });
  return {
    summary: lost.length === 0 ? "discard nothing: no uncommitted changes" : `discard uncommitted changes in ${lost.length} ${lost.length === 1 ? "file" : "files"}`,
    lines: lost.slice(0, LIST_MAX).map((l) => `${l.slice(0, 2)} ${l.slice(3)}`),
    more: Math.max(0, lost.length - LIST_MAX),
    note: stat.stdout.trim() !== "" ? `${stat.stdout.trim()}. Uncommitted changes can't be recovered.` : "From git status --porcelain.",
  };
}

// `git push` options whose value is the next word.
const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]);

// `git push` options that change which refs are pushed, or delete some.
const PUSH_WIDE = /^(?:--all|--branches|--mirror|--prune|--delete|-[a-zA-Z]*d[a-zA-Z]*)$/;

/**
 * What a force push would drop. It never reports "drops no commits" unless every
 * ref in the command was measured: a refspec is untrusted text, so it is resolved
 * to a commit hash before it goes near `git log`.
 */
export async function measurePush($, risk, cwd) {
  const git = (...args) => $.process.run(["git", ...args], { cwd, timeoutMs: 15000 });
  const positional = [];
  const wide = [];
  let options = true;
  for (let i = 0; i < risk.args.length; i += 1) {
    const arg = risk.args[i];
    if (options && arg === "--") {
      options = false;
    } else if (options && PUSH_VALUE_OPTIONS.has(arg)) {
      i += 1;
    } else if (options && arg.startsWith("-")) {
      if (PUSH_WIDE.test(arg)) wide.push(arg);
    } else {
      positional.push(arg);
    }
  }
  const remote = positional[0] ?? "origin";
  if (wide.length > 0) {
    return { summary: `force-push to ${remote} with ${wide.join(" ")}`, lines: [], note: `With ${wide.join(" ")}, the push can change or delete several branches. I can't tell which commits it would drop.` };
  }

  const specs = positional.length > 1 ? positional.slice(1) : [""];
  const refs = [];
  const lines = [];
  const unknown = [];
  for (const spec of specs) {
    const { ref, dropped, problem } = await measureRefspec(git, remote, spec);
    refs.push(ref);
    if (problem) {
      unknown.push(problem);
    } else {
      lines.push(...dropped.map((l) => (specs.length > 1 ? `${ref}: ${l}` : l)));
    }
  }
  const target = refs.join(", ");
  const count = `${lines.length} ${lines.length === 1 ? "commit" : "commits"}`;
  let summary = `force-push to ${target}`;
  if (lines.length > 0) {
    summary += `: drops ${unknown.length > 0 ? "at least " : ""}${count}`;
  } else if (unknown.length === 0) {
    summary += ": drops no commits";
  }
  return {
    summary,
    lines: lines.slice(0, LIST_MAX),
    more: Math.max(0, lines.length - LIST_MAX),
    note: unknown.length > 0 ? unknown.join(" ") : `Commits on ${target} that the pushed ${specs.length > 1 ? "refs don't" : "ref doesn't"} have, as of the last fetch.`,
  };
}

/** One refspec's target, with the commits it drops or the reason they can't be listed. */
async function measureRefspec(git, remote, text) {
  // A refspec is src:dst. With no colon, the local branch of the same name is pushed.
  const spec = text.replace(/^\+/, "");
  const colon = spec.indexOf(":");
  let source = colon < 0 ? spec : spec.slice(0, colon);
  let branch = (colon < 0 ? spec : spec.slice(colon + 1)).replace(/^refs\/heads\//, "");
  if (colon >= 0 && branch === "") {
    return { ref: `${remote} (${text})`, problem: `I can't tell which branches ${text} pushes.` };
  }
  if (colon === 0) {
    return { ref: `${remote}/${branch}`, problem: `This deletes ${branch} on ${remote}.` };
  }
  if (branch === "" || branch === "HEAD") {
    // `git push origin HEAD` pushes the current branch to its namesake.
    branch = (await git("rev-parse", "--abbrev-ref", "HEAD")).stdout.trim();
    source = source || "HEAD";
  }
  const ref = `${remote}/${branch}`;
  const known = await resolveCommit(git, `refs/remotes/${ref}`);
  if (known === null) {
    return { ref, problem: `No local copy of ${ref}, so I can't tell which commits the push would drop. Run git fetch first.` };
  }
  const pushed = await resolveCommit(git, source);
  if (pushed === null) {
    return { ref, problem: `I couldn't find ${source}, so I can't tell which commits the push to ${ref} would drop.` };
  }
  const log = await git("log", "--oneline", "--no-decorate", `${pushed}..${known}`);
  if (log.exitCode !== 0) {
    return { ref, problem: `git log failed, so I can't tell which commits the push to ${ref} would drop.` };
  }
  return { ref, dropped: log.stdout.split("\n").filter((l) => l !== "") };
}

/** The commit hash a name stands for, or null. A name can't be read as an option. */
async function resolveCommit(git, name) {
  if (name === "" || name.startsWith("-")) {
    return null;
  }
  const run = await git("rev-parse", "--verify", "--quiet", `${name}^{commit}`);
  const hash = run.stdout.trim();
  return run.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(hash) ? hash : null;
}

const MIGRATION_LISTERS = {
  django: { argv: ["python3", "manage.py", "showmigrations", "--plan"], pending: (l) => l.startsWith("[ ]"), strip: (l) => l.slice(4) },
  alembic: { argv: ["alembic", "history", "-r", "current:head"], pending: (l) => l.includes("->"), strip: (l) => l },
  rails: { argv: ["bin/rails", "db:migrate:status"], pending: (l) => /^\s*down\b/.test(l), strip: (l) => l.trim() },
  prisma: { argv: ["npx", "--no-install", "prisma", "migrate", "status"], pending: (l) => /^\s{2}\S/.test(l), strip: (l) => l.trim() },
};

async function measureMigrations($, risk, cwd) {
  const lister = MIGRATION_LISTERS[risk.tool];
  if (lister === undefined) {
    return { summary: "run migrations", lines: [], note: "I can't list the pending migrations for this tool, so the list is not shown." };
  }
  let run;
  try {
    run = await $.process.run(lister.argv, { cwd, timeoutMs: 20000 });
  } catch (error) {
    run = { exitCode: -1, stdout: "", stderr: String(error?.message ?? error) };
  }
  if (run.exitCode !== 0) {
    return { summary: `run ${risk.label}`, lines: [], note: `Couldn't list pending migrations (${lister.argv.join(" ")} failed).` };
  }
  const pending = run.stdout.split("\n").filter(lister.pending).map(lister.strip);
  return {
    summary: pending.length === 0 ? `run ${risk.label}: nothing pending` : `apply ${pending.length} pending ${pending.length === 1 ? "migration" : "migrations"}`,
    lines: pending.slice(0, LIST_MAX),
    more: Math.max(0, pending.length - LIST_MAX),
    note: `From ${lister.argv.join(" ")}.`,
  };
}

function size(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${bytes || 0} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = -1;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

// ---- PowerShell -----------------------------------------------------------

// Only a command that names one of these is parsed, since starting PowerShell takes a moment.
const PS_CANDIDATE = /\b(?:remove-item|ri|rm|rmdir|rd|del|erase)\b|\bgit\b[\s\S]*\b(?:reset|clean|push|checkout|restore)\b|migrate|\balembic\b/i;
const PS_REMOVE = new Set(["remove-item", "ri", "rm", "rmdir", "rd", "del", "erase"]);
const PS_CD = new Set(["set-location", "cd", "chdir", "sl"]);
const PS_REMOVE_PARAMETERS = ["path", "literalpath", "filter", "include", "exclude", "recurse", "force", "credential", "whatif", "confirm", "stream", "verbose", "debug"];
const PS_SWITCHES = new Set(["recurse", "force", "whatif", "confirm", "verbose", "debug"]);

// The launcher is one line with no double quotes, because `pwsh` can be an alias
// that Claude Code starts through cmd.exe. The script and its input arrive on
// stdin, and the input is only ever data.
const PS_LAUNCH = "$m = ConvertFrom-Json ([Console]::In.ReadToEnd()); Invoke-Command -ScriptBlock ([scriptblock]::Create($m.script)) -ArgumentList $m.text";
const PS_HEAD = `param($text)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
`;

// Lists the commands in a script with PowerShell's own parser. Nothing in it runs.
// A word is { t: text, k: is its value known, p: parameter name, v: does it carry :value }.
const PS_PARSE = `${PS_HEAD}
$tokens = $null; $problems = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$problems)
function Get-BlastWord($node) {
  if ($node -is [System.Management.Automation.Language.CommandParameterAst]) {
    @{ t = $node.Extent.Text; k = $true; p = $node.ParameterName; v = ($null -ne $node.Argument) }
    if ($null -ne $node.Argument) { Get-BlastWord $node.Argument }
  } elseif ($node -is [System.Management.Automation.Language.ArrayLiteralAst]) {
    foreach ($element in $node.Elements) { Get-BlastWord $element }
  } elseif ($node -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
    @{ t = $node.Value; k = $true }
  } elseif ($node -is [System.Management.Automation.Language.ConstantExpressionAst]) {
    @{ t = $node.Extent.Text; k = $true }
  } else {
    @{ t = $node.Extent.Text; k = $false }
  }
}
$found = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true) | ForEach-Object {
  $words = @(foreach ($element in $_.CommandElements) { Get-BlastWord $element })
  $piped = ($_.Parent -is [System.Management.Automation.Language.PipelineAst]) -and ($_.Parent.PipelineElements[0] -ne $_)
  @{ words = $words; piped = $piped }
})
ConvertTo-Json -InputObject @{ commands = $found; broken = ($problems.Count -gt 0) } -Depth 6 -Compress
`;

const PS_RESOLVE = `${PS_HEAD}
Set-Location -Path $text
$here = Get-Location
if ($here.Provider.Name -ne 'FileSystem') { exit 1 }
$here.ProviderPath
`;

const PS_MEASURE = `${PS_HEAD}
$ask = $text | ConvertFrom-Json
$items = @(foreach ($p in $ask.paths) {
  if ($ask.literal) { Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
  else { Get-Item -Path $p -Force -ErrorAction SilentlyContinue }
})
$separator = [System.IO.Path]::DirectorySeparatorChar
$base = (Get-Location).ProviderPath.TrimEnd($separator) + $separator
$files = 0; $bytes = [long]0; $other = 0; $lines = New-Object System.Collections.ArrayList
foreach ($item in $items) {
  if ($item -isnot [System.IO.FileSystemInfo]) {
    $other++
    if ($lines.Count -lt $ask.max) { [void]$lines.Add([string]$item) }
    continue
  }
  # Removing a link removes the link, not what it points to.
  if ($item.PSIsContainer -and -not $item.LinkType) {
    $inside = @(Get-ChildItem -LiteralPath $item.FullName -Recurse -Force -ErrorAction SilentlyContinue | Where-Object { -not $_.PSIsContainer -or $_.LinkType })
  } else { $inside = @($item) }
  foreach ($file in $inside) {
    $files++
    if (-not $file.PSIsContainer) { $bytes += $file.Length }
    if ($lines.Count -lt $ask.max) {
      $name = $file.FullName
      if ($name.StartsWith($base)) { $name = $name.Substring($base.Length) }
      [void]$lines.Add($name)
    }
  }
}
ConvertTo-Json -InputObject @{ found = $items.Count; files = $files; bytes = $bytes; other = $other; lines = @($lines) } -Compress
`;

/** Runs one of the scripts above in PowerShell 7, or in Windows PowerShell without it. */
async function runPowerShell($, script, text, init) {
  // \u escapes keep this ASCII, so the console's code page can't change it.
  const stdin = JSON.stringify({ script, text }).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  let failure;
  for (const exe of ["pwsh", "powershell.exe"]) {
    try {
      return await $.process.run([exe, "-NoProfile", "-NonInteractive", "-Command", PS_LAUNCH], { ...init, stdin });
    } catch (error) {
      failure = error;
      if (!/ENOENT|failed to start/i.test(errorText(error))) {
        break; // it did start, so a second try would only repeat a timeout
      }
    }
  }
  throw failure;
}

/** The first risky command in a PowerShell script, or null. */
async function classifyPowerShell($, script) {
  if (!PS_CANDIDATE.test(script)) {
    return null;
  }
  let parsed;
  try {
    const run = await runPowerShell($, PS_PARSE, script, { timeoutMs: 15000 });
    if (run.exitCode !== 0) {
      throw new Error(run.stderr.trim() || `PowerShell exited with ${run.exitCode}`);
    }
    parsed = JSON.parse(run.stdout);
  } catch (error) {
    return { kind: "unread", label: "PowerShell command", why: errorText(error), dir: null };
  }
  const { windows } = await findTools($);
  let dir = null;
  const pushed = [];
  for (const { words, piped } of parsed.commands) {
    const [first, ...args] = words;
    if (first === undefined || !first.k) {
      continue;
    }
    const name = first.t.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
    const target = args.find((w) => w.p === undefined)?.t;
    if (PS_CD.has(name)) {
      dir = target === "-" ? "-" : joinDir(dir, target);
    } else if (name === "push-location" || name === "pushd") {
      pushed.push(dir);
      dir = target === undefined ? dir : joinDir(dir, target);
    } else if (name === "pop-location" || name === "popd") {
      dir = pushed.length > 0 ? pushed.pop() : "-";
    } else if (PS_REMOVE.has(name) && (windows || (name !== "rm" && name !== "rmdir"))) {
      // Outside Windows, rm and rmdir are the system's programs, not aliases.
      const risk = classifyRemoveItem(first.t, args, piped, dir);
      if (risk !== null) {
        return risk;
      }
    } else {
      const risk = classifyWords([name, ...args.map((w) => w.t)], dir, []);
      if (risk !== null && risk.cd === undefined) {
        return { ...risk, unknown: args.filter((w) => !w.k).map((w) => w.t), shell: "powershell" };
      }
    }
  }
  // Windows PowerShell can't read newer syntax such as &&, so what follows it may be missed.
  return parsed.broken ? { kind: "unread", label: "PowerShell command", why: "PowerShell reported a syntax error", dir: null } : null;
}

/** Remove-Item or an alias of it: a risk with -Recurse or -Force, else null. */
function classifyRemoveItem(name, args, piped, dir) {
  const given = new Set();
  const targets = [];
  const unknown = [];
  for (let i = 0; i < args.length; i += 1) {
    let parameter = "path";
    if (args[i].p !== undefined) {
      const typed = args[i].p.toLowerCase();
      // PowerShell takes any prefix that names one parameter: -r, -rec, -fo.
      parameter = PS_REMOVE_PARAMETERS.find((p) => p.startsWith(typed)) ?? typed;
      if (PS_SWITCHES.has(parameter)) {
        if (args[i].v) {
          i += 1; // -Recurse:$false
          if (/^\$false$/i.test(args[i].t)) {
            continue;
          }
        }
        given.add(parameter);
        continue;
      }
      given.add(parameter);
      i += 1; // any other parameter takes a value
      if (i >= args.length) {
        break;
      }
    }
    if (parameter === "path" || parameter === "literalpath") {
      // A list after -Path arrives as further words, which land here as well.
      (args[i].k ? targets : unknown).push(args[i].t);
    }
  }
  if ((!given.has("recurse") && !given.has("force")) || given.has("whatif")) {
    return null;
  }
  if (piped && targets.length === 0 && unknown.length === 0) {
    unknown.push("the items piped to it");
  }
  const flags = [given.has("recurse") && "-Recurse", given.has("force") && "-Force"].filter(Boolean);
  return {
    kind: "remove-item",
    label: [name, ...flags].join(" "),
    targets,
    unknown,
    literal: given.has("literalpath"),
    filtered: given.has("filter") || given.has("include") || given.has("exclude"),
    dir,
    shell: "powershell",
  };
}

async function measureRemoveItem($, risk, cwd) {
  if (risk.targets.length === 0) {
    return { summary: `${risk.label} with no paths`, lines: [], note: "No paths to expand." };
  }
  const ask = JSON.stringify({ paths: risk.targets, literal: risk.literal, max: LIST_MAX });
  const run = await runPowerShell($, PS_MEASURE, ask, { cwd, timeoutMs: 30000 });
  if (run.exitCode !== 0) {
    throw new Error(run.stderr.trim() || `PowerShell exited with ${run.exitCode}`);
  }
  const { found, files, bytes, other, lines } = JSON.parse(run.stdout);
  const paths = `Paths: ${risk.targets.join(" ")}`;
  if (found === 0) {
    return { summary: `delete nothing: no item matches ${risk.targets.join(" ")}`, lines: [], note: "The paths don't exist, so there is nothing to remove." };
  }
  if (other > 0) {
    return { summary: `delete ${other} ${other === 1 ? "item" : "items"} outside the file system`, lines, note: `${paths}. Anything below them goes too.` };
  }
  if (files === 0) {
    return { summary: `delete ${found} ${found === 1 ? "path" : "paths"} with no files in ${found === 1 ? "it" : "them"}`, lines: [], note: paths };
  }
  return {
    summary: `delete ${files} ${files === 1 ? "file" : "files"} (about ${size(bytes)})`,
    lines,
    more: Math.max(0, files - lines.length),
    note: risk.filtered ? `${paths}. The command also filters them, so it may delete fewer.` : paths,
  };
}

// ---- Drawing --------------------------------------------------------------

function paneRows(report) {
  return Math.min(24, 9 + report.lines.length + (report.more ? 1 : 0));
}

function draw(t, state) {
  const { Box, Text, Button } = t;
  const { report } = state;
  const list = report.lines.map((line, i) => Text({ key: `l${i}`, children: `  ${line}`, wrap: "truncate-end" }));
  if (report.more) {
    list.push(Text({ key: "more", dimColor: true, children: `  + ${report.more} more` }));
  }
  // The buttons answer the call this pane was drawn for, never whichever one is held now.
  const decide = (choice) => () => {
    if (state.decision === null) {
      state.decision = choice;
    }
  };
  return Box({
    flexDirection: "column",
    borderStyle: "round",
    borderColor: "yellow",
    paddingX: 1,
    children: [
      Text({ key: "title", bold: true, color: "yellow", children: `⚠ Blast Radius · ${state.risk.label}` }),
      Text({ key: "cmd", children: [Text({ dimColor: true, children: "Command  " }), Text({ bold: true, children: state.command })], wrap: "truncate-end" }),
      Text({ key: "sum", children: [Text({ dimColor: true, children: "Would    " }), Text({ color: "red", bold: true, children: report.summary })] }),
      Box({ key: "list", flexDirection: "column", marginTop: 1, children: list }),
      report.note ? Text({ key: "note", dimColor: true, italic: true, children: report.note, wrap: "wrap" }) : null,
      Box({
        key: "buttons",
        marginTop: 1,
        gap: 2,
        children: [
          Button({ key: "proceed", label: "Proceed", hotkey: "1", plain: true, onPress: decide("proceed") }),
          Button({ key: "cancel", label: "Cancel", hotkey: "2", plain: true, autoFocus: true, onPress: decide("cancel") }),
          Text({ key: "hint", dimColor: true, children: "Claude is waiting on your answer" }),
        ],
      }),
    ],
  });
}
