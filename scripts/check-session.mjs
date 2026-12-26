/**
 * Focused check for lib/session.js.
 *
 * Exercise Agent creation, recovery, ownership, and disposal with Host entities.
 *
 * Run: node scripts/check-session.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { sanitizeConfig } from '../lib/config.js';
import { workspaceSnapshot } from '../lib/session-target.js';
import { workspaceRegistry } from './workspace-fixture.mjs';

const { createSessionBridge, SOURCE_KIND } = await import(new URL('../lib/session.js', import.meta.url).href);
const { createExposure, SCOPE_UNAVAILABLE_CODE, SCOPE_FAILED_CODE } = await import(
  new URL('../lib/exposure.js', import.meta.url).href
);

const warnings = [];
const logger = {
  info: () => {},
  warn: (msg) => { warnings.push(String(msg)); },
  error: () => {},
};

/** Build a host-shaped ctx whose single device is a live agent. */
function harness({ withDefaultModel = true, presetRegistry, resumable = false,
  archivedSessionIds, registry = workspaceRegistry([['w1', 'Studio', process.cwd()]], archivedSessionIds) } = {}) {
  const created = [];
  const inbox = [];
  const renames = [];
  const attached = registry?.attached;
  const resumed = [];
  // Which conversation's handle was disposed, in order. The session id is read
  // when the handle is built, not when it is disposed: a rebound handle outlives
  // the id the shared `agent` object carries by then.
  const disposals = [];
  let live = null;

  // A real Agent carries its own `ctx`; the bridge hands that context to the
  // scope hook so an agent that is already running still gets its registration.
  const agentCtx = { on: () => () => {} };
  const agent = { session: { id: null }, ctx: agentCtx, followup: (message) => { inbox.push(message); } };
  const agents = {
    // The host's registry.get(id) returns the Agent, not the create handle.
    get: (id) => (live && live.agent.session.id === id ? live.agent : null),
    resume: async (options) => {
      if (!resumable) throw new Error('no persisted session');
      resumed.push(options);
      agent.session.id = options.resumeSessionId;
      const sessionId = options.resumeSessionId;
      live = { agent, dispose: async () => { disposals.push(sessionId); } };
      return live;
    },
    create: async (options) => {
      created.push(options);
      agent.session.id = options.sessionId;
      const sessionId = options.sessionId;
      live = { agent, dispose: async () => { disposals.push(sessionId); } };
      return live;
    },
  };
  const ctx = {
    get(name) {
      if (name === 'agents') return agents;
      if (name === 'agentPresets') return presetRegistry;
      if (name === 'agentDefaultModel') {
        return withDefaultModel ? { currentSelection: () => ({ provider: 'stub-provider', model: 'stub-model' }) } : undefined;
      }
      if (name === 'sessionTitle') return { rename: (session, label) => { renames.push({ id: session?.id, label }); } };
      if (name === 'workspaceRegistry') return registry;
      return undefined;
    },
    on: () => () => {},
  };
  return {
    ctx, agents, created, inbox, renames, agent, agentCtx, attached, resumed, disposals,
  };
}

const dataDir = mkdtempSync(join(tmpdir(), 'xiaoai-session-check-'));
let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`  FAIL ${name}\n       ${err?.message ?? err}`);
  }
}

// --- case 1: a normal host with a default model selection -------------------
console.log('case 1: host with a default model selection');
const h1 = harness();
const bridge1 = createSessionBridge({ ctx: h1.ctx, getConfig: () => ({}), dataDir, logger });
const result1 = await bridge1.deliver({ host: '192.168.1.191', name: '小爱音箱', text: '你好' });

check('deliver reports success', () => {
  assert.equal(result1.ok, true);
  assert.equal(result1.deviceKey, '192.168.1.191');
  assert.match(result1.sessionId, /^session-/);
});
check('agent is created with agentOptions provider/model', () => {
  assert.equal(h1.created.length, 1);
  assert.deepEqual(h1.created[0].agentOptions, { provider: 'stub-provider', model: 'stub-model' });
});
check('the preset uses host directory context, not an undeclared variable', () => {
  assert.doesNotMatch(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'), /\{\{cwd\}\}/);
});
check('agent is created with an absolute working directory', () => {
  const cwd = h1.created[0].meta?.cwd;
  assert.equal(typeof cwd, 'string');
  assert.ok(cwd.length > 0, 'meta.cwd was empty');
  assert.ok(isAbsolute(cwd), `meta.cwd is not absolute: ${cwd}`);
});
check('message carries the block content and the owned source kind', () => {
  assert.equal(h1.inbox.length, 1);
  const message = h1.inbox[0];
  assert.equal(message.role, 'user');
  assert.equal(SOURCE_KIND, 'plugin:dsh-xiaoai-bridge');
  assert.equal(message.source.kind, SOURCE_KIND);
  assert.deepEqual(message.content, [{ type: 'text', text: '你好' }]);
});
// The store is written on a 300 ms debounce, so let it land before asserting.
await new Promise((resolve) => { setTimeout(resolve, 400); });
check('device store records the session id', () => {
  const stored = JSON.parse(readFileSync(join(dataDir, 'devices.json'), 'utf8'));
  assert.equal(stored.version, 2);
  assert.equal(stored.devices.length, 1);
  assert.equal(stored.devices[0].sessionId, result1.sessionId);
  assert.equal(stored.devices[0].name, '小爱音箱');
});
const result1b = await bridge1.deliver({ host: '192.168.1.191', name: '小爱音箱', text: '再来一句' });
check('second utterance reuses the live agent instead of recreating it', () => {
  assert.equal(result1b.ok, true);
  assert.equal(h1.created.length, 1);
});
check('both utterances landed in the inbox', () => { assert.equal(h1.inbox.length, 2); });
// The bridge only learns the speaker's name from the plugin environment, which
// can arrive a turn later than session creation; the IP-only title must heal.
check('the device label titles the session', () => {
  assert.deepEqual(h1.renames, [{ id: result1.sessionId, label: '小爱音箱' }]);
});
check('a repeat delivery does not re-title', () => { assert.equal(h1.renames.length, 1); });

// --- case 2: a host without a default model selection -----------------------
console.log('case 2: host without a default model selection');
const h2 = harness({ withDefaultModel: false });
const bridge2 = createSessionBridge({ ctx: h2.ctx, getConfig: () => ({}), dataDir, logger });
const result2 = await bridge2.deliver({ host: '192.168.1.192', text: '你好' });
check('delivery still succeeds', () => { assert.equal(result2.ok, true); });
check('no agentOptions are invented', () => {
  assert.equal('agentOptions' in h2.created[0], false);
  assert.equal('setup' in h2.created[0], false);
});
check('a warning names the downgrade', () => {
  assert.ok(warnings.some((line) => line.includes('no default model selection')), warnings.join(' | '));
});

// --- case 3: empty text is rejected before touching the agent ---------------
console.log('case 3: empty text');
const h3 = harness();
const bridge3 = createSessionBridge({ ctx: h3.ctx, getConfig: () => ({}), dataDir, logger });
const result3 = await bridge3.deliver({ host: '192.168.1.191', text: '   ' });
check('empty text is refused', () => {
  assert.equal(result3.ok, false);
  assert.equal(h3.created.length, 0);
});

// --- case 4: never infer that a session was deleted from the store version ---
console.log('case 4: legacy device store');
const legacyDir = mkdtempSync(join(tmpdir(), 'xiaoai-session-legacy-'));
const legacySessionId = 'session-95b1abb2-f868-43a3-8ead-a3651adc44dd';
writeFileSync(join(legacyDir, 'devices.json'), `${JSON.stringify({
  version: 1,
  devices: [{
    key: '192.168.1.191',
    host: '192.168.1.191',
    name: '小爱音箱',
    sessionId: legacySessionId,
    utterances: 5,
    createdAt: 1,
    updatedAt: 2,
  }],
}, null, 2)}\n`, 'utf8');
const h4 = harness({ resumable: true });
const bridge4 = createSessionBridge({ ctx: h4.ctx, getConfig: () => ({}), dataDir: legacyDir, logger });
const result4 = await bridge4.deliver({ host: '192.168.1.191', name: '小爱音箱', text: '你好' });
check('a resumable legacy session and its owner survive a store upgrade', () => {
  assert.equal(result4.ok, true);
  assert.equal(result4.sessionId, legacySessionId);
  assert.equal(h4.resumed.length, 1);
  assert.equal(h4.created.length, 0);
  assert.deepEqual(h4.attached, []);
});
await new Promise((resolve) => { setTimeout(resolve, 400); });
check('the upgraded store is written back as version 2', () => {
  const stored = JSON.parse(readFileSync(join(legacyDir, 'devices.json'), 'utf8'));
  assert.equal(stored.version, 2);
  assert.equal(stored.devices[0].sessionId, result4.sessionId);
});
check('a legacy record keeps its utterance count and name', () => {
  const stored = JSON.parse(readFileSync(join(legacyDir, 'devices.json'), 'utf8'));
  assert.equal(stored.devices[0].name, '小爱音箱');
  assert.equal(stored.devices[0].utterances, 6);
});

console.log('cases 5–8: workspace identity, ownership and safe failure');
const workspaceDir = mkdtempSync(join(dataDir, 'main-'));
const configuredDir = mkdtempSync(join(dataDir, 'other-'));
const shared = workspaceRegistry([['a', 'Studio', workspaceDir, configuredDir], ['b', 'Studio', workspaceDir]]);
const single = workspaceRegistry([['a', 'Studio', workspaceDir, configuredDir]]);
const empty = workspaceRegistry();
const unavailable = { ...empty, list() { throw new Error('starting'); } };
check('settings distinguish empty, unavailable and duplicate groups', () => {
  const snapshot = (registry) => workspaceSnapshot(harness({ registry }).ctx);
  assert.deepEqual(snapshot(shared).workspaces, ['a', 'b'].map(id => ({ id, title: 'Studio', path: workspaceDir })));
  assert.deepEqual(snapshot(empty), { workspaces: [], workspaceRegistryReady: true });
  assert.deepEqual(snapshot(unavailable), { workspaces: [], workspaceRegistryReady: false });
});
async function scenario(registry, config, { existing, prepare } = {}) {
  const dir = mkdtempSync(join(dataDir, 'scenario-'));
  if (existing) writeFileSync(join(dir, 'devices.json'), JSON.stringify({
    version: 2, devices: [{ key: 'speaker', sessionId: existing, utterances: 42, titleLabel: 'speaker', name: 'speaker' }],
  }));
  const h = harness({ registry, resumable: true });
  const notes = [];
  const bridge = createSessionBridge({ ctx: h.ctx, getConfig: () => config, dataDir: dir, logger,
    diagnostics: { note: (entry) => notes.push(entry) } });
  prepare?.(h);
  const result = await bridge.deliver({ host: 'speaker', text: 'hello' });
  const record = bridge.list()[0];
  await bridge.dispose();
  const stored = JSON.parse(readFileSync(bridge.storePath, 'utf8')).devices[0];
  return { h, result, record, stored, notes };
}
for (const [label, registry, config, owner, cwd] of [
  ['default follows registry order, even for duplicates', shared, {}, 'a', workspaceDir],
  ['ID wins for identical titles and paths', shared, { sessionWorkspaceId: 'b' }, 'b', workspaceDir],
  ['standalone path never implies ownership', shared, { sessionDirectory: workspaceDir }, null, workspaceDir],
  ['standalone works without any workspace', empty, { sessionDirectory: configuredDir }, null, configuredDir],
  ['legacy unique match', single, { sessionCwd: workspaceDir }, 'a', workspaceDir],
  ['a secondary resource is not a main directory', single, { sessionCwd: configuredDir }, null, configuredDir],
]) {
  const { h, result, record, stored } = await scenario(registry, config);
  check(label, () => {
    assert.equal(result.ok, true);
    assert.equal(h.created[0].meta.cwd, cwd);
    assert.equal(registry.resolveBySession(result.sessionId)?.id ?? null, owner);
    assert.equal(record.workspaceId, owner);
    assert.ok(!('workspaceId' in stored));
  });
}
shared.get('b').title = 'Renamed';
await shared.environments.setResources('env-b', [{ kind: 'dir', path: configuredDir }]);
const moved = await scenario(shared, { sessionWorkspaceId: 'b' });
check('rename and change of main directory keep the same workspace ID', () => {
  assert.equal(moved.record.workspaceId, 'b');
  assert.equal(moved.h.created[0].meta.cwd, configuredDir);
});
await shared.environments.setResources('env-b', [{ kind: 'dir', path: workspaceDir }]);
for (const [label, registry, config] of [
  ['legacy ambiguity', shared, { sessionCwd: workspaceDir }],
  ['deleted ID', shared, { sessionWorkspaceId: 'gone' }],
  ['missing directory', workspaceRegistry([['c', 'Gone', join(workspaceDir, 'gone')]]), {}],
  ['not a directory', shared, { sessionDirectory: bridge1.storePath }],
  ['no workspace', empty, {}],
  ['registry absent', null, {}],
  ['registry not ready', unavailable, {}],
  ['relative legacy path', single, { sessionCwd: 'relative/path' }],
  ['malformed ID in stored config', single, sanitizeConfig({ sessionWorkspaceId: 42 }).value],
  ['conflicting persisted targets', shared, { sessionDirectory: workspaceDir, sessionWorkspaceId: 'b' }],
]) {
  const { h, result } = await scenario(registry, config);
  check(`${label} cannot start an Agent elsewhere`, () => {
    assert.equal(result.ok, false);
    assert.equal(h.created.length, 0);
    assert.equal(h.inbox.length, 0);
  });
}
shared.archivedSessionIds.push('session-somebody-else');
shared.owners.set('session-owned', shared.get('a'));
for (const existing of ['session-owned', 'session-free']) {
  const count = shared.attached.length;
  const { record, stored, result } = await scenario(shared, { sessionWorkspaceId: 'b' }, { existing });
  check(`resume leaves ${existing} where it is`, () => {
    assert.equal(result.sessionId, existing);
    assert.equal(record.workspaceId, existing === 'session-owned' ? 'a' : null);
    assert.equal(shared.attached.length, count);
    assert.equal(stored.utterances, 43);
  });
}
for (const [name, sessionId, replace] of [
  ['SessionPersistenceNotFoundError', 'session-old', true],
  ['SessionPersistenceNotFoundError', 'session-other', false],
  ['SessionAlreadyOwnedError', 'session-old', false],
  ['SessionFormatError', 'session-old', false],
]) {
  const { result, stored, h } = await scenario(single, {}, { existing: 'session-old', prepare({ agents }) {
    agents.resume = async () => { throw Object.assign(new Error('storage'), { name, sessionId }); };
  } });
  check(`only confirmed absence replaces a binding: ${name} ${sessionId}`, () => {
    assert.equal(result.ok, replace);
    assert.equal(stored.sessionId, replace ? result.sessionId : 'session-old');
    assert.equal(h.created.length, replace ? 1 : 0);
  });
}
const broken = workspaceRegistry([['a', 'Studio', workspaceDir]], ['session-archived']);
broken.get('a').attachSession = async () => { throw new Error('workspace removed'); };
const failed = await scenario(broken, {}, { existing: 'session-archived' });
check('failed attachment after archival releases the handle and keeps the previous binding', () => {
  assert.equal(failed.result.ok, false);
  assert.equal(failed.stored.sessionId, 'session-archived');
  assert.equal(failed.h.inbox.length, 0);
  assert.deepEqual(failed.h.disposals, [failed.h.created[0].sessionId]);
});

console.log('case 9: agent scope hook');
for (const withDefaultModel of [true, false]) {
  const h = harness({ withDefaultModel });
  const scopes = [], events = [];
  const bridge = createSessionBridge({
    ctx: h.ctx, getConfig: () => ({}), dataDir: mkdtempSync(join(dataDir, 'scope-')), logger,
    onAgentScope: (scope) => scopes.push(scope),
  });
  const setupCtx = { on(event) { events.push(event); return () => {}; } };
  await bridge.deliver({ host: 'speaker', text: '你好' });
  await h.created[0].setup(setupCtx, h.agent);
  await bridge.deliver({ host: 'speaker', text: '再来一句' });
  check(`setup and reuse expose the agent scope (default model: ${withDefaultModel})`, () => {
    assert.equal(h.created.length, 1);
    assert.deepEqual(scopes, [h.agentCtx, setupCtx, h.agentCtx]);
    assert.ok(!events.includes('system-prompt/assemble'));
  });
  await bridge.dispose();
}

// --- case 10: the exposure manager itself -----------------------------------
// The host decides which layer a registration lands in from the *calling*
// context, so this is unit-tested with a plugin context and an agent context
// that both record what they are asked to register.
console.log('case 10: exposure manager');
function exposureHarness({
  speakFromAnySession = false,
  seam = true,
  failRegister = false,
  failGlobalSkill = false,
  failScopedSkill = false,
  throwingEffect = false,
} = {}) {
  const globals = [];
  const env = { scoped: [], notes: [], warnings: [], effects: [] };
  let config = { speakFromAnySession };
  const sink = (target, { fail = false } = {}) => ({
    register: (definition) => {
      if (failRegister || fail) throw new Error('registry refused');
      const entry = { name: definition.name };
      target.push(entry);
      return () => {
        const at = target.indexOf(entry);
        if (at >= 0) target.splice(at, 1);
      };
    },
  });
  const exposure = createExposure({
    // The global skills registry can be made to refuse while the tools one
    // accepts: that is the half-registration the rollback has to undo.
    ctx: { tools: sink(globals), skills: sink(globals, { fail: failGlobalSkill }) },
    getConfig: () => config,
    logger: { info: () => {}, warn: (line) => { env.warnings.push(String(line)); } },
    diagnostics: { note: (entry) => { env.notes.push(entry); } },
    tool: () => ({ name: 'xiaoai_speak' }),
    skill: () => ({ name: 'xiaoai-speak' }),
  });
  env.exposure = exposure;
  env.globals = globals;
  // A scoped skills registry that refuses is the same half-registration as
  // `failGlobalSkill`, one layer down: the tools entry lands, the skills one
  // throws, and the rollback has to take the first one back out.
  function agentContext(available) {
    const tools = sink(env.scoped);
    const skills = sink(env.scoped, { fail: failScopedSkill });
    return {
      tools,
      // AgentLoop injects tools, not skills. Only get() may read the latter.
      get skills() { throw new Error('cannot get property "skills" without inject'); },
      get(name) { return available ? { tools, skills }[name] : undefined; },
      effect(callback) {
        if (throwingEffect) throw new Error('agent disposed');
        const undo = callback();
        env.effects.push(undo);
        return undo;
      },
    };
  }
  env.agentCtx = agentContext(seam);
  env.otherCtx = agentContext(seam);
  env.seamedCtx = () => agentContext(true);
  env.setConfig = (next) => { config = next; };
  env.codes = () => env.notes.map((entry) => entry.code);
  env.names = () => env.scoped.map((row) => row.name).sort();
  return env;
}

const e1 = exposureHarness();
e1.exposure.attach(e1.agentCtx);
check('a scoped host registers both entries in the agent layer', () => {
  assert.deepEqual(e1.names(), ['xiaoai-speak', 'xiaoai_speak']);
  assert.deepEqual(e1.globals, []);
  assert.equal(e1.exposure.state().mode, 'scoped');
  assert.equal(e1.exposure.state().scoped, 1);
  assert.equal(e1.exposure.state().scopeSeam, true);
});
e1.exposure.attach(e1.agentCtx);
check('the same agent context is never registered twice', () => {
  assert.equal(e1.scoped.length, 2);
  assert.equal(e1.exposure.state().scoped, 1);
});
e1.exposure.attach(e1.otherCtx);
check('a second agent gets its own registration', () => {
  assert.equal(e1.scoped.length, 4);
  assert.equal(e1.exposure.state().scoped, 2);
  e1.effects[0]();
  assert.equal(e1.exposure.state().scoped, 1);
  assert.deepEqual(e1.names(), ['xiaoai-speak', 'xiaoai_speak']);
  e1.exposure.dispose();
  assert.equal(e1.exposure.state().scoped, 0);
  assert.deepEqual(e1.scoped, []);
});

const scoped = exposureHarness();
scoped.exposure.attach(scoped.agentCtx, { session: { id: 'borrowed' } });
scoped.exposure.attach(scoped.otherCtx, { session: { id: 'other' } });
await scoped.exposure.detach('borrowed');
assert.equal(scoped.exposure.state().scoped, 1);
scoped.exposure.attach(scoped.agentCtx, { session: { id: 'borrowed' } });
assert.equal(scoped.exposure.state().scoped, 2);
scoped.exposure.dispose();

const e2 = exposureHarness({ seam: false });
e2.exposure.attach(e2.agentCtx);
check('a host without the seam is reported instead of silently going global', () => {
  assert.deepEqual(e2.globals, []);
  assert.deepEqual(e2.scoped, []);
  assert.equal(e2.exposure.state().mode, 'unavailable');
  assert.equal(e2.exposure.state().scopeSeam, false);
  assert.deepEqual(e2.codes(), [SCOPE_UNAVAILABLE_CODE]);
  assert.ok(e2.warnings.some((line) => line.includes('cannot scope a registration')), e2.warnings.join(' | '));
});
e2.exposure.attach(e2.otherCtx);
check('the missing-seam notice is reported once, not per session', () => {
  assert.deepEqual(e2.codes(), [SCOPE_UNAVAILABLE_CODE]);
});

const e3 = exposureHarness({ speakFromAnySession: true });
e3.exposure.attach(e3.agentCtx);
e3.exposure.syncGlobal();
check('the escape hatch registers both entries globally', () => {
  assert.deepEqual(e3.globals.map((row) => row.name).sort(), ['xiaoai-speak', 'xiaoai_speak']);
  assert.equal(e3.exposure.state().mode, 'global');
});
e3.setConfig({ speakFromAnySession: false });
e3.exposure.syncGlobal();
check('turning the hatch off drops the global entries only', () => {
  assert.deepEqual(e3.globals, []);
  assert.deepEqual(e3.names(), ['xiaoai-speak', 'xiaoai_speak']);
  assert.equal(e3.exposure.state().mode, 'scoped');
});
e3.setConfig({ speakFromAnySession: true });
e3.exposure.syncGlobal();
check('the hatch reopens without tripping over a duplicate name', () => {
  assert.equal(e3.globals.length, 2);
});
e3.exposure.dispose();
check('dispose leaves the global layer', () => {
  assert.deepEqual(e3.globals, []);
});
check('dispose takes the scoped entries back too', () => {
  assert.deepEqual(e3.names(), []);
  assert.equal(e3.exposure.state().scoped, 0);
  e3.effects[0]();
  assert.equal(e3.exposure.state().scoped, 0);
});

check('an expired agent cannot leave unowned registrations behind', () => {
  const expired = exposureHarness({ throwingEffect: true });
  expired.exposure.attach(expired.agentCtx);
  assert.deepEqual(expired.scoped, []);
  assert.deepEqual(expired.codes(), [SCOPE_FAILED_CODE]);
  assert.equal(expired.exposure.state().scoped, 0);
});

const e4 = exposureHarness({ speakFromAnySession: true, seam: false });
e4.exposure.syncGlobal();
e4.exposure.attach(e4.agentCtx);
check('with the hatch open a missing seam is not reported', () => {
  assert.equal(e4.globals.length, 2);
  assert.deepEqual(e4.notes, []);
  assert.deepEqual(e4.warnings, []);
  // "Not reported" is about the notice only. The seam is still missing, and
  // `state()` has to keep saying so: the hatch says nothing about the seam.
  assert.equal(e4.exposure.state().mode, 'global');
  assert.equal(e4.exposure.state().scopeSeam, false);
});
e4.setConfig({ speakFromAnySession: false });
e4.exposure.syncGlobal();
check('closing the hatch over a host with no seam reports the seam as missing', () => {
  assert.deepEqual(e4.globals, []);
  assert.equal(e4.exposure.state().mode, 'unavailable');
  assert.equal(e4.exposure.state().scopeSeam, false);
});

// The same two facts in the other order: the host reports its missing seam
// first, and only then does the hatch open. The global registration succeeding
// re-arms the notice, but it must not rewrite the fact.
const e4b = exposureHarness({ seam: false });
e4b.exposure.attach(e4b.agentCtx);
e4b.setConfig({ speakFromAnySession: true });
e4b.exposure.syncGlobal();
check('opening the hatch does not turn a missing seam into a present one', () => {
  assert.equal(e4b.globals.length, 2);
  assert.equal(e4b.exposure.state().mode, 'global');
  assert.equal(e4b.exposure.state().scopeSeam, false);
});

const e5 = exposureHarness({ failRegister: true });
e5.exposure.attach(e5.agentCtx);
check('a refusing registry is reported and never thrown', () => {
  assert.deepEqual(e5.scoped, []);
  assert.deepEqual(e5.codes(), [SCOPE_FAILED_CODE]);
});
const e6 = exposureHarness();
e6.setConfig({ speakFromAnySession: 'yes' });
e6.exposure.syncGlobal();
check('only an explicit true opens the escape hatch', () => {
  assert.deepEqual(e6.globals, []);
  assert.equal(e6.exposure.state().mode, 'scoped');
});

const e7 = exposureHarness({ speakFromAnySession: true, failGlobalSkill: true });
e7.exposure.syncGlobal();
check('a global layer that fails halfway is unwound, not left half-open', () => {
  assert.deepEqual(e7.globals, []);
  assert.deepEqual(e7.codes(), [SCOPE_FAILED_CODE]);
  assert.equal(e7.exposure.state().mode, 'scoped');
});
e7.exposure.syncGlobal();
e7.exposure.dispose();
check('a retry after the failed layer never adopts a stray entry', () => {
  assert.deepEqual(e7.globals, []);
  assert.equal(e7.exposure.state().mode, 'scoped');
});

const e8 = exposureHarness({ seam: false });
e8.exposure.attach(e8.agentCtx);
e8.setConfig({ speakFromAnySession: true });
e8.exposure.syncGlobal();
e8.setConfig({ speakFromAnySession: false });
e8.exposure.syncGlobal();
e8.exposure.attach(e8.otherCtx);
check('the global layer succeeding re-arms the missing-seam notice', () => {
  assert.deepEqual(e8.globals, []);
  assert.deepEqual(e8.codes(), [SCOPE_UNAVAILABLE_CODE, SCOPE_UNAVAILABLE_CODE]);
  assert.equal(e8.exposure.state().mode, 'unavailable');
  assert.equal(e8.exposure.state().scopeSeam, false);
});

// The reset on the *scoped* success path, which e8's host never reaches: one
// no-seam session, then a session that really registers, then a no-seam one
// again. The third session is worth a new row only because the successful one
// re-armed the notice — and `state()` has to follow the seam, not that notice.
const e9 = exposureHarness({ seam: false });
e9.exposure.attach(e9.agentCtx);
e9.exposure.attach(e9.seamedCtx());
check('a scoped registration that succeeds clears the missing seam', () => {
  assert.equal(e9.exposure.state().scoped, 1);
  assert.deepEqual(e9.names(), ['xiaoai-speak', 'xiaoai_speak']);
  assert.equal(e9.exposure.state().mode, 'scoped');
  assert.equal(e9.exposure.state().scopeSeam, true);
});
e9.exposure.attach(e9.otherCtx);
check('the scoped success re-arms the notice for the next session without a seam', () => {
  assert.deepEqual(e9.codes(), [SCOPE_UNAVAILABLE_CODE, SCOPE_UNAVAILABLE_CODE]);
  assert.equal(e9.exposure.state().scoped, 1);
  assert.deepEqual(e9.names(), ['xiaoai-speak', 'xiaoai_speak']);
  assert.equal(e9.exposure.state().mode, 'unavailable');
  assert.equal(e9.exposure.state().scopeSeam, false);
});

// The scoped half-registration, the same shape e7 covers one layer up: the
// tools entry lands in the agent's scope, the skills registry refuses, and the
// first entry has to be unwound instead of staying behind with its disposer
// thrown away. e5 cannot see this — it fails on the *first* register, so the
// rollback has nothing to do.
const e10 = exposureHarness({ failScopedSkill: true });
e10.exposure.attach(e10.agentCtx);
check('a scoped layer that fails halfway is unwound, not left half-open', () => {
  assert.deepEqual(e10.scoped, []);
  assert.deepEqual(e10.globals, []);
  assert.deepEqual(e10.codes(), [SCOPE_FAILED_CODE]);
  assert.equal(e10.exposure.state().scoped, 0);
  assert.equal(e10.exposure.state().mode, 'scoped');
  assert.equal(e10.exposure.state().scopeSeam, true);
});

// --- case 11: the Agent preset ----------------------------------------------
// The speaker conversation can be composed from a host preset (this repository's
// own bundle declares one, 「小爱模式」). Two halves have to hold: the session is
// really created and bound inside the preset, and a preset that is not there
// degrades to the host default instead of costing the utterance.
console.log('case 11: agent preset');
const presetDir = mkdtempSync(join(tmpdir(), 'xiaoai-preset-check-'));

/** A preset registry shaped like the host's; records what it is asked to do. */
function presetRegistry({ behavior = 'ok' } = {}) {
  const mounts = [];
  return {
    mounts,
    registry: {
      resolve: async (id) => {
        if (behavior === 'missing') throw new Error(`unknown agent preset "${id}"`);
        if (behavior === 'broken') return { id, broken: { message: 'row 3 has no bundle' } };
        return { id };
      },
      presetForSession: (session) => session.header?.agentPreset,
      mount: async (agentCtx, id) => { mounts.push({ agentCtx, id }); },
    },
  };
}

// 11a: a working preset — header, mount and what /health reports.
const notes11 = [];
const r11 = presetRegistry();
const h11 = harness({ presetRegistry: r11.registry });
const bridge11 = createSessionBridge({
  ctx: h11.ctx,
  getConfig: () => ({ agentPreset: 'xiaoai' }),
  dataDir: presetDir,
  logger,
  diagnostics: { note: (entry) => { notes11.push(entry); } },
});
await bridge11.deliver({ host: '192.168.1.198', text: '你好' });
check('the conversation is created inside the configured preset', () => {
  assert.equal(h11.created.length, 1);
  assert.equal(h11.created[0].meta.agentPreset, 'xiaoai');
  assert.ok(typeof h11.created[0].meta.cwd === 'string' && h11.created[0].meta.cwd.length > 0);
});
await h11.created[0].setup(h11.agentCtx, h11.agent);
check('the preset is mounted onto the agent scope', () => {
  assert.deepEqual(r11.mounts, [{ agentCtx: h11.agentCtx, id: 'xiaoai' }]);
});
check('health reports what the preset resolved to', () => {
  assert.deepEqual(bridge11.presetState(), { configured: 'xiaoai', resolved: 'xiaoai', reason: null });
});
check('a preset that works reports no diagnostic', () => {
  assert.deepEqual(notes11, []);
});
await h11.created[0].setup(h11.agentCtx, h11.agent);
check('the same agent is never mounted twice', () => {
  assert.equal(r11.mounts.length, 1);
});
const restoredCtx = { on: () => () => {} };
await h11.created[0].setup(restoredCtx, { session: h11.agent.session, ctx: restoredCtx });
check('a new agent scope for the same session mounts the preset again', () => {
  assert.equal(r11.mounts.length, 2);
  assert.equal(r11.mounts[1].agentCtx, restoredCtx);
});

// 11b: not installed — the session is still created, on the host default.
const notes11b = [];
const r11b = presetRegistry({ behavior: 'missing' });
const h11b = harness({ presetRegistry: r11b.registry });
const bridge11b = createSessionBridge({
  ctx: h11b.ctx,
  getConfig: () => ({ agentPreset: 'xiaoai' }),
  dataDir: presetDir,
  logger,
  diagnostics: { note: (entry) => { notes11b.push(entry); } },
});
await bridge11b.deliver({ host: '192.168.1.199', text: '你好' });
check('a missing preset still creates a session, without a preset header', () => {
  assert.equal(h11b.created.length, 1);
  assert.equal('agentPreset' in h11b.created[0].meta, false);
  assert.deepEqual(h11b.created[0].agentOptions, { provider: 'stub-provider', model: 'stub-model' });
});
check('a missing preset is reported once, as a warning', () => {
  assert.equal(notes11b.length, 1);
  assert.equal(notes11b[0].code, 'agent-preset-missing');
  assert.equal(notes11b[0].level, 'warn');
  assert.match(notes11b[0].detail, /"xiaoai" is not installed/);
});
check('health says why the preset did not apply', () => {
  assert.deepEqual(bridge11b.presetState(), { configured: 'xiaoai', resolved: null, reason: 'missing' });
});

// 11c: declared but broken — the same soft landing, its own code.
const notes11c = [];
const r11c = presetRegistry({ behavior: 'broken' });
const h11c = harness({ presetRegistry: r11c.registry });
const bridge11c = createSessionBridge({
  ctx: h11c.ctx,
  getConfig: () => ({ agentPreset: 'xiaoai' }),
  dataDir: presetDir,
  logger,
  diagnostics: { note: (entry) => { notes11c.push(entry); } },
});
await bridge11c.deliver({ host: '192.168.1.201', text: '你好' });
check('a broken preset falls back with its own diagnostic', () => {
  assert.equal('agentPreset' in h11c.created[0].meta, false);
  assert.deepEqual(notes11c.map((entry) => entry.code), ['agent-preset-broken']);
  assert.match(notes11c[0].detail, /row 3 has no bundle/);
  assert.deepEqual(bridge11c.presetState(), { configured: 'xiaoai', resolved: null, reason: 'broken' });
});

// 11d: a host that keeps no preset registry at all.
const notes11d = [];
const h11d = harness();
const bridge11d = createSessionBridge({
  ctx: h11d.ctx,
  getConfig: () => ({ agentPreset: 'xiaoai' }),
  dataDir: presetDir,
  logger,
  diagnostics: { note: (entry) => { notes11d.push(entry); } },
});
await bridge11d.deliver({ host: '192.168.1.202', text: '你好' });
check('a host without a preset registry is reported, not diagnosed', () => {
  assert.deepEqual(notes11d, []);
  assert.deepEqual(bridge11d.presetState(), { configured: 'xiaoai', resolved: null, reason: 'no-registry' });
});

// 11e: an empty setting never touches the registry.
const r11e = presetRegistry();
const h11e = harness({ presetRegistry: r11e.registry });
const bridge11e = createSessionBridge({
  ctx: h11e.ctx,
  getConfig: () => ({ agentPreset: '   ' }),
  dataDir: presetDir,
  logger,
});
await bridge11e.deliver({ host: '192.168.1.203', text: '你好' });
check('an empty preset name keeps the host default and says nothing', () => {
  assert.equal('agentPreset' in h11e.created[0].meta, false);
  assert.equal(bridge11e.presetState(), null);
});

// 11f: resume attaches the preset too. `ResumeAgentOptions` carries no `meta`,
// so `setup` is the only place a resumed conversation can get its composition.
const resumeHost = '192.168.1.204';
writeFileSync(join(presetDir, 'devices.json'), JSON.stringify({
  version: 2,
  devices: [{
    key: resumeHost,
    host: resumeHost,
    sessionId: 'session-preset-resume',
    name: '小爱音箱',
    utterances: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }],
}));
const r11f = presetRegistry();
const h11f = harness({ presetRegistry: r11f.registry, resumable: true });
const bridge11f = createSessionBridge({
  ctx: h11f.ctx,
  getConfig: () => ({ agentPreset: 'xiaoai' }),
  dataDir: presetDir,
  logger,
});
await bridge11f.deliver({ host: resumeHost, text: '你好' });
check('a resumed conversation carries the preset through setup', () => {
  assert.equal(h11f.created.length, 0);
  assert.equal(h11f.resumed.length, 1);
  assert.equal(h11f.resumed[0].resumeSessionId, 'session-preset-resume');
  assert.equal('meta' in h11f.resumed[0], false);
  assert.equal(typeof h11f.resumed[0].setup, 'function');
});
h11f.agent.session.header = { agentPreset: 'saved' };
await h11f.resumed[0].setup(h11f.agentCtx, h11f.agent);
check('the resumed agent keeps its recorded preset despite a configuration change', () => {
  assert.deepEqual(r11f.mounts, [{ agentCtx: h11f.agentCtx, id: 'saved' }]);
  assert.equal(bridge11f.presetState().resolved, 'saved');
});

// An archive must override an otherwise resumable binding, including after a restart.
const archived = workspaceRegistry([['a', 'First', workspaceDir], ['b', 'Second', configuredDir]], ['session-old']);
const rebound = await scenario(archived, { sessionWorkspaceId: 'b' }, { existing: 'session-old' });
check('archive rebinds to the configured workspace and retitles without resetting history', () => {
  const { h, result, record, stored, notes } = rebound;
  assert.equal(h.resumed.length, 0);
  assert.equal(result.ok, true);
  assert.notEqual(result.sessionId, 'session-old');
  assert.equal(record.workspaceId, 'b');
  assert.equal(h.created[0].meta.cwd, configuredDir);
  assert.equal(stored.sessionId, result.sessionId);
  assert.equal(stored.utterances, 43);
  assert.deepEqual(h.renames, [{ id: result.sessionId, label: 'speaker' }]);
  assert.deepEqual(notes.map(n => n.code), ['session-archived-rebound']);
  assert.equal(notes[0].level, 'warn');
  assert.match(notes[0].detail, /session-old/);
});

console.log('case 13: rebinding releases the old handle');
const rebindDir = mkdtempSync(join(tmpdir(), 'xiaoai-session-rebind-'));
const archivedLive = [];
const h13 = harness({ archivedSessionIds: archivedLive, resumable: true });
const bridge13 = createSessionBridge({ ctx: h13.ctx, getConfig: () => ({}), dataDir: rebindDir, logger });
const first13 = await bridge13.deliver({ host: '192.168.1.206', name: '小爱音箱', text: '你好' });
// The user archives the conversation while the plugin is running. The harness
// hands back the same array reference on every read, like the host's live getter.
archivedLive.push(first13.sessionId);
const second13 = await bridge13.deliver({ host: '192.168.1.206', name: '小爱音箱', text: '你好' });
check('the rebound delivery is a new conversation', () => {
  assert.equal(second13.ok, true);
  assert.notEqual(second13.sessionId, first13.sessionId);
  assert.equal(h13.created.length, 2);
});
check('the superseded handle was released exactly once', () => {
  assert.deepEqual(h13.disposals, [first13.sessionId]);
});
await bridge13.dispose();
check('teardown does not release the superseded handle a second time', () => {
  assert.deepEqual(h13.disposals, [first13.sessionId, second13.sessionId]);
});

// --- case 14: a host failure is logged in full, never reflected -------------
// R8-2-4: `deliver` used to answer `无法投递消息：<messageOf(err)>`, and /asr puts
// that string straight into its 503 body, which the bridge client then writes
// into bridge.log. The host message thus left this process twice (once as an
// HTTP response, once as a bridge log line) and never stayed where it belongs.
// These assertions pin the fixed wording and the log line that replaces it.
console.log('case 14: host failures are not reflected');
const hostDir = mkdtempSync(join(tmpdir(), 'xiaoai-session-hostfail-'));
const hostMarker = 'ENOENT: C:\\Users\\Administrator\\secret\\model.onnx';
const h14 = harness();
h14.agents.create = async () => { throw new Error(hostMarker); };
const bridge14 = createSessionBridge({ ctx: h14.ctx, getConfig: () => ({}), dataDir: hostDir, logger });
const warningsBefore14 = warnings.length;
const failedCreate = await bridge14.deliver({ host: '192.168.1.207', name: '小爱音箱', text: '你好' });
check('a failed session creation answers fixed wording', () => {
  assert.equal(failedCreate.ok, false);
  assert.equal(failedCreate.error, 'unable to create a session');
  assert.equal(failedCreate.error.includes(hostMarker), false);
  assert.equal(/Administrator|model\.onnx/.test(failedCreate.error), false);
});
check('the host message lands in the plugin log instead', () => {
  assert.ok(warnings.slice(warningsBefore14).some((line) => line.includes(hostMarker)), warnings.slice(warningsBefore14).join(' | '));
});

const h15 = harness();
const bridge15 = createSessionBridge({ ctx: h15.ctx, getConfig: () => ({}), dataDir: hostDir, logger });
const first15 = await bridge15.deliver({ host: '192.168.1.208', name: '小爱音箱', text: '你好' });
const warningsBefore15 = warnings.length;
h15.agent.followup = () => { throw new Error(hostMarker); };
const failedDeliver = await bridge15.deliver({ host: '192.168.1.208', name: '小爱音箱', text: '你好' });
check('a failed delivery answers a fixed refusal of its own', () => {
  assert.equal(first15.ok, true);
  assert.equal(failedDeliver.ok, false);
  assert.equal(failedDeliver.error, 'unable to deliver the utterance');
  assert.notEqual(failedDeliver.error, failedCreate.error);
  assert.equal(/ENOENT|Administrator|model\.onnx/.test(failedDeliver.error), false);
});
check('the delivery failure is logged in full too', () => {
  assert.ok(warnings.slice(warningsBefore15).some((line) => line.includes(hostMarker)), warnings.slice(warningsBefore15).join(' | '));
});

console.log('session-stop: ownership, admission and late completions');
function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { wait, open };
}

function lifecycle(options = {}) {
  const dir = mkdtempSync(join(dataDir, 'stop-'));
  const registry = workspaceRegistry([['room', 'Room', dir]]);
  const live = new Map(), closed = [], messages = [], spoken = [];
  const host = {
    get: id => live.get(id),
    async create({ sessionId: id }) {
      const agent = { session: { id }, ctx: {}, status: 'idle', followup() { messages.push(id); } };
      live.set(id, agent);
      return { agent, async dispose() {
        closed.push(id);
        await host.release?.(id);
        live.delete(id);
      } };
    },
    resume: ({ resumeSessionId }) => host.create({ sessionId: resumeSessionId }),
  };
  const ctx = { get: key => ({ agents: host, workspaceRegistry: registry })[key] };
  const bridge = createSessionBridge({ ctx, getConfig: () => ({}), dataDir: dir, logger,
    onUtterance: input => spoken.push(input.sessionId), ...options });
  const send = (host = 'a') => bridge.deliver({ host, text: 'test' });
  return { bridge, host, registry, live, closed, messages, spoken, send };
}

{
  const { bridge, send, live, closed, registry, messages, spoken } = lifecycle();
  const a = (await send()).sessionId, b = (await send('b')).sessionId;
  live.get(a).status = 'running';
  await bridge.stop([a, b, a, 'foreign']);
  assert.deepEqual(closed.sort(), [a, b].sort());
  assert.equal(bridge.deviceForSession(a).key, 'a');
  assert.equal((await send()).sessionId, a, 'failed deletion must allow resume');
  registry.archivedSessionIds.push(a);
  await bridge.stop([a]);
  assert.equal(bridge.deviceForSession(a).key, 'a');
  const next = await send();
  assert.ok(next.ok && next.sessionId !== a);
  await bridge.deleted([a, b, 'foreign']);
  assert.equal(bridge.deviceForSession(b), null);
  assert.equal(bridge.deviceForSession(next.sessionId).key, 'a');
  const fresh = await send('b');
  assert.ok(fresh.ok && fresh.sessionId !== b);
  assert.equal(bridge.deviceForSession(fresh.sessionId).utterances, 2);
  assert.deepEqual(messages, spoken);
  await bridge.dispose();
}

{
  const { bridge, host, send, closed } = lifecycle();
  const id = 'session-shared';
  writeFileSync(bridge.storePath, JSON.stringify({ version: 2,
    devices: ['a', 'b'].map(key => ({ key, sessionId: id })) }));
  const entered = gate(), finish = gate();
  const resume = host.resume;
  host.resume = async options => { entered.open(); await finish.wait; return resume(options); };
  const first = send();
  await entered.wait;
  const second = send('b');
  finish.open();
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, false, 'a different device must not retire a pending resume');
  assert.deepEqual(closed, []);
  await bridge.stop([id]);
  assert.deepEqual(closed, [id]);
  await bridge.dispose();
}

{
  const ready = gate();
  const { bridge, send, messages, spoken, closed } = lifecycle({
    onAgentScope: (_, agent) => ready.open(agent.session.id),
  });
  const delivery = send();
  const id = await ready.wait;
  await bridge.stop([id]);
  assert.equal((await delivery).ok, false, 'stop after acquisition must fence followup');
  assert.deepEqual([messages, spoken, closed], [[], [], [id]]);
  await bridge.dispose();
}

for (const method of ['create', 'resume']) {
  const { bridge, host, send, closed, messages } = lifecycle();
  const started = gate(), finish = gate();
  if (method === 'resume') await bridge.stop([(await send()).sessionId]);
  const start = host[method];
  host[method] = async options => {
    started.open(options.sessionId ?? options.resumeSessionId);
    await finish.wait;
    return start(options);
  };
  const first = send(), second = send();
  const id = await started.wait;
  const stop = bridge.stop([id]);
  const teardown = bridge.dispose();
  assert.equal(await Promise.race([stop.then(() => 'done'), new Promise(r => setImmediate(r, 'waiting'))]), 'waiting');
  finish.open();
  await Promise.all([stop, teardown]);
  assert.equal((await first).ok || (await second).ok, false);
  assert.equal(messages.length, method === 'resume' ? 1 : 0);
  assert.deepEqual(closed, method === 'resume' ? [id, id] : [id]);
}

{
  const { bridge, send, registry, closed } = lifecycle();
  const attach = gate(), queued = gate();
  registry.get('room').attachSession = id => { queued.open(id); return attach.wait; };
  const delivery = send();
  const id = await queued.wait;
  registry.archivedSessionIds.push(id);
  // Archive awaits stop inside the registry write queue, ahead of attachment.
  await bridge.stop([id]);
  attach.open();
  assert.equal((await delivery).ok, false);
  assert.deepEqual(closed, [id]);
  assert.equal(bridge.list()[0].sessionId, null);
  await bridge.dispose();
}

{
  const { bridge, send, live, host, closed, messages, spoken } = lifecycle();
  const { sessionId: id } = await send();
  await bridge.stop([id]);
  const borrowed = { session: { id }, followup() { messages.push(id); }, dispose: assert.fail, cancel: assert.fail };
  live.set(id, borrowed);
  const delivery = send();
  await bridge.stop([id]);
  assert.equal((await delivery).ok, false);
  assert.deepEqual(messages, [id]);
  assert.deepEqual(spoken, [id]);
  assert.equal((await send()).ok, true);
  await bridge.dispose();
  assert.equal(host.get(id), borrowed);
  assert.deepEqual(closed, [id]);
}

{
  const { bridge, send, host, closed } = lifecycle();
  const a = (await send()).sessionId, b = (await send('b')).sessionId;
  const slow = gate();
  host.release = id => { if (id === a) throw new Error('close failed'); return slow.wait; };
  const batch = bridge.stop([a, b]);
  const again = bridge.stop([b]);
  const timeout = new Promise(resolve => setTimeout(resolve, 20, 'timeout'));
  assert.equal(await Promise.race([batch.then(() => 'done', () => 'error'), timeout]), 'timeout');
  assert.equal((await send('b')).ok, false);
  const unloading = bridge.dispose();
  slow.open();
  await Promise.all([batch, again, unloading].map(result => assert.rejects(result, /close failed/)));
  assert.deepEqual(closed.sort(), [a, b].sort());
}

await bridge1.dispose();
await bridge2.dispose();
await bridge3.dispose();
await bridge4.dispose();
await bridge11.dispose();
await bridge11b.dispose();
await bridge11c.dispose();
await bridge11d.dispose();
await bridge11e.dispose();
await bridge11f.dispose();
await bridge13.dispose();
await bridge14.dispose();
await bridge15.dispose();
rmSync(dataDir, { recursive: true, force: true });
rmSync(legacyDir, { recursive: true, force: true });
rmSync(presetDir, { recursive: true, force: true });
rmSync(rebindDir, { recursive: true, force: true });
rmSync(hostDir, { recursive: true, force: true });

console.log(failures === 0 ? '\nsession check OK' : `\nsession check FAILED (${failures})`);
process.exitCode = failures === 0 ? 0 : 1;
