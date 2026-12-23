/** Credential values are borrowed for one operation, never retained by the plugin. */
import { randomUUID } from 'node:crypto';
import { credentialText } from './process.js';

/** The live, sanitized config supplies reference names, not secret values. */
export function createBridgeCredentials(ctx, configNow, credentialRefFor = (name) => name) {
  let released = false;
  const apiName = () => configNow().apiServerTokenCredential;
  const voiceName = () => configNow().doubaoAccessKeyCredential;

  async function read(nameOf) {
    if (released) return null;
    const name = nameOf();
    try {
      const ref = await credentialRefFor(name);
      const value = credentialText(await ctx.credentials.resolve(ref));
      return !released && name === nameOf() ? value : null;
    } catch {
      // A provider exception may include a secret, even on a read.
      ctx.logger?.warn?.('dsh-xiaoai-bridge: credential lookup failed');
      return null;
    }
  }

  /** Only called inside the supervisor's serialized launch, never by HTTP. */
  async function ensureToken() {
    const unavailable = new Error('bridge API credential unavailable');
    if (released) throw unavailable;
    const name = apiName();
    try {
      const ref = await credentialRefFor(name);
      let resolved = await ctx.credentials.resolve(ref);
      if (resolved === undefined) {
        // Undefined is the host's only empty result. Never turn a failed read,
        // an unreadable configured value or a settings change into a rotation.
        if (released || name !== apiName()) throw unavailable;
        const state = await ctx.credentials.describe(ref);
        if (state?.configured !== false || state.writable !== true || released || name !== apiName()) throw unavailable;
        await ctx.credentials.set(ref, randomUUID().replace(/-/g, ''));
        if (released || name !== apiName()) throw unavailable;
        // The callback must be able to read the same value as the new child.
        resolved = await ctx.credentials.resolve(ref);
      }
      const token = credentialText(resolved);
      if (!token || released || name !== apiName()) throw unavailable;
      return token;
    } catch {
      throw unavailable;
    }
  }

  async function configured(name) {
    try {
      return (await ctx.credentials.describe(await credentialRefFor(name)))?.configured === true;
    } catch {
      return false;
    }
  }

  /** Return only the metadata the settings card can display. */
  async function describeDoubaoKey() {
    const name = voiceName();
    try {
      const info = await ctx.credentials.describe(await credentialRefFor(name));
      return {
        ok: true,
        credential: {
          ref: name,
          configured: info.configured === true,
          writable: info.writable === true,
          source: typeof info.source === 'string' ? info.source : undefined,
        },
      };
    } catch {
      ctx.logger?.warn?.('dsh-xiaoai-bridge: could not read the Doubao credential state');
      return { ok: false, error: 'credential lookup failed' };
    }
  }

  async function updateDoubaoKey(token) {
    const state = await describeDoubaoKey();
    if (!state.ok) return state;
    if (!state.credential.writable) return { ok: false, error: 'credential is read-only' };
    const name = state.credential.ref;
    try {
      const ref = await credentialRefFor(name);
      if (released || name !== voiceName()) return { ok: false, error: 'credential reference changed' };
      if (token === null) await ctx.credentials.unset(ref);
      else await ctx.credentials.set(ref, token);
    } catch {
      ctx.logger?.warn?.('dsh-xiaoai-bridge: could not update the Doubao credential');
      return { ok: false, error: 'credential write failed' };
    }
    return describeDoubaoKey();
  }

  return {
    ensureToken,
    currentToken: () => read(apiName),
    currentDoubaoKey: () => read(voiceName),
    tokenConfigured: () => configured(apiName()),
    doubaoKeyConfigured: () => configured(voiceName()),
    describeDoubaoKey,
    async writeDoubaoKey(value) {
      const token = typeof value === 'string' ? value.trim() : '';
      if (!token) return { ok: false, error: 'empty credential value' };
      return updateDoubaoKey(token);
    },
    clearDoubaoKey: () => updateDoubaoKey(null),
    dispose() { released = true; },
  };
}
