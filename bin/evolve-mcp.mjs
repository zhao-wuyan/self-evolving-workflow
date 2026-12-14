#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const binDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(binDir, '..');
const localServer = join(repoRoot, 'dist', 'mcp-app-server.js');
const localNodeModules = join(repoRoot, 'node_modules', '@modelcontextprotocol', 'sdk');

function isSameDir(a, b) {
  const na = resolve(a).replace(/[\\/]+$/, '');
  const nb = resolve(b).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function resolveDefaultWorkspace() {
  if (process.env.EVOLVE_WORKSPACE?.trim()) return process.env.EVOLVE_WORKSPACE.trim();
  const cwd = process.cwd();
  // When launched from an installed plugin dir (e.g. ~/.gemini/config/plugins/self-evolving-workflow),
  // avoid locking the plugin directory as child CWD or treating the plugin bundle itself as a workspace.
  const launchedInsideInstalledPlugin = isSameDir(cwd, repoRoot)
    && existsSync(join(repoRoot, 'plugin.json'))
    && !existsSync(join(repoRoot, 'package.json'));
  return launchedInsideInstalledPlugin ? homedir() : cwd;
}

function resolveCliFallback() {
  const globalPrefix = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', shell: process.platform === 'win32' });
  if (globalPrefix.status === 0 && globalPrefix.stdout) {
    const candidate = join(globalPrefix.stdout.trim(), 'self-evolving-workflow', 'dist', 'workflow-cli.js');
    if (existsSync(candidate)) return { command: process.execPath, args: [candidate, 'kb', 'mcp'] };
  }
  return null;
}

async function main() {
  const workspace = resolveDefaultWorkspace();
  const childCwd = existsSync(workspace) ? workspace : homedir();
  const explicitCli = process.env.EVOLVE_CLI_ENTRY?.trim();
  if (explicitCli && existsSync(explicitCli)) {
    const child = spawn(process.execPath, [explicitCli, 'kb', 'mcp', '--root', workspace], {
      cwd: childCwd,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('exit', code => process.exit(code ?? 0));
    child.on('error', err => {
      process.stderr.write(`Failed to start Evolve MCP server: ${err.message}\n`);
      process.exit(1);
    });
    return;
  }
  if (existsSync(localServer) && existsSync(localNodeModules)) {
    const mod = await import(pathToFileURL(localServer).href);
    await mod.runMcpAppServer({ root: workspace });
    return;
  }

  const cliEntry = resolveCliFallback();
  if (cliEntry) {
    const child = spawn(cliEntry.command, [...cliEntry.args, '--root', workspace], {
      cwd: childCwd,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('exit', code => process.exit(code ?? 0));
    child.on('error', err => {
      process.stderr.write(`Failed to start Evolve MCP server: ${err.message}\n`);
      process.exit(1);
    });
    return;
  }

  const cmd = process.platform === 'win32' ? 'evolve.cmd' : 'evolve';
  const child = spawn(cmd, ['kb', 'mcp'], {
    cwd: childCwd,
    env: { ...process.env, EVOLVE_WORKSPACE: workspace },
    stdio: 'inherit',
    windowsHide: true,
    shell: process.platform === 'win32',
  });
  child.on('exit', code => process.exit(code ?? 0));
  child.on('error', err => {
    process.stderr.write(`Failed to start Evolve MCP server: ${err.message}\n`);
    process.exit(1);
  });
}

main().catch(err => {
  process.stderr.write(`Evolve MCP server error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
