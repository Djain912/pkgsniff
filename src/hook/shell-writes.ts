// The files a shell command writes, for the hook's checks on shell writes to package manifests and MCP configs
// (raw-installs.ts: writesManifest, writesMcpConfig), which the Edit and Write tools would have had checked.
// It names the file each command writes, rather than matching any write next to a manifest's name: a command
// that only reads a manifest (jq . package.json > out.json) must pass, or agents are blocked all session long.
// Deleting or emptying a file adds nothing, so rm and the like don't count. Paths come back as written.
// shortcut: paths in variables, script files (node update.js) and what xargs reads are not followed; pkgsniff ci sees what gets committed.

import path from 'node:path';

type Token = { word: string } | { op: string };

const INTERPRETERS = 'node|bun|deno|python[23]?|py|pypy3?|ruby|perl|php';
const SHELLS = '(?:ba|z|da|k)?sh|pwsh|powershell';
const INTERPRETER = new RegExp(`^(?:${INTERPRETERS})$`);
const SHELL = new RegExp(`^(?:${SHELLS}|cmd)$`);
/** A heredoc that a program reads as its script: python3 - <<'PY', bash <<EOF, cat <<EOF | node. */
const feeds = (names: string) => [
  new RegExp(`(?:^|[\\s;&|(])(?:${names})(?:\\.exe)?(?:\\s+-s?)?\\s*$`, 'i'),
  new RegExp(`^\\s*\\|\\s*(?:sudo\\s+)?(?:${names})(?:\\.exe)?\\b`, 'i'),
] as const;
const [SCRIPT_BEFORE, SCRIPT_AFTER] = feeds(INTERPRETERS);
const [SHELL_BEFORE, SHELL_AFTER] = feeds(SHELLS);
/** A heredoc: the line that opens it, then its body up to the line with the tag (or the end). Not <<< or a << in quotes. */
const HEREDOC = /^([^\n]*?)(?<!<)<<(?!<)-?[ \t]*(['"]?)([A-Za-z_]\w*)\2([^\n]*)\n((?:[^\n]*\n)*?)(?:[ \t]*\3[ \t]*(?=\n|(?![\s\S]))|([^\n]*)(?![\s\S]))/gm;
/** Programs that run the command after them. */
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'command', 'exec', 'time', 'nohup', 'nice', 'xargs']);
/** A requirements file made from what is installed or locked already: pip freeze > requirements.txt, uv export. */
const GENERATOR = /^(?:(?:python[23]?|py)\s+-m\s+)?(?:pip3?\s+freeze|uv\s+(?:pip\s+freeze|export)|poetry\s+export|pipenv\s+requirements|pdm\s+export|pip-compile)\b/i;
/** What may follow it in the pipeline: filters that can't add a line. */
const FILTER = /^(?:grep|egrep|fgrep|sort|uniq|head|tail|cut|tee|findstr)$/;
const NOWHERE = /^(?:\/dev\/(?:null|stdout|stderr|tty)|nul|\$null)$/i;
const DEPENDENCY_FIELD = /^(?:pnpm\.)?(?:(?:dev|optional|peer|bundled?)?dependencies|overrides|resolutions)\b/i;
/** A backslash escapes these outside quotes; before anything else it stays, as in C:\proj\package.json. */
const ESCAPED = /["'\\\s;&|<>$`()]/;

const openQuote = (s: string) => (s.match(/'/g)?.length ?? 0) % 2 === 1 || (s.replace(/\\"/g, '').match(/"/g)?.length ?? 0) % 2 === 1;

/** Heredoc bodies taken out of a command; the ones a program runs come back as scripts or shell commands. */
function heredocs(command: string): { text: string; scripts: string[]; shells: string[] } {
  const scripts: string[] = [];
  const shells: string[] = [];
  const text = command.replace(HEREDOC, (m: string, before: string, _q: string, tag: string, after: string, body: string, last?: string) => {
    if (openQuote(before)) return m;
    const all = body + (last ?? '');
    if (SCRIPT_BEFORE.test(before) || SCRIPT_AFTER.test(after)) scripts.push(all);
    else if (SHELL_BEFORE.test(before) || SHELL_AFTER.test(after)) shells.push(all);
    return `${before}<<${tag}${after}`;
  });
  return { text, scripts, shells };
}

/** Pipelines (split at ; && || & and line ends), each split at | into its commands; quotes and comments respected. */
function pipelines(text: string): string[][] {
  const out: string[][] = [[]];
  let cur = '';
  let quote = '';
  const cut = (endsPipeline: boolean) => {
    out[out.length - 1]!.push(cur);
    cur = '';
    if (endsPipeline) out.push([]);
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1] ?? '';
    const prev = text[i - 1] ?? '';
    if (quote === "'") {
      if (ch === "'") quote = '';
    } else if (ch === '\\' && (quote === '"' ? /["\\$`]/ : ESCAPED).test(next)) {
      cur += ch + next;
      i++;
      continue;
    } else if (quote === '"') {
      if (ch === '"') quote = '';
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && /^$|[\s;&|(]/.test(prev)) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
      continue;
    } else if (ch === '|' && prev !== '>') {
      // Not the | of >|.
      cut(next === '|');
      if (next === '|') i++;
      continue;
    } else if (ch === '&' && !/[<>]/.test(prev) && next !== '>') {
      // Not the & of 2>&1, <&0 or &>.
      cut(true);
      if (next === '&') i++;
      continue;
    } else if (ch === ';' || ch === '\n') {
      cut(true);
      continue;
    }
    cur += ch;
  }
  cut(false);
  return out;
}

/** One command's words with quotes removed (pack''age.json is package.json), its redirections, and the commands it runs inside double quotes. */
function tokens(stage: string): { toks: Token[]; subs: string[] } {
  const toks: Token[] = [];
  const subs: string[] = [];
  let word = '';
  let inWord = false;
  let quote = '';
  const end = () => {
    if (inWord) toks.push({ word });
    word = '';
    inWord = false;
  };
  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i]!;
    const next = stage[i + 1] ?? '';
    if (quote === "'") {
      if (ch === "'") quote = '';
      else word += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = '';
      else if (ch === '\\' && /["\\$`]/.test(next)) word += stage[++i];
      else if (ch === '`' || (ch === '$' && next === '(')) {
        // "$(cmd > file)" and "`cmd`" run cmd.
        let close = ch === '`' ? stage.indexOf('`', i + 1) : -1;
        for (let depth = 0, j = i + 1; ch === '$' && j < stage.length; j++) {
          depth += stage[j] === '(' ? 1 : stage[j] === ')' ? -1 : 0;
          if (depth === 0) {
            close = j;
            break;
          }
        }
        const stop = close === -1 ? stage.length : close;
        subs.push(stage.slice(i + (ch === '$' ? 2 : 1), stop));
        i = stop;
      } else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === '\\' && ESCAPED.test(next)) {
      word += stage[++i];
      inWord = true;
    } else if (ch === '>' || ch === '<' || (ch === '&' && next === '>')) {
      // 2> keeps its descriptor; >>, >&, >|, <<, &> are one operator.
      let op = inWord && /^\d+$/.test(word) ? word : '';
      if (op) {
        word = '';
        inWord = false;
      } else end();
      op += ch;
      while (/[<>&|]/.test(stage[i + 1] ?? '')) op += stage[++i];
      toks.push({ op });
    } else if (/[\s()`]/.test(ch)) {
      end();
    } else {
      word += ch;
      inWord = true;
    }
  }
  end();
  return { toks, subs };
}

const literals = (args: string): string[] => [...args.matchAll(/(['"`])((?:(?!\1)[^\n])+)\1/g)].map((m) => m[2]!);

/** The files a script (node -e, python -c, a heredoc) writes by name: fs.writeFileSync('package.json', ...), open('requirements.txt', 'a'). */
function scriptTargets(script: string): string[] {
  const out: string[] = [];
  const take = (re: RegExp, pick: (args: string[], raw: string) => string | undefined) => {
    for (const m of script.matchAll(re)) {
      const file = pick(literals(m[1]!), m[1]!);
      if (file) out.push(file);
    }
  };
  take(/(?:write(?:Text)?File|appendFile|createWriteStream|outputFile|outputJson|writeJson|Bun\.write|\b(?:File|IO)\.(?:bin)?write|file_put_contents)\w*\s*\(([^)]*)/g, (a) => a[0]);
  // Copies and renames: the destination is the last argument.
  take(/(?:copyFile|cpSync|\brename|shutil\.(?:copy\w*|move)|os\.replace|FileUtils\.(?:cp|mv|copy|move))\w*\s*\(([^)]*)/g, (a) => a[a.length - 1]);
  // open(path, 'w'), File.open(path, 'a'), Perl's open(my $fh, '>', path) and open(FH, '>path').
  take(/\bopen\s*\(([^)]*)/g, (a, raw) => {
    const perl = a.findIndex((x) => /^\+?>/.test(x));
    if (perl !== -1) return a[perl]!.replace(/^\+?>+\s*/, '') || a[perl + 1];
    return /^[rbt]*[wax+]/.test(a[1] ?? '') || /mode\s*=\s*['"][rbt]*[wax+]/.test(raw) ? a[0] : undefined;
  });
  for (const m of script.matchAll(/Path\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*write_(?:text|bytes)/g)) out.push(m[2]!);
  return out;
}

const programName = (word: string) => path.basename(word.replace(/\\/g, '/')).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
const baseName = (file: string) => path.basename(file.replace(/\\/g, '/'));
const inProject = (file: string) => !/^(?:[\\/~$]|\.\.|[A-Za-z]:)/.test(file);

/** The value after a flag (curl -o file, --output=file). */
function flagValue(args: string[], flags: RegExp): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const m = flags.exec(args[i]!);
    if (m) return m[1] ?? args[i + 1];
  }
  return undefined;
}

/** The files one command writes. */
function commandTargets(stage: string, exceptGenerated: boolean): string[] {
  const { toks, subs } = tokens(stage);
  const files = subs.flatMap((s) => writtenFiles(s, exceptGenerated));
  const words: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if ('word' in t) {
      words.push(t.word);
      continue;
    }
    const target = toks[i + 1];
    if (target && 'word' in target) {
      i++;
      if (t.op.includes('>') && !t.op.endsWith('&') && !NOWHERE.test(target.word)) files.push(target.word);
    }
  }
  for (const m of stage.matchAll(/\[(?:System\.)?IO\.File\]::(\w+)\(([^)]*)\)/gi)) {
    const a = literals(m[2]!);
    if (/^(?:Copy|Move|Replace)$/i.test(m[1]!)) files.push(...a.slice(-1));
    else if (/^(?:WriteAll|AppendAll|AppendText|Create|OpenWrite)/i.test(m[1]!)) files.push(...a.slice(0, 1));
  }
  let k = 0;
  while (k < words.length && (/^[A-Za-z_]\w*=/.test(words[k]!) || WRAPPERS.has(programName(words[k]!)) || (k > 0 && words[k]!.startsWith('-')))) k++;
  const program = programName(words[k] ?? '');
  const args = words.slice(k + 1);
  const positional = args.filter((a) => !a.startsWith('-'));
  // go mod edit -require=x@v1 or -replace=a=b@v1, go work edit -replace or -use: edits to go.mod and go.work.
  const goEdit = /^go(?:\d[\w.]*|tip)?$/.test(program) ? args.findIndex((a, i) => a === 'edit' && (args[i - 1] === 'mod' || args[i - 1] === 'work')) : -1;
  if (goEdit > 0 && args.slice(goEdit + 1).some((a) => /^--?(?:require|replace|use|tool)(?:=|$)/.test(a))) files.push(args[goEdit - 1] === 'work' ? 'go.work' : 'go.mod');
  switch (program) {
    case 'tee':
      files.push(...positional);
      break;
    case 'patch':
      files.push(...positional.slice(0, 1));
      break;
    case 'sed':
    case 'perl':
      if (args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a))) files.push(...positional);
      break;
    case 'cp':
    case 'mv':
    case 'ln':
    case 'rsync':
    case 'copy':
    case 'move':
    case 'ren':
    case 'copy-item':
    case 'move-item':
    case 'rename-item':
    case 'cpi':
    case 'mi':
    case 'rni': {
      const dir = flagValue(args, /^(?:-t|--target-directory)(?:=(.+))?$/);
      const dest = dir ?? flagValue(args, /^-(?:dest(?:ination)?|newname)$/i) ?? positional[positional.length - 1];
      if (dest === undefined) break;
      const sources = positional.filter((p) => p !== dest);
      const intoDir = dir !== undefined || sources.length > 1 || /^\.{1,2}$|[\\/]$/.test(dest);
      for (const s of sources) {
        const written = intoDir ? `${dest.replace(/[\\/]+$/, '')}/${baseName(s)}` : dest;
        // A file of the project's copied under its own name (cp package.json dist/) adds nothing new.
        if (!(inProject(s) && baseName(written) === baseName(s))) files.push(written);
      }
      break;
    }
    case 'curl':
    case 'wget': {
      const file = flagValue(args, program === 'curl' ? /^(?:-[a-zA-Z]*o|--output)(?:=(.+))?$/ : /^(?:-[a-zA-Z]*O|--output-document)(?:=(.+))?$/);
      if (file !== undefined) files.push(file);
      break;
    }
    case 'set-content':
    case 'add-content':
    case 'out-file':
    case 'tee-object':
    case 'new-item':
    case 'sc':
    case 'ac':
    case 'ni': {
      const values = new Set(args.flatMap((a, i) => (/^-(?:value|itemtype|type|encoding|inputobject)$/i.test(a) ? [i + 1] : [])));
      const file = flagValue(args, /^-(?:path|filepath|literalpath)$/i) ?? args.find((a, i) => !a.startsWith('-') && !values.has(i));
      if (file !== undefined) files.push(file);
      break;
    }
    case 'npm':
    case 'pnpm':
    case 'bun': {
      // npm pkg set dependencies.x=1, npm -w app pkg set ..., bun pm pkg set ...: an edit to package.json.
      const set = args.findIndex((a, i) => a === 'set' && args[i - 1] === 'pkg');
      if (set !== -1 && args.slice(set + 1).some((a) => DEPENDENCY_FIELD.test(a))) files.push('package.json');
      break;
    }
    case 'eval':
      files.push(...writtenFiles(args.join(' '), exceptGenerated));
      break;
  }
  if (INTERPRETER.test(program)) files.push(...args.flatMap(scriptTargets));
  if (SHELL.test(program)) {
    const script = flagValue(args, /^(?:-[a-z]*c|\/c|\/k|-command)$/i);
    if (script !== undefined) files.push(...writtenFiles(script, exceptGenerated));
  }
  return files;
}

/**
 * The files `command` writes, as written there (paths are not resolved). With `exceptGenerated`, what
 * pip freeze, uv export and the like write is left out: a requirements file made from what is installed.
 */
export function writtenFiles(command: string, exceptGenerated = false): string[] {
  const { text, scripts, shells } = heredocs(command);
  const files = [...scripts.flatMap(scriptTargets), ...shells.flatMap((s) => writtenFiles(s, exceptGenerated))];
  for (const stages of pipelines(text)) {
    const [first = [], ...rest] = stages.map((s) => tokens(s).toks.flatMap((t) => ('word' in t && !/^[A-Za-z_]\w*=/.test(t.word) ? [t.word] : [])));
    if (exceptGenerated && GENERATOR.test(first.join(' ')) && rest.every((w) => FILTER.test(programName(w[0] ?? '')))) continue;
    for (const stage of stages) files.push(...commandTargets(stage, exceptGenerated));
  }
  return files;
}
