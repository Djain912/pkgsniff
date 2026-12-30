import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyInit, mergeHook, planInit, upsertSection, type InitSettings } from '../src/init/init.js';
import { HOOK_COMMAND, hookTools, MARK_END, MARK_START, markdownSection, rulesBody } from '../src/init/templates.js';

const ALL: InitSettings = { targets: ['claude', 'agents', 'cursor'], hook: 'project', clients: ['npm'] };
const project = () => mkdtempSync(path.join(tmpdir(), 'pkgsniff-init-'));
const readText = (dir: string, file: string) => readFileSync(path.join(dir, file), 'utf8');
const actions = (dir: string, settings = ALL) => planInit(dir, settings).map((c) => [c.file, c.action]);

describe('rules text', () => {
  it('names the project package manager and the pkgsniff command', () => {
    expect(rulesBody(['npm'])).toContain('`pkgsniff npm install <package...>`');
    expect(rulesBody(['npm'])).toContain('for example `pkgsniff npm install zod` or `pkgsniff npm install -D vitest`');
    expect(rulesBody(['pnpm'])).toContain('`pkgsniff pnpm add <package...>`');
    expect(rulesBody(['pnpm'])).toContain('Never install packages by name with npm, pnpm, yarn or bun directly');
    expect(rulesBody(['npm'])).toContain('not `npx pkgsniff`');
    expect(rulesBody(['npm'])).toContain('`pkgsniff npx <package> [args]` instead of `npx <package>`');
    expect(rulesBody(['npm'])).toContain('`pkgsniff npm create <name>` instead of `npm create <name>`');
    expect(rulesBody(['uv'])).toContain('`pkgsniff uvx <package> [args]`');
    expect(rulesBody(['cargo'])).not.toContain('pkgsniff npx');
    expect(rulesBody(['npm'])).toContain("Don't add `--relaxed`");
  });

  it('covers Python projects', () => {
    const uv = rulesBody(['uv']);
    expect(uv).toContain('`pkgsniff uv add <package...>`');
    expect(uv).toContain('`pkgsniff uv add --dev pytest`');
    expect(uv).toContain('Never install packages by name with pip, uv, poetry or pipenv directly');
    expect(uv).toContain('editing pyproject.toml, requirements files or Pipfile');
    expect(uv).toContain('`pkgsniff uv check <package>`');
    expect(uv).toContain('(`uv sync`) is fine');
    const pipenv = rulesBody(['pipenv']);
    expect(pipenv).toContain('`pkgsniff pipenv install <package...>`, for example `pkgsniff pipenv install requests` or `pkgsniff pipenv install --dev pytest`');
    expect(pipenv).toContain('(`pipenv install`) is fine');
  });

  it('covers Rust projects, including tools', () => {
    const cargo = rulesBody(['cargo']);
    expect(cargo).toContain('`pkgsniff cargo add <package...>`, for example `pkgsniff cargo add serde` or `pkgsniff cargo add --dev insta`');
    expect(cargo).toContain('Never install packages by name with cargo directly');
    expect(cargo).toContain('Install Rust command-line tools with `pkgsniff cargo install <crate>` instead of `cargo install <crate>`');
    expect(cargo).toContain('editing Cargo.toml by hand');
    expect(cargo).toContain('(`cargo build`) is fine');
    expect(rulesBody(['npm'])).not.toContain('cargo');
  });

  it('covers Maven and Gradle, where agents edit the build file after checking', () => {
    const maven = rulesBody(['maven']);
    expect(maven).toContain(
      'Before adding a dependency to pom.xml, run `pkgsniff maven add <groupId:artifactId>`, e.g. `pkgsniff maven add com.google.guava:guava`.',
    );
    expect(maven).toContain('`pkgsniff maven check <groupId:artifactId>`');
    expect(maven).toContain("Don't add Java dependencies pkgsniff hasn't checked.");
    expect(maven).not.toContain('by hand');
    expect(maven).toContain('(`mvn install`) is fine');
    expect(rulesBody(['gradle'])).toContain('Before adding a dependency to build.gradle(.kts) or the version catalog, run `pkgsniff gradle add');

    const mixed = rulesBody(['npm', 'gradle']);
    expect(mixed).toContain('Add packages only with `pkgsniff npm install <package...>` (JavaScript),');
    expect(mixed).toContain("Don't add dependencies by editing package.json by hand.");
    expect(mixed).toContain('Before adding a Java dependency to build.gradle(.kts) or the version catalog, run `pkgsniff gradle add');
  });

  it('covers a project that is both', () => {
    const both = rulesBody(['pnpm', 'pip']);
    expect(both).toContain('`pkgsniff pnpm add <package...>` (JavaScript) and `pkgsniff pip install <package...>` (Python)');
    expect(both).toContain('npm, pnpm, yarn, bun, pip, uv, poetry or pipenv');
    expect(both).toContain('package.json, pyproject.toml, requirements files or Pipfile');
    expect(both).toContain('`pkgsniff pnpm check <package>` or `pkgsniff pip check <package>`');
  });
});

describe('upsertSection', () => {
  const section = markdownSection(['npm']);

  it('creates, appends, and replaces without touching other content', () => {
    expect(upsertSection(undefined, section)).toBe(`${section}\n`);
    const appended = upsertSection('# My project\n\nUse tabs.\n', section);
    expect(appended).toBe(`# My project\n\nUse tabs.\n\n${section}\n`);
    const old = `# P\n\n${MARK_START}\nold rules\n${MARK_END}\n\n## Later section\n`;
    expect(upsertSection(old, section)).toBe(`# P\n\n${section}\n\n## Later section\n`);
  });

  it("leaves a file alone when a start marker has lost its end marker, so the user's text survives", () => {
    const broken = `# P\n${MARK_START}\nold\n\n## Team notes\nKeep this\n`;
    expect(upsertSection(broken, section)).toBeUndefined();
    // What older versions left behind after running twice on such a file.
    expect(upsertSection(`${broken}\n${section}\n`, section)).toBeUndefined();
    const dir = project();
    writeFileSync(path.join(dir, 'CLAUDE.md'), broken);
    expect(actions(dir, { ...ALL, targets: ['claude'], hook: 'none' })).toEqual([['CLAUDE.md', 'skip']]);
  });

  it('keeps Windows line endings', () => {
    const result = upsertSection('# P\r\n\r\nText\r\n', section);
    expect(result).not.toMatch(/[^\r]\n/);
    expect(result).toContain(`${MARK_START}\r\n`);
  });
});

describe('mergeHook', () => {
  it('watches file edits too (package manifests, and Java build files always)', () => {
    expect(hookTools(['npm'])).toEqual(['Bash', 'PowerShell', 'Edit', 'Write', 'MultiEdit']);
    expect(hookTools(['npm'], false)).toEqual(['Bash', 'PowerShell']);
    expect(hookTools(['maven'], false)).toEqual(['Bash', 'PowerShell', 'Edit', 'Write', 'MultiEdit']);
    expect(hookTools(['npm', 'maven'])).toEqual(['Bash', 'PowerShell', 'Edit', 'Write', 'MultiEdit']);
    const created = JSON.parse(mergeHook(undefined, hookTools(['gradle'])).content!);
    expect(created.hooks.PreToolUse[0].matcher).toBe('Bash|PowerShell|Edit|Write|MultiEdit');
  });

  it('widens an existing pkgsniff hook instead of adding a second one', () => {
    const existing = JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell|Task', hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 30 }] }] },
    });
    const result = mergeHook(existing, hookTools(['maven']));
    expect(result.action).toBe('update');
    const pre = JSON.parse(result.content!).hooks.PreToolUse;
    expect(pre).toHaveLength(1);
    expect(pre[0].matcher).toBe('Bash|PowerShell|Task|Edit|Write|MultiEdit');
    expect(mergeHook(result.content, hookTools(['maven'])).action).toBe('unchanged');
    // A hook for every tool already covers it.
    const all = JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: HOOK_COMMAND }] }] } });
    expect(mergeHook(all, hookTools(['maven'])).action).toBe('unchanged');
  });

  it('creates settings with the hook', () => {
    const result = mergeHook(undefined);
    expect(result.action).toBe('create');
    expect(JSON.parse(result.content!)).toEqual({
      hooks: {
        PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 30 }] }],
      },
    });
  });

  it('keeps existing settings and hooks', () => {
    const existing = JSON.stringify(
      {
        permissions: { allow: ['Bash(npm test)'] },
        hooks: {
          PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'lint.sh' }] }],
          PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'fmt.sh' }] }],
        },
      },
      null,
      4,
    );
    const result = mergeHook(existing);
    const merged = JSON.parse(result.content!);
    expect(merged.permissions).toEqual({ allow: ['Bash(npm test)'] });
    expect(merged.hooks.PostToolUse).toHaveLength(1);
    expect(merged.hooks.PreToolUse.map((e: { matcher: string }) => e.matcher)).toEqual(['Write', 'Bash|PowerShell']);
    expect(result.content).toContain('\n    "permissions"'); // keeps 4-space indent
  });

  it('is idempotent', () => {
    const once = mergeHook(undefined).content!;
    expect(mergeHook(once)).toEqual({ action: 'unchanged' });
  });

  it('leaves files it cannot safely edit alone', () => {
    expect(mergeHook('{ "hooks": ').action).toBe('skip');
    expect(mergeHook('[]').action).toBe('skip');
    expect(mergeHook('{"hooks": {"PreToolUse": {}}}').action).toBe('skip');
  });
});

describe('planInit + applyInit', () => {
  it('sets up an empty project, then does nothing on a second run', () => {
    const dir = project();
    expect(actions(dir)).toEqual([
      ['CLAUDE.md', 'create'],
      ['AGENTS.md', 'create'],
      ['.cursor/rules/pkgsniff.mdc', 'create'],
      ['.claude/settings.json', 'create'],
    ]);
    applyInit(dir, planInit(dir, ALL));
    expect(readText(dir, 'CLAUDE.md')).toContain('pkgsniff npm install');
    expect(readText(dir, '.cursor/rules/pkgsniff.mdc')).toMatch(/^---\ndescription: .*\nalwaysApply: true\n---\n/);
    expect(JSON.parse(readText(dir, '.claude/settings.json')).hooks.PreToolUse).toHaveLength(1);
    expect(actions(dir).map(([, action]) => action)).toEqual(['unchanged', 'unchanged', 'unchanged', 'unchanged']);
  });

  it('adds to an existing CLAUDE.md and updates the section when the package manager changes', () => {
    const dir = project();
    writeFileSync(path.join(dir, 'CLAUDE.md'), '# House rules\n\nAlways write tests.\n');
    applyInit(dir, planInit(dir, { ...ALL, targets: ['claude'], hook: 'none' }));
    expect(readText(dir, 'CLAUDE.md')).toMatch(/^# House rules\n\nAlways write tests\.\n\n<!-- pkgsniff:start -->/);

    applyInit(dir, planInit(dir, { targets: ['claude'], hook: 'none', clients: ['pnpm'] }));
    const text = readText(dir, 'CLAUDE.md');
    expect(text).toContain('pkgsniff pnpm add');
    expect(text).not.toContain('pkgsniff npm install');
    expect(text.split(MARK_START)).toHaveLength(2); // still one section
  });

  it('keeps a UTF-16 CLAUDE.md (Windows PowerShell 5.1 ">") in UTF-16 without losing text', () => {
    const dir = project();
    const original = '# Règles\r\n\r\nÉcrire des tests.\r\n';
    writeFileSync(path.join(dir, 'CLAUDE.md'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(original, 'utf16le')]));
    applyInit(dir, planInit(dir, { ...ALL, targets: ['claude'], hook: 'none' }));
    const bytes = readFileSync(path.join(dir, 'CLAUDE.md'));
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xfe]);
    const text = bytes.subarray(2).toString('utf16le');
    expect(text.startsWith(original)).toBe(true);
    expect(text).toContain(MARK_START);
    expect(text).not.toContain('�');
    expect(actions(dir, { ...ALL, targets: ['claude'], hook: 'none' })).toEqual([['CLAUDE.md', 'unchanged']]);
  });

  it('puts a personal hook in settings.local.json', () => {
    const dir = project();
    mkdirSync(path.join(dir, '.claude'));
    const plan = planInit(dir, { targets: ['claude'], hook: 'local', clients: ['npm'] });
    expect(plan.map((c) => c.file)).toEqual(['CLAUDE.md', '.claude/settings.local.json']);
  });

  it('only writes the chosen targets', () => {
    const dir = project();
    expect(actions(dir, { targets: ['agents'], hook: 'none', clients: ['npm'] })).toEqual([['AGENTS.md', 'create']]);
  });
});

describe('init --agent', () => {
  const AGENTS: InitSettings = { targets: [], hook: 'none', clients: ['npm'], agents: ['codex', 'copilot', 'cursor', 'gemini', 'devin', 'windsurf', 'cline', 'opencode'] };
  const json = (dir: string, file: string) => JSON.parse(readText(dir, file));

  it("writes each agent's hook where that agent reads it, and nothing twice", () => {
    const dir = project();
    expect(actions(dir, AGENTS)).toEqual([
      ['.codex/hooks.json', 'create'],
      ['.github/hooks/pkgsniff.json', 'create'],
      ['.cursor/hooks.json', 'create'],
      ['.gemini/settings.json', 'create'],
      ['.devin/hooks.v1.json', 'create'],
      ['.windsurf/hooks.json', 'create'],
      ['.clinerules/hooks/PreToolUse', 'create'],
      ['.clinerules/hooks/PreToolUse.ps1', 'create'],
      ['.opencode/plugins/pkgsniff.js', 'create'],
    ]);
    applyInit(dir, planInit(dir, AGENTS));
    expect(json(dir, '.codex/hooks.json').hooks.PreToolUse[0]).toEqual({
      matcher: 'Bash|apply_patch',
      hooks: [{ type: 'command', command: 'pkgsniff hook codex', commandWindows: 'pkgsniff.cmd hook codex', timeout: 30 }],
    });
    expect(json(dir, '.cursor/hooks.json')).toEqual({ version: 1, hooks: { beforeShellExecution: [{ command: 'pkgsniff hook cursor', timeout: 30, failClosed: true }] } });
    // PowerShell's default policy won't run npm's pkgsniff.ps1, so the Windows commands name pkgsniff.cmd.
    expect(json(dir, '.github/hooks/pkgsniff.json')).toMatchObject({ version: 1, hooks: { preToolUse: [{ bash: 'pkgsniff hook copilot', powershell: 'pkgsniff.cmd hook copilot' }] } });
    expect(json(dir, '.windsurf/hooks.json').hooks.pre_run_command[0].powershell).toBe('pkgsniff.cmd hook windsurf; exit $LASTEXITCODE');
    expect(json(dir, '.devin/hooks.v1.json').PreToolUse[0].matcher).toBe('^(exec|write|edit|apply_patch)$');
    expect(json(dir, '.devin/hooks.v1.json').PreToolUse[0].hooks[0]).toMatchObject({ command: 'pkgsniff hook devin', fail_closed: true });
    expect(readText(dir, '.clinerules/hooks/PreToolUse')).toMatch(/^#!\/usr\/bin\/env bash\n[^]*exec pkgsniff hook cline\n$/);
    expect(readText(dir, '.opencode/plugins/pkgsniff.js')).toContain("spawn('pkgsniff hook opencode'");
    if (process.platform !== 'win32') expect(statSync(path.join(dir, '.clinerules/hooks/PreToolUse')).mode & 0o111).not.toBe(0);
    expect(planInit(dir, AGENTS).map((c) => c.action)).toEqual(Array(9).fill('unchanged'));
  });

  it("adds to an agent's settings and keeps everything else", () => {
    const dir = project();
    mkdirSync(path.join(dir, '.gemini'));
    const theirs = { theme: 'dark', hooks: { BeforeTool: [{ matcher: 'write_file', hooks: [{ type: 'command', command: './lint.sh' }] }], AfterTool: [] } };
    writeFileSync(path.join(dir, '.gemini/settings.json'), JSON.stringify(theirs, null, 4));
    applyInit(dir, planInit(dir, { ...AGENTS, agents: ['gemini'] }));
    const after = json(dir, '.gemini/settings.json');
    expect(after.theme).toBe('dark');
    expect(after.hooks.AfterTool).toEqual([]);
    expect(after.hooks.BeforeTool.map((e: { hooks: Array<{ command: string }> }) => e.hooks[0]!.command)).toEqual(['./lint.sh', 'pkgsniff hook gemini']);
    expect(readText(dir, '.gemini/settings.json')).toContain('\n    "theme"'); // their indentation
  });

  it('adds a missing version, and finds its hook however the command is written', () => {
    const dir = project();
    mkdirSync(path.join(dir, '.cursor'));
    writeFileSync(path.join(dir, '.cursor/hooks.json'), '{"hooks":{"beforeShellExecution":[{"command":"& \\"C:\\\\tools\\\\pkgsniff.cmd\\" hook cursor"}]}}');
    applyInit(dir, planInit(dir, { ...AGENTS, agents: ['cursor'] }));
    expect(json(dir, '.cursor/hooks.json')).toEqual({ hooks: { beforeShellExecution: [{ command: '& "C:\\tools\\pkgsniff.cmd" hook cursor' }] }, version: 1 });
  });

  it("leaves files it can't safely change alone", () => {
    const dir = project();
    mkdirSync(path.join(dir, '.cursor'));
    writeFileSync(path.join(dir, '.cursor/hooks.json'), '{ broken');
    mkdirSync(path.join(dir, '.clinerules/hooks'), { recursive: true });
    writeFileSync(path.join(dir, '.clinerules/hooks/PreToolUse'), '#!/bin/sh\necho mine\n');
    writeFileSync(path.join(dir, '.clinerules/hooks/PreToolUse.ps1'), "# mine\n[Console]::In.ReadToEnd() | pkgsniff hook cline\n");
    mkdirSync(path.join(dir, '.codex'));
    writeFileSync(path.join(dir, '.codex/hooks.json'), '{"hooks":{"PreToolUse":{}}}');
    expect(actions(dir, { ...AGENTS, agents: ['cursor', 'cline', 'codex'] })).toEqual([
      ['.cursor/hooks.json', 'skip'],
      ['.clinerules/hooks/PreToolUse', 'skip'],
      ['.clinerules/hooks/PreToolUse.ps1', 'unchanged'],
      ['.codex/hooks.json', 'skip'],
    ]);
    // Cline's one-file rules, and settings with comments Gemini CLI allows but init can't keep.
    const other = project();
    writeFileSync(path.join(other, '.clinerules'), '# rules\n');
    mkdirSync(path.join(other, '.gemini'));
    writeFileSync(path.join(other, '.gemini/settings.json'), '{\n  // mine\n  "theme": "dark"\n}\n');
    const plan = planInit(other, { ...AGENTS, agents: ['cline', 'gemini'] });
    expect(plan.map((c) => [c.file, c.action])).toEqual([
      ['.clinerules/hooks/PreToolUse', 'skip'],
      ['.clinerules/hooks/PreToolUse.ps1', 'skip'],
      ['.gemini/settings.json', 'skip'],
    ]);
    expect(plan[0]!.note).toContain('.clinerules is a file, not a folder');
    expect(plan[2]!.note).toContain("has comments, which init can't keep");
    expect(() => applyInit(other, plan)).not.toThrow();
  });
});
