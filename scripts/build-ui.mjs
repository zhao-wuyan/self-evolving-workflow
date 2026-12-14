import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import esbuild from 'esbuild';

const MAX_HTML_BYTES = 10 * 1024 * 1024;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outHtmlPath = resolve(repoRoot, 'dist', 'app-panel.html');

export const STYLE_FILES = [
  'ui/styles/base.css',
  'ui/styles/components.css',
  'ui/styles/widgets.css',
];

export const SCRIPT_FILES = [
  'ui/core/i18n.js',
  'ui/core/state.js',
  'ui/core/controls.js',
  'ui/core/capabilities.js',
  'ui/core/api.js',
  'ui/core/navigation.js',
  'ui/core/mermaid.js',
  'ui/core/markdown.js',
  'ui/core/charts.js',
  'ui/core/command-bar.js',
  'ui/core/activity.js',
  'ui/core/agent-launch.js',
  'ui/tabs/triage.js',
  'ui/tabs/kb.js',
  'ui/tabs/telemetry.js',
  'ui/tabs/sessions.js',
  'ui/tabs/codegraph.js',
  'ui/tabs/doctor.js',
  'ui/main.js',
];

function readNormalized(relPath) {
  return readFileSync(resolve(repoRoot, relPath), 'utf8').replace(/\r\n/g, '\n').trimEnd();
}

function compactCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .join('\n');
}

function escapeInlineScript(code) {
  return code.replace(/<\/script>/gi, '<\\/script>');
}

function escapeInlineStyle(css) {
  return css.replace(/<\/style>/gi, '<\\/style>');
}

function stripExternalFontImports(js) {
  return js.replace(/@import url\('https:\/\/fonts\.googleapis\.com\/[^']*'\);/gi, '');
}

async function buildHostBridgeBundle() {
  const result = await esbuild.build({
    entryPoints: [resolve(repoRoot, 'ui', 'core', 'host-bridge.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022', 'chrome110', 'edge110', 'firefox115', 'safari16'],
    minify: true,
    outfile: 'host-bridge.js',
    logLevel: 'silent',
  });
  const js = stripExternalFontImports(result.outputFiles.map(f => f.text).join('\n'));
  if (!js.trim()) {
    throw new Error('esbuild produced empty JS bundle for ui/core/host-bridge.ts');
  }
  return js;
}

async function buildUi() {
  const template = readNormalized('ui/template.html');
  if (!template.includes('/* @STYLES */') || !template.includes('/* @SCRIPTS */')) {
    throw new Error('ui/template.html must contain /* @STYLES */ and /* @SCRIPTS */ markers');
  }

  const [bridgeJs, innerMin] = await Promise.all([
    buildHostBridgeBundle(),
    (async () => {
      const combinedInner = SCRIPT_FILES.map(readNormalized).join('\n');
      const wrapped = `(() => {\n'use strict';\n${combinedInner}\n})();`;
      // Syntax-check unminified source first for clear diagnostics
      new vm.Script(wrapped, { filename: 'ui/workbench.js' });
      const res = await esbuild.transform(wrapped, {
        loader: 'js',
        minify: true,
        target: ['es2022', 'chrome110', 'edge110', 'firefox115', 'safari16'],
      });
      return res.code;
    })(),
  ]);

  const styles = STYLE_FILES.map(rel => compactCss(readNormalized(rel))).join('\n');
  const fullScript = `${bridgeJs}\n${innerMin}`;
  new vm.Script(fullScript, { filename: 'dist/app-panel.html' });

  const html = template
    .replace('/* @STYLES */', () => escapeInlineStyle(styles))
    .replace('/* @SCRIPTS */', () => escapeInlineScript(fullScript)) + '\n';

  const size = Buffer.byteLength(html, 'utf8');
  if (size >= MAX_HTML_BYTES) {
    throw new Error(`Compiled dist/app-panel.html exceeds 10 MiB limit (${size} bytes)`);
  }

  mkdirSync(dirname(outHtmlPath), { recursive: true });
  writeFileSync(outHtmlPath, html, 'utf8');
  console.error(`Built dist/app-panel.html (${(size / 1024).toFixed(1)} KiB from ${STYLE_FILES.length} CSS + ${SCRIPT_FILES.length + 1} JS/TS modules)`);
}

buildUi().catch(error => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
