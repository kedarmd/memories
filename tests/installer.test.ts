import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parse } from 'jsonc-parser';

const skills = ['memories-start', 'memories-save', 'memories-compact', 'memories-resume', 'memories-refresh'];

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'memories-installer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const codex = join(root, 'codex');
  const config = join(root, 'config');
  const opencode = join(config, 'opencode');
  const data = join(root, 'retained');
  const installRoot = join(root, "Memories user's checkout");
  const launcher = join(installRoot, 'bin/memories');
  const dependencies = resolve(import.meta.dirname, '../node_modules');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CODEX_HOME: codex,
    XDG_CONFIG_HOME: config,
  };

  function write(path: string, content: string, mode = 0o600) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    chmodSync(path, mode);
  }

  // Install from a relocatable checkout with paths containing spaces and apostrophes.
  for (const asset of ['src/install.ts', 'bin/memories', ...['cli.ts', 'mcp.ts', 'shared-core.ts', 'storage.ts', 'schema.ts', 'runtime-limits.ts', 'cli-input.ts', 'capture.ts', 'executor.ts', 'extraction.ts', 'retrieval-f4.ts', 'continuation.ts', 'line-framing.ts', 'knowledge-store.ts', 'knowledge-contracts.ts', 'knowledge-git.ts', 'knowledge-search.ts', 'knowledge-provider-input.ts'].map(name => 'src/' + name)]) {
    const source = resolve(import.meta.dirname, '..', asset);
    const destination = join(installRoot, asset);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
  for (const name of skills) write(join(installRoot, 'skills', name, 'SKILL.md'), name);
  symlinkSync(resolve(import.meta.dirname, '../drizzle'), join(installRoot, 'drizzle'), 'dir');
  write(join(installRoot, 'adapters/opencode-capture.ts'), 'const path = __MEMORIES_CAPTURE_PATH__; const data = __MEMORIES_CAPTURE_DATA_DIR__;');
  symlinkSync(dependencies, join(installRoot, 'node_modules'), 'dir');
  function run(...args: string[]) {
    const result = spawnSync(launcher, args, { env, encoding: 'utf8' });
    if (result.error) throw result.error;
    return result;
  }

  return { home, codex, opencode, data, launcher, installRoot, run, write };
}

test('installation previews, preserves user configuration and data, repeats, disables and uninstalls', t => {
  const { home, codex, opencode, data, launcher, run, write } = fixture(t);
  const codexConfig = join(codex, 'config.toml');
  const ocConfig = join(opencode, 'opencode.jsonc');
  const cli = join(home, '.local/bin/memories');
  const db = join(data, 'existing.sqlite');
  const codexUnrelated = '# my configuration\nmodel = "configured-model"\n';
  const ocUnrelated = '{\n  // Keep this comment\n  "mcp": { "my-tool": { "enabled": false }, },\n  "model": "configured-model",\n}\n';
  write(codexConfig, codexUnrelated, 0o640);
  write(ocConfig, ocUnrelated, 0o640);
  write(db, 'existing database sentinel');
  const preview = run('install', 'all', '--data-dir', data);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Preview only/);
  assert.equal(readFileSync(codexConfig, 'utf8'), codexUnrelated);
  assert.equal(readFileSync(ocConfig, 'utf8'), ocUnrelated);
  assert.equal(existsSync(cli), false);

  const applied = run('install', 'all', '--data-dir', data, '--apply');
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(readlinkSync(cli), launcher);
  assert.equal(JSON.parse(readFileSync(join(home, '.local/bin/memories-install.json'), 'utf8')).dataDir, data);
  assert.equal(statSync(codexConfig).mode & 0o777, 0o640);
  assert.equal(statSync(ocConfig).mode & 0o777, 0o640);
  assert.match(readFileSync(codexConfig, 'utf8'), /\[mcp_servers\.memories\]/);
  assert.match(readFileSync(ocConfig, 'utf8'), /Keep this comment/);
  assert.deepEqual(parse(readFileSync(ocConfig, 'utf8')).mcp.memories.command, [launcher, 'mcp', '--data-dir', data]);
  for (const directory of [codex, opencode]) {
    for (const name of skills) assert.ok(readFileSync(join(directory, 'skills', name, 'SKILL.md'), 'utf8').startsWith(name + '\n'));
  }
  assert.equal(existsSync(join(codex, 'hooks.json')), false);
  assert.equal(existsSync(join(opencode, 'plugins/memories-capture.ts')), false);

  const repeat = run('install', 'all', '--data-dir', data, '--apply');
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /Already in the requested state/);
  const disable = run('disable', 'all', '--data-dir', data, '--apply');
  assert.equal(disable.status, 0, disable.stderr);
  assert.equal(readFileSync(codexConfig, 'utf8'), codexUnrelated);
  assert.equal(parse(readFileSync(ocConfig, 'utf8')).mcp.memories, undefined);
  assert.deepEqual(parse(readFileSync(ocConfig, 'utf8')).mcp['my-tool'], { enabled: false });
  assert.equal(existsSync(cli), true);
  const uninstall = run('uninstall', '--data-dir', data, '--apply');
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.equal(existsSync(cli), false);
  assert.equal(readFileSync(db, 'utf8'), 'existing database sentinel');
});

test('capture installation and capture-only disable preserve unrelated hooks and keep manual MCP', t => {
  const { codex, opencode, run, write } = fixture(t);
  const hooks = join(codex, 'hooks.json');
  const plugin = join(opencode, 'plugins/memories-capture.ts');
  const prior = { hooks: [{ type: 'command', command: 'existing-handler' }] };
  write(hooks, JSON.stringify({ hooks: { SessionEnd: [prior], Stop: [prior] } }));
  assert.equal(run('install', 'all', '--capture').status, 0);
  assert.deepEqual(parse(readFileSync(hooks, 'utf8')).hooks.SessionEnd, [prior]);
  assert.equal(existsSync(plugin), false);
  const applied = run('install', 'all', '--capture', '--apply');
  assert.equal(applied.status, 0, applied.stderr);
  const after = parse(readFileSync(hooks, 'utf8')).hooks;
  assert.equal(after.Stop.length, 2);
  assert.match(after.Stop[1].hooks[0].command, /codex-stop/);
  assert.match(readFileSync(plugin, 'utf8'), /\/src\/capture\.ts/);
  assert.doesNotMatch(readFileSync(plugin, 'utf8'), /__MEMORIES_CAPTURE/);
  assert.match(run('install', 'all', '--capture', '--apply').stdout, /Already in the requested state/);
  const disable = run('disable', 'all', '--capture', '--apply');
  assert.equal(disable.status, 0, disable.stderr);
  assert.equal(existsSync(plugin), false);
  const finalHooks = parse(readFileSync(hooks, 'utf8')).hooks;
  assert.deepEqual(finalHooks, { SessionEnd: [prior], Stop: [prior] });
  assert.match(readFileSync(join(codex, 'config.toml'), 'utf8'), /mcp_servers\.memories/);
});

test('preflight refuses conflicting entries and symlinks before writing any integration', t => {
  const { home, codex, opencode, run, write } = fixture(t);
  const ocConfig = join(opencode, 'opencode.json');
  const conflict = '{"mcp":{"memories":{"type":"remote"}}}\n';
  write(ocConfig, conflict);
  const result = run('install', 'all', '--apply');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Conflicting MCP entry preserved/);
  assert.equal(readFileSync(ocConfig, 'utf8'), conflict);
  assert.equal(existsSync(join(codex, 'config.toml')), false);
  assert.equal(existsSync(join(home, '.local/bin/memories')), false);

  const config = join(codex, 'config.toml');
  mkdirSync(codex);
  symlinkSync(ocConfig, config);
  const symlink = run('install', 'codex', '--apply');
  assert.equal(symlink.status, 1);
  assert.match(symlink.stderr, /Expected a regular file/);
  assert.equal(readFileSync(ocConfig, 'utf8'), conflict);
});

test('a modified managed asset prevents disable without erasing user changes', t => {
  const { codex, run, write } = fixture(t);
  const result = run('install', 'codex', '--apply');
  assert.equal(result.status, 0, result.stderr);
  const skill = join(codex, 'skills/memories-save/SKILL.md');
  const modified = 'my revised skill';
  write(skill, modified);
  const disable = run('disable', 'codex', '--apply');
  assert.equal(disable.status, 1);
  assert.match(disable.stderr, /Conflicting file preserved/);
  assert.equal(readFileSync(skill, 'utf8'), modified);
  assert.match(readFileSync(join(codex, 'config.toml'), 'utf8'), /mcp_servers\.memories/);
});

test('Codex inline TOML tables and fake markers are preserved without exposing config values', t => {
  const { codex, data, launcher, run, write } = fixture(t);
  const config = join(codex, 'config.toml');
  const inline = 'mcp_servers = { unrelated = { command = "private-value" } }\n';
  write(config, inline);
  const conflict = run('install', 'codex', '--apply');
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Unable to safely edit TOML configuration/);
  assert.doesNotMatch(conflict.stderr, /private-value/);
  assert.equal(readFileSync(config, 'utf8'), inline);

  const marker = `note = \'\'\'\n# BEGIN MEMORIES MANAGED MCP\n[mcp_servers.memories]\ncommand = ${JSON.stringify(launcher)}\nargs = ${JSON.stringify(['mcp', '--data-dir', data])}\n# END MEMORIES MANAGED MCP\n\'\'\'\n`;
  write(config, marker);
  const disable = run('disable', 'codex', '--apply');
  assert.equal(disable.status, 1);
  assert.match(disable.stderr, /Conflicting managed MCP entry preserved/);
  assert.equal(readFileSync(config, 'utf8'), marker);
});

test('reinstall updates a verified managed skill after checkout content changes', t => {
  const { codex, installRoot, run, write } = fixture(t);
  const first = run('install', 'codex', '--apply');
  assert.equal(first.status, 0, first.stderr);
  write(join(installRoot, 'skills/memories-save/SKILL.md'), 'updated source');
  const repeat = run('install', 'codex', '--apply');
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(readFileSync(join(codex, 'skills/memories-save/SKILL.md'), 'utf8'), /^updated source/);
  rmSync(join(installRoot, 'skills'), { recursive: true });
  const disable = run('disable', 'codex', '--apply');
  assert.equal(disable.status, 0, disable.stderr);
  assert.equal(existsSync(join(codex, 'skills/memories-save/SKILL.md')), false);
});

test('removing managed JSON entries preserves comments adjacent to other entries', t => {
  const { codex, opencode, data, run, write } = fixture(t);
  const result = run('install', 'all', '--capture', '--data-dir', data, '--apply');
  assert.equal(result.status, 0, result.stderr);

  const ocConfig = join(opencode, 'opencode.json');
  const hooksConfig = join(codex, 'hooks.json');
  const mcp = JSON.stringify(parse(readFileSync(ocConfig, 'utf8')).mcp.memories);
  const hook = JSON.stringify(parse(readFileSync(hooksConfig, 'utf8')).hooks.Stop[0]);
  const otherHook = { hooks: [{ type: 'command', command: 'other-hook' }] };
  write(ocConfig, `{"mcp": {
    "memories": ${mcp} /* Our comment before separator */,
    // Keep other MCP comment
    "other": {"enabled": false}
  }}`);
  write(hooksConfig, `{"hooks": {"Stop": [
    ${JSON.stringify(otherHook)} /* Keep prior hook comment */,
    ${hook} /* Keep final comment */
  ]}}`);

  const disable = run('disable', 'all', '--data-dir', data, '--apply');
  assert.equal(disable.status, 0, disable.stderr);
  const ocAfter = readFileSync(ocConfig, 'utf8');
  const hooksAfter = readFileSync(hooksConfig, 'utf8');
  assert.match(ocAfter, /Our comment before separator/);
  assert.match(ocAfter, /Keep other MCP comment/);
  assert.match(hooksAfter, /Keep prior hook comment/);
  assert.match(hooksAfter, /Keep final comment/);
  assert.deepEqual(parse(ocAfter), { mcp: { other: { enabled: false } } });
  assert.deepEqual(parse(hooksAfter), { hooks: { Stop: [otherHook] } });
});

test('pre-existing exact integrations remain user-owned and installed commands share the selected root', t => {
  const { home, codex, opencode, data, launcher, installRoot, write } = fixture(t);
  const configHome = dirname(opencode);
  const cleanEnv = {
    PATH: process.env.PATH,
    HOME: home,
    CODEX_HOME: codex,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: join(home, 'xdg'),
  };
  const run = (...args: string[]) => spawnSync(launcher, args, { env: cleanEnv, encoding: 'utf8' });
  const cli = join(home, '.local/bin/memories');
  const codexConfig = join(codex, 'config.toml');
  const ocConfig = join(opencode, 'opencode.json');
  const hooks = join(codex, 'hooks.json');
  const mcpEntry = { type: 'local', command: [launcher, 'mcp', '--data-dir', data], enabled: true };
  const hookCommand = ['node', '--experimental-strip-types', join(installRoot, 'src/capture.ts'), 'codex-stop', data]
    .map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(' ');
  const hookEntry = { hooks: [{ type: 'command', command: hookCommand, timeout: 30 }] };

  write(ocConfig, JSON.stringify({ mcp: { memories: mcpEntry } }));
  write(codexConfig, '# Existing config\n');
  write(hooks, JSON.stringify({ hooks: { Stop: [hookEntry] } }));
  mkdirSync(dirname(cli), { recursive: true });
  symlinkSync(launcher, cli);

  const install = run('install', 'all', '--capture', '--data-dir', data, '--apply');
  assert.equal(install.status, 0, install.stderr);
  assert.equal(readlinkSync(cli), launcher);
  assert.deepEqual(parse(readFileSync(ocConfig, 'utf8')).mcp.memories, mcpEntry);
  assert.deepEqual(JSON.parse(readFileSync(hooks, 'utf8')).hooks.Stop[0], hookEntry);

  const project = { id: 'custom-root-project', name: 'Custom root test' };
  const registered = spawnSync(cli, ['register-project'], {
    input: JSON.stringify(project),
    env: cleanEnv,
    encoding: 'utf8',
  });
  assert.equal(registered.status, 0, registered.stderr);
  assert.ok(existsSync(join(data, 'memories.sqlite')));
  assert.equal(existsSync(join(home, '.local/share/memories/memories.sqlite')), false);

  const captureStage = spawnSync(cli, ['capture-stage'], {
    input: JSON.stringify({
      projectId: 'custom-root-project',
      taskId: 'missing-task',
      sessionId: 'native-session',
      sessionAgent: 'codex',
      workspace: installRoot,
      approved: true,
      summary: 'Bounded fixture check',
      details: '',
      coverage: { status: 'partial', notes: '' },
      sources: [],
    }),
    env: cleanEnv,
    encoding: 'utf8',
  });
  assert.equal(captureStage.status, 1);
  assert.match(captureStage.stderr, /scope|association/i);
  assert.equal(existsSync(join(data, 'capture-drafts')), false);

  const configuredMcp = parse(readFileSync(ocConfig, 'utf8')).mcp.memories;
  assert.deepEqual(configuredMcp.command, [launcher, 'mcp', '--data-dir', data]);

  const disable = run('disable', 'all', '--capture', '--apply');
  assert.equal(disable.status, 0, disable.stderr);
  assert.deepEqual(parse(readFileSync(ocConfig, 'utf8')).mcp.memories, mcpEntry);
  assert.deepEqual(JSON.parse(readFileSync(hooks, 'utf8')).hooks.Stop[0], hookEntry);

  const uninstall = run('uninstall', '--apply');
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.deepEqual(parse(readFileSync(ocConfig, 'utf8')).mcp.memories, mcpEntry);
  assert.deepEqual(JSON.parse(readFileSync(hooks, 'utf8')).hooks.Stop[0], hookEntry);
  assert.ok(existsSync(join(data, 'memories.sqlite')));
});
