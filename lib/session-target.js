/** Workspace identity, the initial cwd and durable Session ownership are independent. */
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export function validateTarget(config) {
  const fields = [config.sessionWorkspaceId, config.sessionDirectory, config.sessionCwd];
  if (fields.some((field) => field !== undefined && typeof field !== 'string')) {
    throw new Error('Invalid session target; select a workspace or directory');
  }
  if (fields.filter((field) => field?.trim()).length > 1) {
    throw new Error('Choose only one of sessionWorkspaceId, sessionDirectory and sessionCwd');
  }
  if (config.sessionDirectory && !absolute(config.sessionDirectory.trim())) {
    throw new Error('sessionDirectory must be an absolute path on the host');
  }
}

function absolute(path) {
  // On Windows a root-relative path still depends on the host process drive.
  return isAbsolute(path) && (process.platform !== 'win32' || /^(?:[a-z]:|[\\/]{2})/i.test(path));
}

function mainDirectory(registry, workspace) {
  return registry.environments.mainDirectory(workspace.defaultEnvironmentId);
}

export function workspaceSnapshot(ctx) {
  try {
    const registry = ctx.get('workspaceRegistry');
    const workspaces = registry.list().map((row) => ({
      id: row.id, title: row.title, path: mainDirectory(registry, row),
    }));
    return { workspaces, workspaceRegistryReady: true };
  } catch {
    return { workspaces: [], workspaceRegistryReady: false };
  }
}

/** Resolve only on creation. Never infer the owner of a restored conversation. */
export async function newSessionTarget(registry, config) {
  validateTarget(config);
  const id = config.sessionWorkspaceId?.trim();
  const legacy = config.sessionCwd?.trim();
  let cwd = config.sessionDirectory?.trim();
  let workspace;
  if (legacy) {
    if (!absolute(legacy)) throw new Error('sessionCwd must be an absolute path');
    const matches = await registry.findByMainDirectory(legacy);
    if (matches.length > 1) throw new Error('Multiple workspaces use sessionCwd; select one by ID');
    workspace = matches[0];
    cwd = legacy;
  } else if (!cwd) {
    workspace = id ? registry.get(id) : registry.list()[0];
    if (!workspace) throw new Error(id ? 'Selected workspace no longer exists' : 'No default workspace');
  }
  if (workspace) cwd = mainDirectory(registry, workspace);
  if (!absolute(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('Session directory unavailable');
  return { cwd, workspaceId: workspace?.id };
}

/** No first turn until the intended ownership has been confirmed. */
export async function attachNewSession(registry, sessionId, { cwd, workspaceId }) {
  const owner = registry.resolveBySession(sessionId);
  if (owner && owner.id !== workspaceId) throw new Error('Unexpected session owner');
  if (!workspaceId) return;
  const workspace = registry.get(workspaceId);
  if (!workspace || mainDirectory(registry, workspace) !== cwd) throw new Error('Workspace changed during creation');
  if (!owner) await workspace.attachSession(sessionId);
  if (registry.resolveBySession(sessionId)?.id !== workspaceId || mainDirectory(registry, workspace) !== cwd) {
    throw new Error('Workspace changed during attachment');
  }
}
