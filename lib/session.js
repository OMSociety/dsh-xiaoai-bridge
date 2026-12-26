/**
 * Device-to-session bridge.
 *
 * Each speaker owns exactly one DSH session. An utterance arriving from the
 * bridge is delivered into that session as a user message, which is what makes
 * the conversation show up in the GUI and gives the agent its context.
 *
 * Two host contracts are load-bearing here and both are easy to get silently
 * wrong:
 *
 * 1. The message source kind must be produced-owned. Session format v4 rejects
 *    the bare literal `plugin` on the persistence read path, so a session built
 *    with `{kind: 'plugin'}` appends fine, renders fine, and then fails every
 *    later resume with `SessionFormatError`. `SOURCE_KIND` is therefore a
 *    namespaced literal, not a generic one.
 * 2. Delivery uses `agent.followup(message)`, not `agent.inject(message)`.
 *    `inject` is a silent queue with no wakeup: the message would sit in the
 *    inbox of an idle agent forever.
 *
 * The message factory is resolved lazily because `@deepseek-ai/dsh-llm` is
 * host-provided: a statically failed import would abort plugin activation on a
 * host build that does not expose it, so failure degrades to a hand-built
 * message of the same runtime shape.
 * @module dsh-xiaoai-bridge/session
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { aborted } from 'node:util';
import { attachNewSession, newSessionTarget } from './session-target.js';

/** Producer-owned source kind stamped on every message this plugin injects. */
export const SOURCE_KIND = 'plugin:dsh-xiaoai-bridge';

/** Prefix DSH uses for session ids; kept so plugin sessions look identical to UI sessions. */
const SESSION_ID_PREFIX = 'session-';

/** Both store versions can carry a resumable ID. Only the host knows whether it still exists. */
const DEVICE_STORE_VERSION = 2;

/** Fallback key when a device reports neither host nor name. */
const DEFAULT_DEVICE_KEY = 'default';

/** Resolved lazily: `undefined` = not tried yet, `null` = unavailable on this host. */
let messageFactory;
let messageFactoryResolved = false;

/**
 * Resolve the host's user-message constructor once.
 * @returns {Promise<Function|null>} `createUserMessage`, or null when unavailable
 */
async function resolveMessageFactory() {
  if (messageFactoryResolved) return messageFactory;
  messageFactoryResolved = true;
  try {
    const mod = await import('@deepseek-ai/dsh-llm');
    messageFactory = typeof mod?.createUserMessage === 'function' ? mod.createUserMessage : null;
  } catch {
    messageFactory = null;
  }
  return messageFactory;
}

/**
 * Build the user message for one utterance.
 *
 * Content is always the block array form: the host's `createUserMessage` does no
 * runtime validation, and a bare string only fails much later, inside the
 * session append.
 * @param {string} text utterance text
 * @returns {Promise<object>} a user message ready for `agent.followup`
 */
async function buildUserMessage(text) {
  const create = await resolveMessageFactory();
  if (create) return create({ content: [{ type: 'text', text }], source: { kind: SOURCE_KIND } });
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND },
  };
}

/** @param {unknown} err @returns {string} a bounded message string */
function messageOf(err) {
  return String(err?.message ?? err).slice(0, 300);
}

// The host owns prompt variables. The optional installer only provides model-switch notices.
let modelInstaller;
function resolveModelInstaller() {
  return modelInstaller ??= import('@deepseek-ai/dsh-agent').then((mod) => mod.installModelSelection, () => null);
}

/**
 * Read the host's current default model selection.
 * @param {object} ctx plugin context
 * @returns {{provider: string, model: string}|null} a usable selection
 */
export function currentSelection(ctx) {
  try {
    const current = ctx.get?.('agentDefaultModel')?.currentSelection?.();
    if (current && typeof current.provider === 'string' && typeof current.model === 'string') {
      return { ...current };
    }
  } catch {
    // A host without the service simply has no default to copy.
  }
  return null;
}

/** Normalize a device host into a stable store key. */
function normalizeKey(host) {
  const raw = String(host ?? '').trim();
  return raw.length > 0 ? raw : DEFAULT_DEVICE_KEY;
}

/**
 * One-line reason out of a preset registry's `broken` marker.
 *
 * The registry reports a failed declaration either as a plain string or as an
 * object with one of a few reason fields, and a diagnostic reader wants the
 * reason rather than the shape.
 * @param {unknown} broken the `broken` field from `agentPresets.resolve`
 * @returns {string} a human-readable reason, or a placeholder
 */
function describeBroken(broken) {
  if (broken === null || broken === undefined) return 'no reason reported';
  if (typeof broken === 'string') return broken.length > 0 ? broken : 'no reason reported';
  const reason = broken.message ?? broken.reason ?? broken.error;
  return reason === undefined || reason === null || reason === '' ? 'no reason reported' : String(reason);
}

/**
 * Create the device/session bridge.
 *
 * @param {object} options
 * @param {object} options.ctx plugin context (host plane)
 * @param {() => object} options.getConfig live settings projection
 * @param {string} options.dataDir plugin data directory
 * @param {object} [options.logger] host logger
 * @param {(agentCtx: object, agent?: object) => void} [options.onAgentScope] called with the own
 *   context of every agent this bridge creates or reuses — the one context whose registry layer
 *   belongs to that speaker conversation (see lib/exposure.js). No other session is ever passed.
 * @param {Function} [options.onUtterance] open the voice turn synchronously with inbox acceptance
 * @param {Function} [options.onStop] stop session-scoped playback and registrations
 * @param {object} [options.diagnostics] diagnostic sink (see lib/diagnostics.js); a preset that
 *   cannot be opened is reported through it instead of failing the utterance.
 */
export function createSessionBridge({ ctx, getConfig, dataDir, logger, onAgentScope, onUtterance, onStop, diagnostics }) {
  const storePath = join(dataDir, 'devices.json');
  /** @type {Map<string, object>} device records keyed by host */
  const records = new Map();
  // Track ownership from factory entry, not publication. A borrowed agents.get()
  // result never enters this map. Retirement takes the promise exactly once.
  const handles = new Map();
  const retiring = new Map();
  const stopping = new Map();
  // One device can have multiple deliveries sharing the same Agent acquisition.
  const pending = new Map();
  // Invalidate the route without rewriting a device store on a Host notification.
  const deletedBindings = new WeakSet();
  let loaded = false;
  let saveTimer = null;
  const lifetime = new AbortController();
  let storeError;
  let closing;
  /** Last preset resolution, as reported by `/health`; null when nothing is configured. */
  let presetState = null;
  // The preset belongs to an Agent scope. A resumed Agent can reuse the
  // session id, but it has a new context and needs a new binding.
  const presetBound = new WeakSet();

  /**
   * Report a condition the speaker works around through the diagnostic sink.
   *
   * Level `warn` on purpose: a preset that fell back and a conversation the user
   * archived both change how the speaker answers without stopping it, and the
   * sink folds a repeated code plus detail into one entry with a count.
   * @param {string} code a declared diagnostic code
   * @param {string} detail what happened, in English (the sink truncates it)
   */
  function noteWarn(code, detail) {
    try {
      diagnostics?.note?.({ code, detail, level: 'warn' });
    } catch {
      // Diagnostics are never worth failing a delivery over.
    }
  }

  function load() {
    if (loaded) return;
    loaded = true;
    if (!existsSync(storePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(storePath, 'utf8'));
      const version = parsed?.version ?? 1;
      if (![1, DEVICE_STORE_VERSION].includes(version) || !Array.isArray(parsed?.devices)) {
        throw new Error('Unsupported device store');
      }
      for (const entry of parsed.devices) {
        if (typeof entry?.key !== 'string' || !entry.key || records.has(entry.key)
          || (entry.sessionId != null && typeof entry.sessionId !== 'string')) {
          throw new Error('Invalid or duplicate device binding');
        }
        records.set(entry.key, {
          key: entry.key,
          host: typeof entry.host === 'string' ? entry.host : '',
          name: typeof entry.name === 'string' ? entry.name : '',
          sessionId: entry.sessionId || null,
          utterances: Number.isFinite(entry.utterances) ? entry.utterances : 0,
          createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now(),
          updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
          titleLabel: typeof entry.titleLabel === 'string' ? entry.titleLabel : '',
        });
      }
    } catch (err) {
      records.clear();
      storeError = err;
      logger?.warn?.(`dsh-xiaoai-bridge: device store unavailable: ${messageOf(err)}`);
    }
  }

  /** Write the device store atomically so a crash cannot leave a half-written file. */
  function persist() {
    try {
      mkdirSync(dataDir, { recursive: true });
      const payload = JSON.stringify({
        version: DEVICE_STORE_VERSION,
        devices: [...records.values()].sort((a, b) => a.key.localeCompare(b.key)),
      }, null, 2);
      const tmp = `${storePath}.tmp`;
      writeFileSync(tmp, `${payload}\n`, 'utf8');
      renameSync(tmp, storePath);
    } catch (err) {
      logger?.warn?.(`dsh-xiaoai-bridge: device store write failed: ${messageOf(err)}`);
    }
  }

  function schedulePersist() {
    if (saveTimer !== null) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persist();
    }, 300);
    if (typeof saveTimer.unref === 'function') saveTimer.unref();
  }

  /** @returns {object[]} a detached copy of the device records */
  function list() {
    load();
    return [...records.values()].map((record) => {
      if (deletedBindings.has(record)) return { ...record, sessionId: null, workspaceId: null };
      // Membership is a live projection, never a second persisted source of truth.
      try {
        const registry = ctx.get('workspaceRegistry');
        if (registry && record.sessionId) {
          return { ...record, workspaceId: registry.resolveBySession(record.sessionId)?.id ?? null };
        }
      } catch { /* During registry startup ownership is unknown, not ungrouped. */ }
      return { ...record };
    });
  }

  function acquire(sessionId, start) {
    if (handles.has(sessionId) || retiring.has(sessionId) || stopping.has(sessionId)) {
      throw new Error('Session is busy');
    }
    const opening = Promise.resolve().then(start).catch(err => {
      if (handles.get(sessionId) === opening) handles.delete(sessionId);
      throw err;
    });
    handles.set(sessionId, opening);
    return opening;
  }

  function retire(sessionId) {
    const opening = handles.get(sessionId);
    if (!opening) return retiring.get(sessionId);
    handles.delete(sessionId);
    // A rejected factory owns its rollback. A returned handle, however late,
    // belongs to us and its close error must reach every waiting listener.
    const closing = opening.then(handle => handle.dispose(), () => {}).catch(err => {
      logger?.warn?.(`dsh-xiaoai-bridge: session dispose failed: ${messageOf(err)}`);
      throw err;
    }).finally(() => retiring.delete(sessionId));
    retiring.set(sessionId, closing);
    return closing;
  }

  async function settle(tasks) {
    const results = await Promise.allSettled(tasks);
    const errors = results.filter(row => row.status === 'rejected').map(row => row.reason);
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Speaker session cleanup failed');
  }

  /** @param {Iterable<string | null>} sessionIds null selects new devices during teardown only. */
  function stop(sessionIds) {
    const ids = new Set(sessionIds);
    const tasks = new Set();
    for (const id of ids) {
      if (stopping.has(id)) tasks.add(stopping.get(id));
    }
    const fresh = [...ids].filter(id => !stopping.has(id));
    if (!fresh.length) return settle(tasks);
    // Keep admission closed for the whole batch, including slower siblings.
    const batch = Promise.resolve().then(() => settle(tasks)).finally(() => {
      for (const id of fresh) stopping.delete(id);
    });
    for (const id of fresh) stopping.set(id, batch);
    for (const work of pending.values()) {
      if (!ids.has(work.sessionId)) continue;
      work.controller.abort();
      for (const delivery of work.deliveries) tasks.add(delivery);
    }
    for (const id of fresh) {
      tasks.add(retire(id));
      if (id && onStop) {
        try { tasks.add(onStop(id)); } catch (err) { tasks.add(Promise.reject(err)); }
      }
    }
    return batch;
  }

  /** @param {readonly string[]} sessionIds only the subset confirmed gone by the registry */
  function deleted(sessionIds) {
    if (lifetime.signal.aborted) return closing;
    load();
    const gone = new Set(sessionIds);
    for (const record of records.values()) {
      if (gone.has(record.sessionId)) deletedBindings.add(record);
    }
    // An ASR request may have arrived after stop but before deletion committed.
    return stop(gone);
  }

  /** Name the session after its device; purely cosmetic, so failures are dropped. */
  function renameSession(agent, record) {
    try {
      const titles = ctx.get?.('sessionTitle');
      if (!titles || typeof titles.rename !== 'function' || !agent?.session) return;
      const label = record.name || record.host || '小爱音箱';
      const out = titles.rename(agent.session, label);
      if (out && typeof out.catch === 'function') out.catch(() => {});
    } catch {
      // Titles are cosmetic; a host without the service must not break delivery.
    }
  }

  /**
   * Apply the device label as the session title, once per label.
   *
   * The name usually arrives one utterance *after* the session was created (the
   * bridge only learns it from the plugin's environment), so renaming only at
   * creation time leaves every existing session labelled with its bare IP. The
   * stored label keeps this from appending a title event on every utterance.
   * @param {object} agent the live agent
   * @param {object} record its device record
   */
  function applyTitle(agent, record) {
    const label = record.name || record.host || '小爱音箱';
    if (record.titleLabel === label) return;
    record.titleLabel = label;
    record.updatedAt = Date.now();
    schedulePersist();
    renameSession(agent, record);
  }

  /**
   * Point the exposure hook at one agent.
   *
   * Also called for already-published agents, whose preset must not be remounted.
   * @param {object} agentCtx the agent's own context
   * @param {object} [agent] the live agent
   */
  function announce(agentCtx, agent) {
    if (typeof onAgentScope !== 'function') return;
    try {
      onAgentScope(agentCtx, agent);
    } catch (err) {
      logger?.warn?.(`dsh-xiaoai-bridge: agent scope hook failed: ${messageOf(err)}`);
    }
  }

  /**
   * Resolve metadata for a new session. The host retains its revision during mount.
   */
  async function openPreset() {
    const want = String(getConfig()?.agentPreset ?? '').trim();
    if (want.length === 0) {
      presetState = null;
      return null;
    }
    const registry = ctx.get?.('agentPresets');
    if (!registry || typeof registry.resolve !== 'function') {
      presetState = { configured: want, resolved: null, reason: 'no-registry' };
      return null;
    }
    let preset;
    try {
      preset = await registry.resolve(want);
    } catch (err) {
      presetState = { configured: want, resolved: null, reason: 'missing' };
      noteWarn('agent-preset-missing', `"${want}" is not installed, so this session uses the host default preset: ${messageOf(err)}`);
      return null;
    }
    if (!preset || preset.broken) {
      presetState = { configured: want, resolved: null, reason: 'broken' };
      noteWarn('agent-preset-broken', `"${want}" is declared but cannot be activated, so this session uses the host default preset: ${describeBroken(preset?.broken)}`);
      return null;
    }
    presetState = { configured: want, resolved: preset.id, reason: null };
    return preset.id;
  }

  /**
   * Bind one agent context to the preset.
   *
   * `mount` retains the revision and binds it to the agent's own scope, so the
   * preset's plugins — persona, tools, prompt sections — belong to that
   * conversation. Reusing a live Agent preserves its current generation.
   * @param {object} agentCtx the agent's own context
   * @param {string} id selected preset
   */
  async function bindPreset(agentCtx, id) {
    if (!id || presetBound.has(agentCtx)) return;
    try {
      await ctx.get('agentPresets').mount(agentCtx, id);
      presetBound.add(agentCtx);
    } catch (err) {
      noteWarn('agent-preset-mount-failed', `could not bind preset "${id}": ${messageOf(err)}`);
    }
  }

  async function factoryOptions(preset, signal, restoring = false) {
    const selection = currentSelection(ctx);
    // Aborting writer acquisition can reject before a late writer closes.
    // Let it settle; setup checks cancellation before publishing the Agent.
    const options = {};
    if (selection) options.agentOptions = selection;
    else logger?.warn?.('dsh-xiaoai-bridge: no default model selection on this host; the first turn may fail');
    const install = selection && await resolveModelInstaller();
    if (restoring || preset || install || onAgentScope) {
      options.setup = async (agentCtx, agent) => {
        signal.throwIfAborted();
        // A recorded selection includes user changes after the session header was written.
        const recorded = restoring && ctx.get('agentPresets')?.presetForSession(agent.session);
        const id = recorded || (restoring ? await openPreset() : preset);
        signal.throwIfAborted();
        if (id) await bindPreset(agentCtx, id);
        if (recorded) presetState = { configured: getConfig().agentPreset, resolved: recorded, reason: null };
        signal.throwIfAborted();
        if (install) install(agentCtx);
        announce(agentCtx, agent);
      };
    }
    return options;
  }

  async function restore(agents, sessionId, signal) {
    const live = agents.get(sessionId);
    if (live) return live;
    await retire(sessionId);
    signal.throwIfAborted();
    const options = await factoryOptions(null, signal, true);
    signal.throwIfAborted();
    try {
      const handle = await acquire(sessionId, () => {
        signal.throwIfAborted();
        return agents.resume({ resumeSessionId: sessionId, ...options });
      });
      return handle.agent;
    } catch (err) {
      signal.throwIfAborted();
      if (err?.name === 'SessionPersistenceNotFoundError' && err.sessionId === sessionId) return null;
      if (!lifetime.signal.aborted) noteWarn('session-resume-failed', `Keeping binding for ${sessionId}`);
      throw err;
    }
  }

  async function createConversation(agents, registry, record, archived, work) {
    const { signal } = work.controller;
    signal.throwIfAborted();
    const target = await newSessionTarget(registry, getConfig());
    signal.throwIfAborted();
    const preset = await openPreset();
    const options = await factoryOptions(preset, signal);
    signal.throwIfAborted();
    const sessionId = SESSION_ID_PREFIX + randomUUID();
    work.sessionId = sessionId;
    const meta = { cwd: target.cwd };
    if (preset) meta.agentPreset = preset;
    const handle = await acquire(sessionId, () => {
      signal.throwIfAborted();
      return agents.create({ sessionId, meta, ...options });
    });
    try {
      signal.throwIfAborted();
      // Archive holds the registry write queue while awaiting stop. Its queued
      // attachment cannot be cancelled, but must never block closing the writer.
      await Promise.race([attachNewSession(registry, sessionId, target), aborted(signal, work)]);
      signal.throwIfAborted();
    } catch (err) {
      await retire(sessionId);
      throw err;
    }
    const previous = record.sessionId;
    deletedBindings.delete(record);
    record.sessionId = sessionId;
    record.titleLabel = '';
    record.updatedAt = Date.now();
    schedulePersist();
    if (archived) noteWarn('session-archived-rebound', `session ${previous} is archived; started a new conversation`);
    return handle.agent;
  }

  async function ensureAgent(record, work) {
    const { signal } = work.controller;
    signal.throwIfAborted();
    const agents = ctx.get('agents');
    if (!agents) throw new Error('DSH agents service is unavailable');
    let registry;
    let archived;
    try {
      registry = ctx.get('workspaceRegistry');
      if (!registry) throw new Error('Workspace registry unavailable');
      archived = work.sessionId && registry.archivedSessionIds.includes(work.sessionId);
    } catch (err) {
      noteWarn('session-target-unavailable', 'Workspace registry unavailable');
      throw err;
    }
    let agent;
    if (work.sessionId && !archived) agent = await restore(agents, work.sessionId, signal);
    if (!agent) {
      if (archived) await settle([retire(record.sessionId), onStop?.(record.sessionId)]);
      try {
        agent = await createConversation(agents, registry, record, archived, work);
      } catch (err) {
        if (!signal.aborted) noteWarn('session-target-unavailable', 'Could not create or attach the speaker session');
        throw err;
      }
    }
    signal.throwIfAborted();
    announce(agent.ctx, agent);
    applyTitle(agent, record);
    return agent;
  }

  function ensureRecord(host, name) {
    load();
    const key = normalizeKey(host);
    let record = records.get(key);
    if (!record) {
      record = {
        key,
        host: String(host ?? '').trim(),
        name: String(name ?? '').trim(),
        sessionId: null,
        utterances: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        titleLabel: '',
      };
      records.set(key, record);
      schedulePersist();
      return record;
    }
    const nextName = String(name ?? '').trim();
    if (nextName.length > 0 && record.name !== nextName) {
      record.name = nextName;
      record.updatedAt = Date.now();
      schedulePersist();
    }
    return record;
  }

  /**
   * Deliver one utterance into its device's session.
   * @param {object} input
   * @param {string} [input.host] speaker address reported by the bridge
   * @param {string} [input.name] speaker display name reported by the bridge
   * @param {string} input.text recognized utterance
   * @returns {Promise<{ok: boolean, sessionId?: string, deviceKey?: string, error?: string}>} delivery result
   */
  async function deliver({ host, name, text }) {
    const body = String(text ?? '').trim();
    if (body.length === 0) return { ok: false, error: 'empty text' };
    load();
    if (storeError || lifetime.signal.aborted) return { ok: false, error: 'session bridge unavailable' };
    const record = ensureRecord(host, name);
    let work = pending.get(record.key);
    const sessionId = deletedBindings.has(record) ? null : record.sessionId;
    if (stopping.has(sessionId) || work?.controller.signal.aborted) {
      return { ok: false, error: 'session bridge unavailable' };
    }
    if (!work) {
      // The store enforces unique device keys, not unique session IDs. A second
      // device must not retire an unpublished writer or share the first one's turn.
      if (sessionId && [...pending.values()].some(other => other.sessionId === sessionId)) {
        return { ok: false, error: 'session bridge unavailable' };
      }
      work = { sessionId, controller: new AbortController(), deliveries: new Set() };
      pending.set(record.key, work);
      work.ready = Promise.resolve().then(() => ensureAgent(record, work));
    }
    const delivery = submit(work, record, body);
    work.deliveries.add(delivery);
    try {
      return await delivery;
    } finally {
      work.deliveries.delete(delivery);
      if (!work.deliveries.size) pending.delete(record.key);
    }
  }

  async function submit(work, record, body) {
    let agent;
    try {
      agent = await work.ready;
    } catch (err) {
      // The host message is worth exactly one place: this log. It is not handed
      // back to the caller — /asr turns it into a response body, and the bridge
      // writes that body into bridge.log, so reflecting it would push host
      // internals out of the bridge and off this machine (R8-2-4). Fixed wording
      // mirrors the `internal error` convention in lib/http.js; the two failures
      // stay distinguishable without either of them naming the host's reason.
      logger?.warn?.(`dsh-xiaoai-bridge: cannot create a session: ${messageOf(err)}`);
      return { ok: false, error: 'unable to create a session' };
    }
    try {
      const message = await buildUserMessage(body);
      work.controller.signal.throwIfAborted();
      if (ctx.get('workspaceRegistry').archivedSessionIds.includes(work.sessionId)) throw new Error('Session archived');
      agent.followup(message);
    } catch (err) {
      // Same rule as above: logged in full here, fixed wording on the wire.
      logger?.warn?.(`dsh-xiaoai-bridge: cannot deliver the utterance: ${messageOf(err)}`);
      return { ok: false, error: 'unable to deliver the utterance' };
    }
    record.utterances += 1;
    record.updatedAt = Date.now();
    schedulePersist();
    // No await between synchronous followup and opening the voice turn: a
    // stopped request must not recreate turn state from an HTTP continuation.
    if (!work.controller.signal.aborted) {
      try {
        onUtterance?.({ sessionId: work.sessionId, deviceKey: record.key, text: body });
      } catch (err) {
        logger?.warn?.(`dsh-xiaoai-bridge: utterance hook failed: ${messageOf(err)}`);
      }
    }
    logger?.info?.(`dsh-xiaoai-bridge: delivered utterance to ${record.sessionId} (${body.length} chars)`);
    return { ok: true, sessionId: record.sessionId, deviceKey: record.key };
  }

  /**
   * Resolve the device a session belongs to, so `xiaoai_speak` answers the
   * speaker that asked rather than an arbitrary one.
   * @param {string|undefined} sessionId DSH session id
   * @returns {object|null} the matching device record
   */
  function deviceForSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    load();
    for (const record of records.values()) {
      if (record.sessionId === sessionId && !deletedBindings.has(record)) return { ...record };
    }
    return null;
  }

  /**
   * The device `xiaoai_speak` falls back to when the calling session is not one
   * this bridge created.
   *
   * Returns the first configured device, or null when there is none. With two
   * or more devices "first" means first in this process's record order: the
   * on-disk store is written sorted by key, but a device seen for the first time
   * after startup lands last. That is a guess, and it stays a small one because
   * the fallback only feeds the device key written to spoken.jsonl, so a wrong
   * guess mislabels a log line instead of sending audio to the wrong speaker.
   * @returns {object|null} the fallback device record, or null when none exist
   */
  function primaryDevice() {
    const all = list();
    return all.length > 0 ? all[0] : null;
  }

  /** Dispose every agent handle this plugin created; used on plugin teardown. */
  function dispose() {
    if (closing) return closing;
    lifetime.abort();
    const ids = [...handles.keys(), ...retiring.keys(), ...stopping.keys(), ...[...pending.values()].map(work => work.sessionId)];
    closing = stop(ids).finally(() => {
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
        persist();
      }
    });
    return closing;
  }

  return { deliver, list, deviceForSession, primaryDevice, stop, deleted, dispose, storePath,
    isStopping: id => lifetime.signal.aborted || stopping.has(id), presetState: () => presetState };
}
