// Windows launch of agent CLIs (bin/win-spawn.mjs). These run on every platform:
// cmd.exe and the C runtime's argument splitting are simulated below.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const load = () => import('../bin/win-spawn.mjs');

// ---------------------------------------------------- cmd.exe simulation --

// Phase 1: %VAR% expansion. Defined names are replaced (case-insensitively);
// undefined ones are left as typed. After an undefined name, scanning resumes at
// its closing %, which expands at least as eagerly as cmd.exe does.
function expandPercent(s, env) {
  const vars = new Map(Object.entries(env).map(([k, v]) => [k.toUpperCase(), v]));
  let out = '';
  let i = 0;
  while (i < s.length) {
    const end = s[i] === '%' ? s.indexOf('%', i + 1) : -1;
    if (end > i + 1 && vars.has(s.slice(i + 1, end).toUpperCase())) {
      out += vars.get(s.slice(i + 1, end).toUpperCase());
      i = end + 1;
    } else if (end > i + 1) {
      out += s.slice(i, end);
      i = end;
    } else {
      out += s[i++];
    }
  }
  return out;
}

// Phase 2: quotes and carets. Outside quotes ^ makes the next character
// literal (an escaped " does not start a quote). Returns the processed text,
// any command operators cmd.exe would act on, and the first token (the program).
function parseCmd(s) {
  let text = '';
  let quoted = false;
  let program = null;
  const operators = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') quoted = false;
      text += c;
    } else if (c === '^') {
      if (++i < s.length) text += s[i];
    } else if (c === '"') {
      quoted = true;
      text += c;
    } else {
      if ('&|<>'.includes(c)) operators.push(c);
      if (c === ' ' && program === null) {
        program = text;
        text = '';
        continue;
      }
      text += c;
    }
  }
  if (program === null) [program, text] = [text, ''];
  return { program, rest: text, operators };
}

// How the Microsoft C runtime (node.exe, most CLIs) splits a command line.
function splitArgs(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (i >= s.length) break;
    let cur = '';
    let quoted = false;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === '\\') {
        let n = 0;
        while (s[i] === '\\') n++, i++;
        if (s[i] === '"') {
          cur += '\\'.repeat(n >> 1);
          if (n % 2) cur += '"';
          else quoted = !quoted;
        } else {
          cur += '\\'.repeat(n);
          i--;
        }
      } else if (c === '"') {
        if (quoted && s[i + 1] === '"') cur += '"', i++;
        else quoted = !quoted;
      } else if (!quoted && (c === ' ' || c === '\t')) {
        break;
      } else {
        cur += c;
      }
    }
    out.push(cur);
  }
  return out;
}

const ENV = { USERPROFILE: 'C:\\Users\\victim', PATH: 'C:\\bin', calc: 'EXPANDED' };

// cmd.exe /d /s /c "<line>" starting an npm .cmd shim, which runs
//   "node.exe" "cli.js" %*
// so the arguments are expanded and parsed by cmd.exe a second time.
function runThroughShim(cmdArgs) {
  assert.deepEqual(cmdArgs.slice(0, 3), ['/d', '/s', '/c']);
  const line = cmdArgs[3];
  assert.ok(line.startsWith('"') && line.endsWith('"'));
  const outer = parseCmd(expandPercent(line.slice(1, -1), ENV)); // /s strips the outer quotes
  const inner = parseCmd('node.exe ' + expandPercent(outer.rest, {}) /* %* is not re-expanded */);
  return { program: outer.program, argv: splitArgs(inner.rest), operators: [...outer.operators, ...inner.operators] };
}

const NASTY = [
  'fix it" & calc & "',
  'a & b | c > d < e && f || g',
  'use %USERPROFILE% and %PATH% and %calc%',
  'trailing backslash \\',
  'escaped \\" quote and \\\\" two backslashes',
  '!x! ^caret^ (parens) `tick` ;semi, *star? [brackets]',
  'say "hi" to "everyone"',
  '',
  'two\r\nlines\nhere',
];

// ------------------------------------------------------------------ tests --

test('the old quoting let task text run commands through cmd.exe', () => {
  const old = (a) => '"' + String(a).replace(/"/g, '\\"') + '"';
  const { operators } = parseCmd(['claude', old('-p'), old('fix it" & calc & "')].join(' '));
  assert.ok(operators.includes('&'), 'simulator should catch the original bug');
});

test('task text reaches the agent intact through a .cmd shim, with no cmd.exe syntax', async () => {
  const { windowsCommand } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr-win-'));
  fs.writeFileSync(path.join(dir, 'claude.cmd'), '@echo off\r\n');
  for (const task of NASTY) {
    const args = ['-p', task, '--output-format', 'stream-json'];
    const w = windowsCommand('claude', args, { PATH: dir, PATHEXT: '.exe;.cmd', ComSpec: 'C:\\Windows\\System32\\cmd.exe' });
    assert.equal(w.file, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(w.options.windowsVerbatimArguments, true);
    const run = runThroughShim(w.args);
    assert.deepEqual(run.operators, [], `operators leaked for ${JSON.stringify(task)}`);
    assert.equal(run.program, path.join(dir, 'claude.cmd'));
    assert.deepEqual(run.argv, ['-p', task.replace(/[\r\n]+/g, ' '), '--output-format', 'stream-json']);
  }
});

test('a shim path with spaces and & is escaped too', async () => {
  const { windowsCommand } = await load();
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gr-win-')), 'Tom & Jerry tools');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'codex.bat'), '');
  const w = windowsCommand('codex', ['exec', 'go'], { PATH: dir, PATHEXT: '.bat' });
  const run = runThroughShim(w.args);
  assert.deepEqual(run.operators, []);
  assert.equal(run.program, path.join(dir, 'codex.bat'));
  assert.deepEqual(run.argv, ['exec', 'go']);
});

test('a real .exe is started directly, with no shell', async () => {
  const { windowsCommand } = await load();
  const exeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr-win-'));
  const cmdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr-win-'));
  fs.writeFileSync(path.join(exeDir, 'claude.exe'), '');
  fs.writeFileSync(path.join(cmdDir, 'claude.cmd'), '');
  const args = ['-p', 'fix it" & calc & "'];
  const w = windowsCommand('claude', args, { PATH: [exeDir, cmdDir].join(path.delimiter), PATHEXT: '.exe;.cmd' });
  assert.equal(w.file, path.join(exeDir, 'claude.exe'));
  assert.deepEqual(w.args, args);
  assert.deepEqual(w.options, {});
});

test('the current folder and other relative PATH entries are never searched', async () => {
  const { findOnPath, windowsCommand } = await load();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gr-win-'));
  fs.writeFileSync(path.join(repo, 'claude.cmd'), '@echo pwned\r\n');
  const rel = path.relative(process.cwd(), repo);
  const env = { PATH: ['', '.', rel].join(path.delimiter), PATHEXT: '.cmd' };
  assert.equal(findOnPath('claude', env), null);
  assert.equal(windowsCommand('claude', ['-p', 'x'], env), null);
});

test('quoted PATH entries are found', async () => {
  const { findOnPath } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gr-win-'));
  fs.writeFileSync(path.join(dir, 'codex.cmd'), '');
  assert.equal(findOnPath('codex', { PATH: `"${dir}"`, PATHEXT: '.cmd' }), path.join(dir, 'codex.cmd'));
});

// ------------------------------------------------- opening the race page --

// cmd.exe /d /s /c "start "" <target>": start takes its window title and target
// from what's left after cmd.exe's own parsing.
function runStart(cmdArgs) {
  assert.deepEqual(cmdArgs.slice(0, 3), ['/d', '/s', '/c']);
  const line = cmdArgs[3];
  assert.ok(line.startsWith('"') && line.endsWith('"'));
  const outer = parseCmd(expandPercent(line.slice(1, -1), ENV)); // /s strips the outer quotes
  return { program: outer.program, argv: splitArgs(outer.rest), operators: outer.operators };
}

// The race page sits in a folder named after the repository being raced, under
// the user's temp folder, so both names end up in the path.
const PAGES = [
  'C:\\Users\\me\\AppData\\Local\\Temp\\ghost-race\\R&D-20261213-093000\\race.html',
  'C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\ghost-race\\x & calc & y-20261213-093000\\race.html',
  'C:\\Users\\Tom&Jerry\\AppData\\Local\\Temp\\ghost-race\\app-20261213-093000\\race.html',
  'C:\\Temp\\ghost-race\\%USERPROFILE% %calc%-20261213-093000\\race.html',
  'C:\\Temp\\ghost-race\\a^b (c) !d! e;f,g=h`i-20261213-093000\\race.html',
];

test('the old open command let a folder name run commands through cmd.exe', () => {
  // how Node quotes arguments for a program that isn't a batch file
  const nodeQuote = (a) => (a === '' ? '""' : /[ \t"]/.test(a) ? '"' + a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1') + '"' : a);
  const { operators } = parseCmd(['start', '""', PAGES[0]].map(nodeQuote).join(' ')); // what follows `cmd /c`
  assert.ok(operators.includes('&'), 'simulator should catch the original bug');
});

test('the race page path reaches start intact, with no cmd.exe syntax', async () => {
  const { windowsOpenCommand } = await load();
  for (const page of PAGES) {
    const w = windowsOpenCommand(page, { ComSpec: 'C:\\Windows\\System32\\cmd.exe' });
    assert.equal(w.file, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(w.options.windowsVerbatimArguments, true);
    const run = runStart(w.args);
    assert.deepEqual(run.operators, [], `operators leaked for ${JSON.stringify(page)}`);
    assert.equal(run.program, 'start');
    assert.deepEqual(run.argv, ['', page]);
  }
});

test('cmd.exe is started by full path, never by bare name', async () => {
  const { windowsOpenCommand } = await load();
  assert.equal(windowsOpenCommand('C:\\x\\race.html', { SystemRoot: 'D:\\Win' }).file, 'D:\\Win\\System32\\cmd.exe');
  assert.equal(windowsOpenCommand('C:\\x\\race.html', {}).file, 'C:\\Windows\\System32\\cmd.exe');
});
