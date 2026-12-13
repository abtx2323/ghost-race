// Starting agent CLIs on Windows without letting the task text reach cmd.exe
// as syntax.
//
// npm installs CLIs such as `claude` and `codex` on Windows as .cmd batch
// files, and Node can only start those through cmd.exe. cmd.exe does not treat
// a backslash as an escape, so wrapping an argument in quotes and writing \"
// for inner quotes is not enough: the task  fix it" & calc & "  leaves
// `& calc &` outside the quotes and cmd.exe runs it. %VAR% is expanded even
// inside quotes. Running through cmd.exe also searches the current folder
// before PATH, and the current folder is the repository under test, so a
// claude.cmd committed to that repository would run instead of the real CLI.
//
// What this does instead (the same scheme as the cross-spawn package):
//   1. Find the CLI on PATH ourselves, skipping relative PATH entries, so the
//      current folder is never searched.
//   2. A real .exe or .com is started directly, with no shell. Node quotes the
//      arguments for it.
//   3. A .cmd or .bat file is started as  cmd.exe /d /s /c "..."  with each
//      argument quoted for the C runtime and every cmd.exe metacharacter
//      escaped with ^. A batch file parses its arguments a second time when it
//      expands %*, so the escaping is applied twice.

import fs from 'node:fs';
import path from 'node:path';

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

// Full path of `bin` on PATH, trying each PATHEXT extension, or null.
export function findOnPath(bin, env = process.env) {
  const exts = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  for (const entry of String(env.PATH || '').split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    // An empty or relative entry such as "." would resolve against the current folder.
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const file = path.join(dir, bin + ext);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch (e) {
        /* not here */
      }
    }
  }
  return null;
}

// One argument, quoted for the Microsoft C runtime (how node.exe and most
// CLIs split their command line) and then escaped for cmd.exe. `batch` adds the
// second layer of escaping that a .cmd or .bat file needs.
export function quoteForCmd(arg, batch = false) {
  let s = String(arg).replace(/[\r\n]+/g, ' '); // a line break would end the cmd.exe command
  s = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  s = `"${s}"`.replace(CMD_META, '^$1');
  return batch ? s.replace(CMD_META, '^$1') : s;
}

// How to start `bin` with `args` on Windows: { file, args, options } to pass to
// child_process.spawn, or null when `bin` isn't on PATH.
export function windowsCommand(bin, args, env = process.env) {
  const file = findOnPath(bin, env);
  if (!file) return null;
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args: [...args], options: {} };
  const line = [file.replace(CMD_META, '^$1'), ...args.map((a) => quoteForCmd(a, true))].join(' ');
  return { file: cmdExe(env), args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
}

// How to open `target` (a file) with its default app on Windows, as
// { file, args, options } for child_process.spawn. cmd.exe's `start` does the
// opening; the target is escaped like any other argument, so a folder name with
// & or %VAR% in it stays text instead of becoming cmd.exe syntax. The empty ""
// is start's window title, without which a quoted target would be taken as the
// title instead.
export function windowsOpenCommand(target, env = process.env) {
  const line = `start "" ${quoteForCmd(target)}`;
  return { file: cmdExe(env), args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
}

// cmd.exe by full path, never by bare name, which would also find a cmd.exe in
// the current folder.
function cmdExe(env) {
  return env.ComSpec || env.COMSPEC || path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
}
