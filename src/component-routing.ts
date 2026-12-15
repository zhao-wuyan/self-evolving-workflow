import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { InputError, stripBom } from './common.js';

interface ComponentRoute {
  root: string;
  context: string;
  guards: Array<{ path: string; sha256: string }>;
}

// 路由是人工核验后的显式声明，不执行依赖清单，也不自动遍历相邻仓库。
export function componentRoutes(root: string) {
  const configPath = join(root, '.evolve', 'config.json');
  if (!existsSync(configPath)) return [];
  let config: { components?: Record<string, ComponentRoute> };
  try {
    config = JSON.parse(stripBom(readFileSync(configPath, 'utf8')));
  } catch {
    throw new InputError('Cannot read component routes from .evolve/config.json');
  }
  if (config?.components === undefined) return [];
  if (!config.components || typeof config.components !== 'object' || Array.isArray(config.components)) {
    throw new InputError('components must be an object keyed by component name');
  }
  return Object.entries(config.components).map(([name, route]) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) || !route || typeof route.root !== 'string' ||
        !route.root.trim() || typeof route.context !== 'string' || !route.context.trim() ||
        !Array.isArray(route.guards) || !route.guards.length) {
      throw new InputError(`Invalid component route: ${name}; root, context and guards are required`);
    }
    const resolvedRoot = realpathSync(root);
    const unresolvedRoot = resolve(root);
    let reason: string | undefined;
    for (const guard of route.guards) {
      if (!guard || typeof guard.path !== 'string' || !guard.path.trim() || typeof guard.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(guard.sha256)) {
        throw new InputError(`Invalid component guard: ${name}`);
      }
      const path = resolve(root, guard.path);
      const lexical = relative(unresolvedRoot, path);
      if (isAbsolute(lexical) || lexical === '..' || lexical.startsWith('..' + sep)) {
        throw new InputError('Component guards must be regular files inside the host project');
      }
      if (!existsSync(path)) {
        reason = 'Dependency evidence changed or missing; reverify the route';
        continue;
      }
      const location = relative(resolvedRoot, realpathSync(path));
      if (isAbsolute(location) || location === '..' || location.startsWith('..' + sep) || !statSync(path).isFile()) {
        throw new InputError('Component guards must be regular files inside the host project');
      }
      if (createHash('sha256').update(readFileSync(path)).digest('hex') !== guard.sha256) {
        reason = 'Dependency evidence changed or missing; reverify the route';
      }
    }
    const target = resolve(root, route.root);
    const available = existsSync(target) && statSync(target).isDirectory();
    if (!available) reason = 'Component root is unavailable';
    return { name, root: available ? realpathSync(target) : target, context: route.context, ready: !reason, ...(reason ? { reason } : {}) };
  });
}

export function resolveComponentRoute(root: string, name: string, context: string | undefined): string {
  const route = componentRoutes(root).find(item => item.name === name);
  if (!route) throw new InputError(`Unknown component: ${name}. Run evolve code roots to inspect configured routes`);
  if (!context || context !== route.context) {
    throw new InputError(`Component ${name} requires --component-context ${route.context}; verify the task environment first`);
  }
  if (!route.ready) throw new InputError(`${name}: ${route.reason}`);
  return realpathSync(route.root);
}
