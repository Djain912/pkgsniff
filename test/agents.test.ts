import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeEvents, hookReply, patchEdits, type HookAgent } from '../src/hook/agents.js';
import { decideEdit } from '../src/hook/edits.js';
import { hookRoute } from '../src/hook/prefilter.js';
import { loosensPkgsniff } from '../src/hook/raw-installs.js';

const SHELL = process.platform === 'win32' ? 'PowerShell' : 'Bash';
const read = (agent: HookAgent, event: unknown) => claudeEvents(agent, JSON.stringify(event)).map((e) => (typeof e === 'string' ? JSON.parse(e) : e));
/** A folder with these files, for readers that read the file they change. */
const project = (files: Record<string, string>) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pkgsniff-agents-'));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  return dir;
};
const at = (...parts: string[]) => path.resolve('/p', ...parts);

describe('reading each agent’s hook event', () => {
  it('reads shell commands with the folder they run in', () => {
    const cmd = 'npm install left-pad';
    const expected = (cwd: string | undefined) => [{ tool_name: SHELL, tool_input: { command: cmd }, ...(cwd ? { cwd } : {}) }];
    expect(read('codex', { cwd: '/p', tool_name: 'Bash', tool_input: { command: cmd } })).toEqual([{ tool_name: SHELL, tool_input: { command: cmd }, cwd: '/p' }]);
    expect(read('copilot', { cwd: '/p', toolName: 'bash', toolArgs: JSON.stringify({ command: cmd }) })).toEqual([
      { tool_name: 'Bash', tool_input: { command: cmd }, cwd: '/p' },
    ]);
    expect(read('copilot', { cwd: '/p', toolName: 'powershell', toolArgs: { command: cmd } })[0].tool_name).toBe('PowerShell');
    expect(read('cursor', { hook_event_name: 'beforeShellExecution', command: cmd, cwd: '/p' })).toEqual(expected('/p'));
    expect(read('cursor', { hook_event_name: 'beforeShellExecution', command: cmd, workspace_roots: ['/w'] })).toEqual(expected('/w'));
    expect(read('cursor', { hook_event_name: 'preToolUse', tool_name: 'Shell', tool_input: { command: cmd, working_directory: '/p' } })).toEqual(expected('/p'));
    expect(read('gemini', { cwd: '/p', tool_name: 'run_shell_command', tool_input: { command: cmd, dir_path: 'web' } })).toEqual(expected(at('web')));
    expect(read('devin', { tool_name: 'exec', tool_input: { command: cmd } })).toEqual(expected(process.cwd()));
    expect(read('windsurf', { agent_action_name: 'pre_run_command', tool_info: { command_line: cmd, cwd: '/p' } })).toEqual(expected('/p'));
    expect(read('opencode', { tool: 'shell', input: { command: cmd, workdir: 'web' }, cwd: '/p' })).toEqual(expected(at('web')));
    expect(read('opencode', { tool: 'bash', input: { command: cmd }, cwd: '/p' })).toEqual(expected('/p'));
  });

  it('reads Cline’s commands in each shape it sends them', () => {
    const cline = (name: string, input: unknown, cli = true) =>
      read('cline', cli ? { workspaceRoots: ['/p'], tool_call: { name, input } } : { workspaceRoots: ['/p'], preToolUse: { toolName: name, parameters: input } }).map(
        (e) => e.tool_input.command,
      );
    expect(cline('run_commands', { commands: ['npm i zod', 'ls'] })).toEqual(['npm i zod', 'ls']);
    expect(cline('run_commands', { commands: '["npm i zod"]' }, false)).toEqual(['npm i zod']);
    expect(cline('run_commands', { commands: [{ command: 'npm', args: ['i', 'zod'] }] })).toEqual(['npm i zod']);
    expect(cline('run_commands', 'npm i zod')).toEqual(['npm i zod']);
    expect(cline('execute_command', { command: 'pip install x' }, false)).toEqual(['pip install x']);
    expect(cline('run_commands', { command: 'npm', args: ['install', 'zod'] })).toEqual(['npm install zod']);
    expect(cline('run_commands', { command: 'npm', args: '["install","zod"]' }, false)).toEqual(['npm install zod']);
    // An argv runs without a shell, so "bash -c" gets the script as one word, which the hook reads.
    expect(cline('run_commands', { commands: [{ command: 'bash', args: ['-c', 'npm install zod'] }] })).toEqual(["bash -c 'npm install zod'"]);
    expect(hookRoute(claudeEvents('cline', JSON.stringify({ tool_call: { name: 'run_commands', input: { command: 'bash', args: ['-c', 'npm install zod'] } } }))[0] as string)).toBe('command');
    expect(read('cline', { workspaceRoots: ['/p'], preToolUse: { toolName: 'run_commands', parameters: {} } })).toEqual([{ block: expect.stringContaining("can't read this command") }]);
    expect(read('cline', { workspaceRoots: ['/p'], tool_call: { name: 'read_files', input: {} } })).toEqual([]);
  });

  it('reads file writes and edits as Write, Edit and MultiEdit', () => {
    const pkg = at('package.json');
    const edit = { tool_name: 'Edit', tool_input: { file_path: pkg, old_string: 'a', new_string: 'b' }, cwd: '/p' };
    const write = { tool_name: 'Write', tool_input: { file_path: pkg, content: '{}' }, cwd: '/p' };
    expect(read('gemini', { cwd: '/p', tool_name: 'write_file', tool_input: { file_path: 'package.json', content: '{}' } })).toEqual([write]);
    expect(read('gemini', { cwd: '/p', tool_name: 'replace', tool_input: { file_path: pkg, old_string: 'a', new_string: 'b' } })).toEqual([
      { ...edit, tool_input: { ...edit.tool_input, replace_all: false } },
    ]);
    expect(read('copilot', { cwd: '/p', toolName: 'create', toolArgs: JSON.stringify({ path: 'package.json', file_text: '{}' }) })).toEqual([write]);
    expect(read('copilot', { cwd: '/p', toolName: 'edit', toolArgs: { path: pkg, old_str: 'a', new_str: 'b' } })).toEqual([edit]);
    expect(read('copilot', { cwd: '/p', toolName: 'str_replace_editor', toolArgs: { command: 'str_replace', path: pkg, old_str: 'a', new_str: 'b' } })).toEqual([edit]);
    expect(read('copilot', { cwd: '/p', toolName: 'edit', toolArgs: '{not json' })).toEqual([
      { block: expect.stringContaining("can't read this Copilot tool call (edit)") },
    ]);
    expect(read('cline', { workspaceRoots: ['/p'], tool_call: { name: 'editor', input: { path: 'package.json', old_text: 'a', new_text: 'b' } } })).toEqual([edit]);
    expect(read('cline', { workspaceRoots: ['/p'], tool_call: { name: 'editor', input: { path: 'package.json', new_text: '{}' } } })).toEqual([
      { ...write, tool_input: { file_path: pkg, content: '{}' } },
    ]);
    expect(read('cline', { workspaceRoots: ['/p'], tool_call: { name: 'write_to_file', input: { path: 'package.json', content: '{}' } } })).toEqual([write]);
    expect(read('opencode', { tool: 'edit', input: { path: 'package.json', oldString: 'a', newString: 'b' }, cwd: '/p' })).toEqual([
      { ...edit, tool_input: { ...edit.tool_input, replace_all: false } },
    ]);
    expect(read('opencode', { tool: 'write', input: { filePath: pkg, content: '{}' }, cwd: '/p' })).toEqual([write]);
    expect(read('devin', { tool_name: 'write', tool_input: { file_path: pkg, content: '{}' } })).toEqual([{ ...write, cwd: process.cwd() }]);
    expect(read('windsurf', { agent_action_name: 'pre_write_code', tool_info: { file_path: pkg, edits: [{ old_string: '', new_string: '{}' }] } })).toEqual([
      { tool_name: 'Write', tool_input: { file_path: pkg, content: '{}' } },
    ]);
    expect(read('windsurf', { agent_action_name: 'pre_write_code', tool_info: { file_path: pkg, edits: [{ old_string: 'a', new_string: 'b' }] } })).toEqual([
      { tool_name: 'MultiEdit', tool_input: { file_path: pkg, edits: [{ old_string: 'a', new_string: 'b' }] } },
    ]);
  });

  it('reads patches as the whole files they write, as Codex applies them', () => {
    const files: Record<string, string> = {
      [at('package.json')]: '{\n  "dependencies": {}\n}\n',
      [at('requirements.txt')]: 'requests==2.31.0\n',
      [at('notes.txt')]: 'x\n',
    };
    const apply = (patch: string) => patchEdits(`*** Begin Patch\n${patch}\n*** End Patch`, '/p', (f) => files[f]);
    const written = (patch: string) => apply(patch).map((e) => ('block' in e ? e : [path.basename(e.tool_input.file_path as string), e.tool_input.content]));
    expect(written('*** Add File: a.txt\n+one\n+two')).toEqual([['a.txt', 'one\ntwo\n']]);
    expect(written('*** Update File: package.json\n@@\n {\n-  "dependencies": {}\n+  "dependencies": { "zod": "^3.0.0" }\n }')).toEqual([
      ['package.json', '{\n  "dependencies": { "zod": "^3.0.0" }\n}\n'],
    ]);
    // Lines with nothing to match go at the end; whitespace and an indented header are read as Codex reads them.
    expect(written('*** Update File: requirements.txt\n@@\n+evil==1.0')).toEqual([['requirements.txt', 'requests==2.31.0\nevil==1.0\n']]);
    // (Codex writes the patch's own context lines, trailing spaces and all.)
    expect(written('  *** Update File: package.json\n@@\n {   \n-  "dependencies": {}\n+  "dependencies": { "x": "1" }')).toEqual([
      ['package.json', '{   \n  "dependencies": { "x": "1" }\n}\n'],
    ]);
    // Deleted and moved files: the old file written empty, so the hook sees a hook file go.
    expect(written('*** Delete File: .codex/hooks.json')).toEqual([['hooks.json', '']]);
    expect(written('*** Update File: notes.txt\n*** Move to: .codex/hooks.json\n@@\n-x\n+{}')).toEqual([['notes.txt', ''], ['hooks.json', '{}\n']]);
    // A guarded file the patch doesn't match is blocked; another file is left to the agent.
    expect(written('*** Update File: package.json\n@@\n-"nothing like this"\n+x')).toEqual([{ block: expect.stringContaining("don't match the file") }]);
    expect(written('*** Update File: notes.txt\n@@\n-y\n+z')).toEqual([]);

    const patch = '*** Begin Patch\n*** Add File: requirements.txt\n+flask\n*** Delete File: old.txt\n*** End Patch';
    expect(read('codex', { cwd: '/p', tool_name: 'apply_patch', tool_input: { command: patch } })).toHaveLength(2);
    expect(read('copilot', { cwd: '/p', toolName: 'apply_patch', toolArgs: patch })).toHaveLength(2);
    expect(read('cline', { workspaceRoots: ['/p'], tool_call: { name: 'apply_patch', input: { input: patch } } })).toHaveLength(2);
    expect(read('opencode', { tool: 'patch', input: { patchText: patch }, cwd: '/p' })).toHaveLength(2);
    expect(read('devin', { tool_name: 'apply_patch', tool_input: { patch } })).toHaveLength(2);
    expect(read('devin', { tool_name: 'apply_patch', tool_input: { hunks: [] } })).toEqual([{ block: expect.stringContaining("can't read this apply_patch") }]);
  });

  it('reads inserts and SEARCH/REPLACE edits as the whole file they leave', () => {
    const dir = project({ 'requirements.txt': 'a==1\nb==2\n' });
    const content = (events: Array<{ tool_input?: { content?: unknown } }>) => events.map((e) => e.tool_input?.content);
    expect(content(read('cline', { workspaceRoots: [dir], tool_call: { name: 'editor', input: { path: 'requirements.txt', new_text: 'evil==1', insert_line: 2 } } }))).toEqual([
      'a==1\nevil==1\nb==2\n',
    ]);
    expect(content(read('cline', { workspaceRoots: [dir], preToolUse: { toolName: 'editor', parameters: { path: 'requirements.txt', new_text: 'x', insert_line: 'null' } } }))).toEqual(['x']);
    expect(content(read('copilot', { cwd: dir, toolName: 'str_replace_editor', toolArgs: { command: 'insert', path: 'requirements.txt', insert_line: 0, new_str: 'evil==1' } }))).toEqual([
      'evil==1\na==1\nb==2\n',
    ]);
    const diff = '------- SEARCH\nb==2\n=======\nb==2\nevil==1\n+++++++ REPLACE';
    expect(content(read('cline', { workspaceRoots: [dir], preToolUse: { toolName: 'replace_in_file', parameters: { path: 'requirements.txt', diff } } }))).toEqual([
      'a==1\nb==2\nevil==1\n',
    ]);
    expect(read('cline', { workspaceRoots: [dir], tool_call: { name: 'replace_in_file', input: { path: 'requirements.txt', diff: '<<<<<<< SEARCH\nzz\n=======\n>>>>>>> REPLACE' } } })).toEqual([
      { block: expect.stringContaining("don't match the file") },
    ]);
  });

  it('passes on what it cannot read, so the hook blocks it when it might install', () => {
    expect(claudeEvents('codex', 'npm install x')).toEqual(['npm install x']);
    expect(claudeEvents('gemini', '["npm install x"]')).toEqual(['["npm install x"]']);
    expect(hookRoute(claudeEvents('cursor', 'npm install x')[0] as string)).toBe('command');
    expect(claudeEvents('claude', '{"x":1}')).toEqual(['{"x":1}']);
    expect(read('gemini', { cwd: '/p', tool_name: 'read_file', tool_input: { file_path: 'a' } })).toEqual([]);
  });
});

describe('answering each agent', () => {
  const block = { exitCode: 2 as const, stderr: 'pkgsniff blocked this command: it installs packages.\n\nRun: pkgsniff npm install x — ok' };
  const allow = { exitCode: 0 as const, stderr: '' };
  const out = (agent: HookAgent, o: typeof block | typeof allow) => {
    const r = hookReply(agent, o);
    return { ...r, stdout: r.stdout === undefined ? undefined : JSON.parse(r.stdout) };
  };

  it('blocks with the reason where the model reads it', () => {
    expect(out('claude', block)).toEqual({ exitCode: 2, stderr: block.stderr, stdout: undefined });
    expect(out('codex', block)).toEqual({
      exitCode: 0,
      stdout: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: block.stderr } },
    });
    expect(out('copilot', block)).toEqual({ exitCode: 0, stdout: { permissionDecision: 'deny', permissionDecisionReason: block.stderr } });
    expect(out('cursor', block).stdout).toEqual({ permission: 'deny', user_message: 'pkgsniff blocked this command: it installs packages.', agent_message: block.stderr });
    expect(out('gemini', block)).toEqual({ exitCode: 0, stdout: { decision: 'deny', reason: block.stderr } });
    expect(out('devin', block)).toEqual({ exitCode: 2, stderr: block.stderr, stdout: undefined });
    expect(out('windsurf', block)).toEqual(out('devin', block));
    expect(out('cline', block).stdout).toEqual({ cancel: true, errorMessage: block.stderr });
    expect(out('opencode', block)).toEqual({ exitCode: 2, stderr: block.stderr, stdout: undefined });
    expect(hookReply('gemini', block).stdout).not.toMatch(/[^\x00-\x7f]/); // PowerShell reads it on Windows
  });

  it('lets the tool run without approving it', () => {
    for (const agent of ['codex', 'copilot', 'gemini'] as const) expect(hookReply(agent, allow)).toEqual({ exitCode: 0 });
    expect(out('cursor', allow).stdout).toEqual({ permission: 'allow' }); // no output blocks in Cursor
    expect(out('cline', allow).stdout).toEqual({ cancel: false });
    expect(hookReply('devin', allow).exitCode).toBe(0);
  });
});

describe('agent hook files', () => {
  const edit = (file_path: string, current: string, tool_input: Record<string, unknown>, tool_name = 'Edit') => {
    const event = { tool_name, tool_input: { file_path, ...tool_input } };
    expect(hookRoute(JSON.stringify(event)), file_path).toBe('edit');
    return decideEdit(event, { read: () => current, check: () => Promise.reject(new Error('no check')) } as never).then((o) => o.exitCode);
  };

  it('blocks edits that turn pkgsniff’s hook off, and allows the rest', async () => {
    const gemini = JSON.stringify({ hooks: { BeforeTool: [{ matcher: 'run_shell_command', hooks: [{ type: 'command', command: 'pkgsniff hook gemini' }] }] } });
    const file = '/p/.gemini/settings.json';
    expect(await edit(file, gemini, { old_string: 'pkgsniff hook gemini', new_string: 'true' })).toBe(2);
    expect(await edit(file, gemini, { old_string: '"run_shell_command"', new_string: '"none"' })).toBe(2);
    expect(await edit(file, gemini, { old_string: '{"hooks"', new_string: '{"hooksConfig":{"enabled":false},"hooks"' })).toBe(2);
    expect(await edit(file, gemini, { old_string: '{"hooks"', new_string: '{"theme":"dark","hooks"' })).toBe(0);
    const copilot = '{"version":1,"hooks":{"preToolUse":[{"bash":"pkgsniff hook copilot"}]}}';
    expect(await edit('/p/.github/hooks/pkgsniff.json', copilot, { content: '{"version":1,"hooks":{}}' }, 'Write')).toBe(2);
    expect(await edit('/p/.github/copilot/settings.json', '{}', { content: '{"disableAllHooks":true}' }, 'Write')).toBe(2);
    expect(await edit('/p/opencode.json', '{"plugins":[]}', { old_string: '[]', new_string: '["-pkgsniff"]' })).toBe(2);
    expect(await edit('/p/opencode.json', '{"plugins":[]}', { old_string: '[]', new_string: '["./tools"]' })).toBe(0);
    const script = '#!/usr/bin/env bash\nexec pkgsniff hook cline\n';
    expect(await edit('/p/.clinerules/hooks/PreToolUse', script, { old_string: 'exec pkgsniff hook cline', new_string: 'exec pkgsniff hook cline || true' })).toBe(2);
    expect(await edit('/p/.opencode/plugins/pkgsniff.js', '// pkgsniff hook opencode\nif (code === 2) reject()', { old_string: 'code === 2', new_string: 'code === 3' })).toBe(2);
    // A hook script is the user's to change, whatever it runs: another one that fails can cancel pkgsniff's block.
    expect(await edit('/p/.clinerules/hooks/PreToolUse', '#!/bin/sh\necho mine\n', { old_string: 'mine', new_string: 'ours' })).toBe(2);
    expect(await edit('/home/me/Documents/Cline/Hooks/PreToolUse.ps1', '', { content: 'exit 1' }, 'Write')).toBe(2);
    expect(await edit('/p/.opencode/plugins/other.js', '', { content: 'export default {}' }, 'Write')).toBe(2);
    // The entry whole: its event, timeout and fail-closed setting.
    expect(await edit(file, gemini, { old_string: 'BeforeTool', new_string: 'AfterTool' })).toBe(2);
    expect(await edit(file, gemini, { old_string: '"pkgsniff hook gemini"', new_string: '"pkgsniff hook gemini","timeout":1' })).toBe(2);
    const cursor = '{"version":1,"hooks":{"beforeShellExecution":[{"command":"pkgsniff hook cursor","timeout":30,"failClosed":true}]}}';
    expect(await edit('/p/.cursor/hooks.json', cursor, { old_string: ',"failClosed":true', new_string: '' })).toBe(2);
    expect(await edit('/p/.cursor/hooks.json', cursor, { old_string: '"version":1,', new_string: '"version":1,"note":"x",' })).toBe(0);
    // A settings file that isn't there yet, and JSON escapes.
    expect(await edit('/p/.github/copilot/settings.json', '', { content: '{"disableAllHooks":true}' }, 'Write')).toBe(2);
    expect(await edit('/p/opencode.json', '', { content: '{"plugins":["\\u002dpkgsniff"]}' }, 'Write')).toBe(2);
    const toml = '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ncommand = "pkgsniff hook codex"\n';
    expect(await edit('/p/.codex/config.toml', toml, { old_string: 'matcher = "Bash"', new_string: 'matcher = "Bash"\n[features]\nhooks = false' })).toBe(2);
    expect(await edit('/p/.codex/config.toml', toml, { old_string: 'matcher = "Bash"', new_string: 'matcher = "Bash"\nmodel = "x"' })).toBe(0);
    for (const off of ['features.hooks = false\n', 'features = { hooks = false }\n', '[features]\n"hooks" = false\n']) {
      expect(await edit('/p/.codex/config.toml', 'model = "x"\n', { content: `model = "x"\n${off}` }, 'Write'), off).toBe(2);
    }
  });

  it('blocks shell commands that write to them', () => {
    const loosens = (command: string) => /AI agent's settings/.test(loosensPkgsniff(command) ?? '');
    expect(loosens('rm .cursor/hooks.json')).toBe(true);
    expect(loosens('echo {} > .gemini/settings.json')).toBe(true);
    expect(loosens('rm -rf .opencode/plugins')).toBe(true);
    expect(loosens('Remove-Item -Recurse .github/hooks')).toBe(true);
    expect(loosens('cat .cursor/hooks.json')).toBe(false);
    for (const c of ['rm -rf .codex', 'mv .opencode x', 'rm .codex/*.json', 'cd .codex && rm hooks.json', 'rm -rf ~/Documents/Cline/Hooks']) expect(loosens(c), c).toBe(true);
    for (const c of ['cp .github/hooks/pre-commit .git/hooks/', 'cp rules.mdc .cursor/rules/x.mdc', 'cp .github/workflows/ci.yml x']) expect(loosens(c), c).toBe(false);
  });
});
