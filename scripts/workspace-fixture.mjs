import { realpathSync } from 'node:fs';

/** Host entities have no path. Session ownership survives resource changes. */
export function workspaceRegistry(entries = [], archivedSessionIds = []) {
  const environments = new Map();
  const owners = new Map();
  const attached = [];
  const rows = entries.map(([id, title, ...paths]) => {
    const defaultEnvironmentId = `env-${id}`;
    environments.set(defaultEnvironmentId, {
      id: defaultEnvironmentId, resources: paths.map((path) => ({ kind: 'dir', path })),
    });
    const workspace = {
      id, title, defaultEnvironmentId,
      async attachSession(sessionId) {
        if (owners.has(sessionId) && owners.get(sessionId) !== workspace) throw new Error('already owned');
        owners.set(sessionId, workspace);
        attached.push({ id, sessionId });
      },
    };
    return workspace;
  });
  return {
    attached, owners, archivedSessionIds,
    list: () => rows.slice(),
    get: (id) => rows.find((row) => row.id === id),
    resolveBySession: (id) => owners.get(id),
    environments: {
      get: (id) => environments.get(id),
      mainDirectory: (id) => environments.get(id).resources[0].path,
      async setResources(id, resources) { environments.get(id).resources = resources; },
    },
    async findByMainDirectory(path) {
      const canonical = realpathSync(path);
      return rows.filter((row) => this.environments.mainDirectory(row.defaultEnvironmentId) === canonical);
    },
    async resolveByPath(path) { return (await this.findByMainDirectory(path))[0]; },
  };
}
