/**
 * Cordis takes registration ownership and visibility from the calling context.
 * Keep each speaker's layer even when the user opts into a global layer: closing
 * the global switch must not interrupt a live speaker conversation.
 * @module dsh-xiaoai-bridge/exposure
 */
export const SCOPE_UNAVAILABLE_CODE = 'scope-registration-unavailable';
export const SCOPE_FAILED_CODE = 'scope-registration-failed';

function messageOf(err) {
  return String(err?.message ?? err).slice(0, 300);
}

/** The plugin and the Agent can each be unloaded before the other. */
export function createExposure({ ctx, getConfig, logger, diagnostics, tool, skill }) {
  const scopes = new Map();
  let closeGlobal = null;
  let seamMissing = false;
  let unavailableNoted = false;
  let disposed = false;

  function note(code, detail) {
    try {
      diagnostics?.note?.({ code, detail, level: 'warn' });
    } catch {
      // Diagnostics must not abort Agent setup.
    }
  }

  function release(dispose) {
    try {
      dispose();
    } catch (err) {
      logger?.warn?.(`dsh-xiaoai-bridge: unregistering the speak tool failed: ${messageOf(err)}`);
    }
  }

  // If the second registration fails, never leave a tool without its skill.
  function registerPair(tools, skills) {
    const removeTool = tools.register(tool());
    try {
      const removeSkill = skills.register(skill());
      return () => {
        release(removeSkill);
        release(removeTool);
      };
    } catch (err) {
      release(removeTool);
      throw err;
    }
  }

  function attach(agentCtx, agent) {
    if (disposed || !agentCtx || scopes.has(agentCtx)) return;
    try {
      // AgentLoop does not inject skills. Direct property access throws before
      // the registry can select its layer, even when the service is available.
      const tools = agentCtx.get('tools');
      const skills = agentCtx.get('skills');
      const missing = [typeof tools?.register !== 'function' && 'tools',
        typeof skills?.register !== 'function' && 'skills'].filter(Boolean);
      seamMissing = missing.length > 0;
      if (seamMissing) {
        if (!closeGlobal && !unavailableNoted) {
          unavailableNoted = true;
          const detail = `no ${missing.join('+')} in the agent scope`;
          logger?.warn?.(`dsh-xiaoai-bridge: cannot scope a registration: ${detail}`);
          note(SCOPE_UNAVAILABLE_CODE, detail);
        }
        return;
      }

      const dispose = agentCtx.effect(() => {
        const unregister = registerPair(tools, skills);
        return () => {
          if (scopes.delete(agentCtx)) unregister();
        };
      }, 'dsh-xiaoai-bridge: xiaoai_speak in one session scope');
      scopes.set(agentCtx, { dispose, sessionId: agent?.session?.id });
      unavailableNoted = false;
      logger?.info?.('dsh-xiaoai-bridge: xiaoai_speak registered in one speaker session scope');
    } catch (err) {
      note(SCOPE_FAILED_CODE, messageOf(err));
    }
  }

  function syncGlobal() {
    if (disposed) return;
    let wanted = false;
    try {
      wanted = getConfig()?.speakFromAnySession === true;
    } catch (err) {
      // An unreadable setting cannot authorize global access.
      logger?.warn?.(`dsh-xiaoai-bridge: cannot read speakFromAnySession: ${messageOf(err)}`);
    }
    if (wanted === Boolean(closeGlobal)) return;
    if (!wanted) {
      closeGlobal();
      closeGlobal = null;
      logger?.info?.('dsh-xiaoai-bridge: xiaoai_speak left the global registry');
      return;
    }
    try {
      // Unlike AgentLoop, this plugin explicitly injects both services.
      closeGlobal = registerPair(ctx.tools, ctx.skills);
      unavailableNoted = false;
      logger?.info?.('dsh-xiaoai-bridge: xiaoai_speak is registered for every session');
    } catch (err) {
      note(SCOPE_FAILED_CODE, messageOf(err));
    }
  }

  async function detach(sessionId) {
    for (const scope of scopes.values()) {
      if (scope.sessionId === sessionId) await scope.dispose();
    }
  }

  function dispose() {
    disposed = true;
    closeGlobal?.();
    closeGlobal = null;
    for (const scope of scopes.values()) release(scope.dispose);
  }

  function state() {
    const mode = closeGlobal ? 'global' : (seamMissing ? 'unavailable' : 'scoped');
    return { mode, scoped: scopes.size, scopeSeam: !seamMissing };
  }

  return { attach, detach, syncGlobal, dispose, state };
}
