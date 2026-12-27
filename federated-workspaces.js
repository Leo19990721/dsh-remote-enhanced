// Keep the native client contract of the local installation. A legacy directory
// is presentation data, never a real environment identifier for a write.
const legacyPrefix = 'dsh-legacy-workspace:';
export const legacyEnvironment = workspaceId => legacyPrefix + workspaceId;
export const isLegacyEnvironment = id => typeof id === 'string' && id.startsWith(legacyPrefix);

export function checkWorkspaceState(state) {
  const strings = a => Array.isArray(a) && a.every(id => typeof id === 'string' && id.length);
  const dates = row => typeof row.createdAt === 'string' && typeof row.updatedAt === 'string';
  if (!Array.isArray(state?.items) || !strings(state.archivedSessionIds) || !strings(state.pinnedSessionIds)
    || !state.items.every(w => typeof w?.workspaceId === 'string' && typeof w.title === 'string'
      && typeof w.path === 'string' && dates(w) && strings(w.sessionIds))) throw new Error('INVALID_WORKSPACE_BASELINE');
  if (state.environments === undefined) return;
  if (!Array.isArray(state.environments) || !state.environments.every(e => typeof e?.environmentId === 'string'
    && dates(e) && Array.isArray(e.resources) && e.resources.length && e.resources.every(r => r?.kind === 'dir' && typeof r.path === 'string'))) {
    throw new Error('INVALID_WORKSPACE_ENVIRONMENT');
  }
  const ids = new Set(state.environments.map(e => e.environmentId));
  if (state.items.some(w => !ids.has(w.defaultEnvironmentId))) throw new Error('MISSING_WORKSPACE_ENVIRONMENT');
}

export function mergeWorkspaces(values, modern) {
  const items = [], environments = [], archivedSessionIds = [], pinnedSessionIds = [];
  for (const state of values) {
    const byId = new Map(state.environments?.map(env => [env.environmentId, env]));
    for (const w of state.items) {
      if (!modern) {
        const { defaultEnvironmentId, ...legacy } = w;
        items.push(legacy);
      } else if (state.environments) {
        items.push(w);
        environments.push(byId.get(w.defaultEnvironmentId));
      } else {
        const environmentId = legacyEnvironment(w.workspaceId);
        items.push({ ...w, defaultEnvironmentId: environmentId });
        environments.push({ environmentId, resources: [{ kind: 'dir', path: w.path }], createdAt: w.createdAt, updatedAt: w.updatedAt });
      }
    }
    for (const id of state.archivedSessionIds) archivedSessionIds.push(id);
    for (const id of state.pinnedSessionIds) pinnedSessionIds.push(id);
  }
  return { items, ...(modern ? { environments } : {}), archivedSessionIds, pinnedSessionIds };
}
