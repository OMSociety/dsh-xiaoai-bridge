/**
 * Offline component check for the hand-authored browser half (`lib/client.js`).
 *
 * The client half is a committed build artifact in DSH's module-loader format,
 * so there is no bundler to catch mistakes. This script evaluates the bundle in
 * a sandbox with stubbed `react` / `react/jsx-runtime`, then asserts that the
 * module id matches the package name, that the plugin exports `apply`/`inject`,
 * and that applying it registers the bundle's configuration under the slot the
 * plugin manager actually dispatches. It renders both slot views, then mounts the page with
 * stateful hooks and a revision-fenced in-memory config endpoint.
 *
 * Run: node scripts/check-client.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { DEFAULTS } from '../lib/config.js';
import { DIAGNOSTIC_CODES } from '../lib/diagnostics.js';

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLIENT_FILE = join(PACKAGE_ROOT, 'lib', 'client.js');
const MANIFEST_FILE = join(PACKAGE_ROOT, 'package.json');

/**
 * dsh-client-ui-plugin-manager owns `plugins.bundle.config` and dispatches it
 * with `{ entryKey: pkg.name }`, so the cell key must be the package name.
 */
const EXPECTED_SLOT = Object.freeze({ name: 'plugins.bundle.config', keyProperty: 'key' });

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

const pkg = JSON.parse(readFileSync(MANIFEST_FILE, 'utf8'));
const source = readFileSync(CLIENT_FILE, 'utf8');

// 1. Envelope: exactly one load() call carrying the package name.
let captured = null;
const sandbox = {
  window: { __ModuleLoader__: { load: (mod) => { captured = mod; } } },
  console,
  Symbol,
  Object,
  Array,
  String,
  Boolean,
  Number,
  JSON,
  Math,
  Error,
};
vm.createContext(sandbox);
try {
  vm.runInContext(source, sandbox, { filename: 'lib/client.js' });
} catch (err) {
  failures.push('bundle threw while evaluating: ' + String(err?.message ?? err));
}

check(captured !== null, 'bundle did not call window.__ModuleLoader__.load(...)');
if (captured !== null) {
  check(captured.id === pkg.name, `module id ${JSON.stringify(captured.id)} != package name ${JSON.stringify(pkg.name)}`);
  check(typeof captured.factory === 'function', 'load() was called without a factory function');

  // 2. The factory requires react plus the shared primitives library. It may
  //    NOT require a cordis service package: those belong in `dsh.client.inject`.
  const seen = { forms: [], valueFields: [], switches: [], segments: [], selects: [], inputs: [], folds: [], sections: [] };
  const hooks = createHookDriver();
  const buttons = [];
  const element = (type, props, key) => {
    if (type === 'button' || type === primitivesStub.Button) buttons.push(props);
    if (type === 'select') seen.selects.push(props ?? {});
    if (type === 'input') seen.inputs.push(props ?? {});
    if (props?.className?.startsWith('xiaoai_section ')) seen.sections.push({ ...props, key: key ?? props.key });
    return { type, props: props ?? {}, key: key ?? null };
  };
  const text = (children) => children;
  const primitivesStub = {
    Button: (props) => element('button', props),
    SettingsForm: (props) => {
      seen.forms.push(props);
      return element('div', { children: [props.labels?.unavailable, props.children, props.labels?.save] });
    },
    SettingsValueField: (props) => {
      seen.valueFields.push(props);
      return element('div', { children: [props.label, props.invalid ? props.invalidLabel : props.hint] });
    },
    SettingsSecretField: (props) => {
      seen.valueFields.push(props);
      return element('div', { children: [props.label, props.hint] });
    },
    Switch: (props) => {
      seen.switches.push(props);
      return element('div', { children: props.label });
    },
    SegmentedControl: (props) => {
      seen.segments.push(props);
      return element('div', { children: props.label });
    },
    Tag: (props) => element('span', { children: text(props.children) }),
    // Collapsed content only mounts after the user expands the row.
    DisclosureRow: (props) => {
      seen.folds.push(props);
      const head = element('div', { children: props.title });
      if (!props.open) return element('div', { children: [head, props.collapsedContent] });
      return element('div', { children: [head, props.children] });
    },
  };
  const shim = (specifier) => {
    if (specifier === 'react') {
      return {
        ...hooks.api,
        createElement: element,
        Fragment: Symbol('Fragment'),
      };
    }
    if (specifier === 'react/jsx-runtime') return { jsx: element, jsxs: element, Fragment: Symbol('Fragment') };
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub;
    const message = 'unexpected require(' + JSON.stringify(specifier) + ')';
    failures.push(message); // The factory may catch a failed optional import.
    throw new Error(message);
  };

  let mod = null;
  if (typeof captured.factory === 'function') {
    try {
      mod = captured.factory(shim);
    } catch (err) {
      failures.push('factory threw: ' + String(err?.message ?? err));
    }
  }
  check(Boolean(mod), 'factory did not return the client exports');

  if (mod) {
    check(typeof mod.apply === 'function', 'bundle does not export apply');
    check(Array.isArray(mod.inject) && [...mod.inject].sort().join() === 'locale,remote,remote:models,slots',
      `expected Remote namespace service remote:models, got ${JSON.stringify(mod.inject)}`);
    for (const name of ['@deepseek-ai/dsh-client-ui-plugin-manager', '@deepseek-ai/dsh-api-remotes']) {
      check(pkg.dsh?.client?.inject?.includes(name), `missing client package dependency ${name}`);
    }

    // 3. Applying the plugin must register the bundle-configuration cell the
    //    plugin manager dispatches by package name.
    const registrations = [];
    let catalogCalls = 0;
    let localeRegistrations = 0;
    const dictionaries = new Map();
    const translations = new Set();
    const ctx = {
      slots: {
        inject(name, callback) { assert.equal(name, EXPECTED_SLOT.name); callback(); return () => {}; },
        register(options, component) { registrations.push({ options, component }); return () => {}; },
      },
      locale: {
        // Mirror the real service: register() takes the dictionaries, bind()
        // resolves a key through the active language. Returning the key itself
        // (an identity bind) would hide every copy mistake from this check.
        register(ns, copy) { localeRegistrations += 1; dictionaries.set(ns, copy); return () => {}; },
        bind: (ns) => (key) => { translations.add(key); return dictionaries.get(ns)?.zh?.[key] ?? key; },
      },
      remote: { models: { catalog: async () => ++catalogCalls === 1
        ? { ok: false, error: { code: 'models/unavailable', message: 'catalog offline' } }
        : { ok: true, value: { groups: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5', name: 'GPT-5' }] }], failures: [] } } } },
      effect: (fn) => fn(),
    };
    try {
      if (typeof mod.apply === 'function') mod.apply(ctx);
    } catch (err) {
      failures.push('apply threw: ' + String(err?.message ?? err));
    }

    check(registrations.length === 1, `expected exactly 1 slot registration, got ${registrations.length}`);
    check(localeRegistrations === 1, `expected exactly 1 locale dictionary registration, got ${localeRegistrations}`);
    const first = registrations[0];
    if (first) {
      check(first.options.name === EXPECTED_SLOT.name, `slot name ${JSON.stringify(first.options.name)} != ${JSON.stringify(EXPECTED_SLOT.name)}`);
      check(first.options.key === pkg.name, `slot key ${JSON.stringify(first.options.key)} != package name ${JSON.stringify(pkg.name)}`);
      check(first.options.id === undefined, 'bundle-config slot takes "key", not "id"');
      check(typeof first.component === 'function', 'slot registration needs a component function');

      // 4. The component must build both views without throwing.
      if (typeof first.component === 'function') {
        try {
          // collectText() returns the text nodes; join them before substring checks.
          const page = collectText(first.component({ view: 'page' })).join('');
          const summary = collectText(first.component({ view: 'summary' })).join('');
          const copy = dictionaries.get('plugin.xiaoai');
          const seam = mod.__check;
          const fieldSpecs = Array.isArray(seam?.fields) ? seam.fields : [];
          check(summary.includes('小爱音箱'), 'summary view does not name the plugin');

          // Every configurable field must reach a control, so a field added to
          // lib/config.js without a client entry fails this check. The list
          // covers what the default view shows; the advanced pair is checked
          // below, because its fold starts collapsed.
          const configFields = [
            '启用插件', '音箱名称', '音箱地址', '音箱连接鉴权', '唤醒词', '语音识别后端', '会话工作区',
            '随插件启动桥接器', '日志级别',
            '启用本地 API 服务', '监听地址', '监听端口', '访问令牌凭据名',
            '对话保持时长（秒）', '连续对话', '语音合成方式', '豆包 App ID', '豆包访问令牌', '豆包音色', '豆包音频格式', '边合成边播放', '豆包语速', '唤醒应答', '退出应答', '退出词',
            '兜底播报文本', '会话键',
            '自动念出回复', '任何会话都能让小爱说话', '播报字数上限', '回复器模型', '回复器参考轮数',
            '回复器失败提示语', '审批等待提示语', '人格设定', '说话风格', '行动准则', '输出限制', '语音消息附加提示',
          ];
          for (const label of configFields) {
            check(page.includes(label), `page view is missing the field ${JSON.stringify(label)}`);
          }
          check(page.includes('自动念回复和 xiaoai_speak 都只用这里选的音色'), 'the TTS setting must identify both speech paths');
          check(page.includes('查看诊断后手动重试'), 'the TTS setting must explain what to do after a failed announcement');
          // Seven sections fold, plus the nested 高级 fold; the Doubao group is
          // rendered as a bare group of fields and is asserted below.
          check(
            seen.folds.length === 8,
            `the page should fold its 7 sections plus the 高级 fold, got ${seen.folds.length} DisclosureRow renders`,
          );
          for (const heading of ['基本', '唤醒与语音', '应答与兜底', '播报与回复器', '人格与提示词', '桥接器进程', '本地 API 服务', '运行状态']) {
            check(page.includes(heading), `page view is missing the section ${JSON.stringify(heading)}`);
          }
          const doubao = seen.sections.find(({ key }) => key === 'doubao');
          check(doubao?.className.includes('xiaoai_hidden') && doubao.children.length === 1
            && doubao.children[0].props.className === 'xiaoai_fields',
            'the gated Doubao fields must stay mounted without a second heading or fold');
          // Composite and hidden keys still need entries in the editor's field table.
          const fields = new Map(fieldSpecs.map((spec) => [spec.key, spec]));
          for (const key of Object.keys(DEFAULTS)) {
            check(fields.has(key), `missing editor field for ${key}`);
          }

          // 5. The official form frame must be driven with the shape SettingsForm
          //    documents, or the page renders its "unavailable" line instead.
          const form = seen.forms[seen.forms.length - 1];
          check(Boolean(form), 'page view did not render SettingsForm');
          if (form) {
            for (const key of ['available', 'dirty', 'invalid', 'saving', 'failed']) {
              check(typeof form.state?.[key] === 'boolean', `SettingsForm.state.${key} is missing`);
            }
            for (const label of ['unavailable', 'readOnly', 'save', 'saving', 'saveFailed']) {
              check(typeof form.labels?.[label] === 'string', `SettingsForm.labels.${label} is missing`);
            }
            check(typeof form.onSave === 'function', 'SettingsForm.onSave is missing');
            check(typeof form.onDiscard === 'function', 'SettingsForm.onDiscard is missing');
          }

          // 6. Each control must receive the props its implementation reads.
          const valueFields = seen.valueFields;
          check(valueFields.length > 0, 'no text field was rendered through SettingsValueField');
          for (const field of valueFields) {
            check(typeof field.id === 'string' && field.id.startsWith('xiaoai-'), 'a value field has no id');
            check(typeof field.label === 'string' && field.label.length > 0, 'a value field has no label');
            check(typeof field.text === 'string', `value field ${field.id} has no staged text`);
            check(typeof field.onEdit === 'function', `value field ${field.id} has no onEdit`);
            check(typeof field.resetLabel === 'string', `value field ${field.id} has no resetLabel`);
            check(typeof field.overriddenLabel === 'string', `value field ${field.id} has no overriddenLabel`);
          }
          // One switch per `kind: "boolean"` field (enabled, speakerAuth,
          // continuousConversation, autoSpeak, speakFromAnySession, autoStart,
          // silentStart, apiServerEnabled, doubaoStream).
          check(seen.switches.length === 9, `expected 9 Switch controls, got ${seen.switches.length}`);
          for (const control of seen.switches) {
            check(typeof control.checked === 'boolean', 'a Switch has no checked value');
            check(typeof control.onChange === 'function', 'a Switch has no onChange');
          }
          check(seen.segments.length === 4, `expected 4 SegmentedControl controls, got ${seen.segments.length}`);
          for (const control of seen.segments) {
            check(Array.isArray(control.options) && control.options.length >= 2, `SegmentedControl ${control.id} needs at least 2 options`);
            check(typeof control.onChange === 'function', `SegmentedControl ${control.id} has no onChange`);
          }

          // 6b. The TTS provider control carries its own option wording: both
          //     choices are translated rather than shown raw. Nothing is staged
          //     before `/config` answers, so the control starts unselected; the
          //     value it lands on is DEFAULTS.ttsProvider (`xiaoai`), which
          //     check-config.mjs holds down on the rendering side.
          const provider = seen.segments.find((control) => control.id === 'xiaoai-ttsProvider');
          check(Boolean(provider), 'page view did not render the TTS provider control');
          if (provider) {
            check(provider.value === '', `the TTS provider control should start unselected, got ${JSON.stringify(provider.value)}`);
            const options = (provider.options ?? []).map((option) => `${option.value}=${option.label}`);
            check(
              JSON.stringify(options) === JSON.stringify(['xiaoai=小爱原生', 'doubao=豆包语音合成']),
              `unexpected TTS provider options: ${JSON.stringify(options)}`,
            );
          }
          // 6b-2. The Doubao audio format offers the four formats the API can
          //       return plus "keep the config value", each translated.
          const format = seen.segments.find((control) => control.id === 'xiaoai-doubaoAudioFormat');
          check(Boolean(format), 'page view did not render the Doubao audio format control');
          if (format) {
            check(format.value === '', `the audio format control should default to the empty choice, got ${JSON.stringify(format.value)}`);
            const options = (format.options ?? []).map((option) => `${option.value}=${option.label}`);
            check(
              JSON.stringify(options) === JSON.stringify(['=沿用配置', 'auto=自动', 'pcm=PCM', 'mp3=MP3', 'ogg_opus=OGG Opus']),
              `unexpected Doubao audio format options: ${JSON.stringify(options)}`,
            );
          }
          // 6c. The other two enums keep the raw value as their label.
          const backend = seen.segments.find((control) => control.id === 'xiaoai-asrBackend');
          check(Boolean(backend), 'page view did not render the ASR backend control');
          if (backend) {
            check(
              (backend.options ?? []).every((option) => option.value === option.label),
              'an enum without optionLabels must show its raw value',
            );
          }

          // 7. Workspace IDs come from /health. A directory is a separate
          //    choice, even if its path equals a workspace's main directory.
          check(seen.selects.length === 2, `expected 2 native <select>, got ${seen.selects.length}`);
          const workspacePicker = seen.selects.find((control) => control.id === 'xiaoai-sessionWorkspaceId');
          const routePicker = seen.selects.find((control) => control.id === 'xiaoai-replyerRoute');
          check(workspacePicker?.disabled && workspacePicker.children.some(({ props }) => props.value === 'directory'),
            'before /config answers the target cannot be edited');
          check(routePicker?.children.length === 1 && routePicker.children[0].props.value === ''
            && routePicker.children[0].props.children === copy.zh['route.follow'], 'unexpected unloaded route picker');

          for (const name of ['doubaoAccessKeyCredential', 'replyerProvider', 'replyerModel', 'sessionCwd', 'sessionDirectory']) {
            check(!seen.valueFields.some(({ id }) => id === 'xiaoai-' + name), `unexpected standalone control: ${name}`);
          }
          const staleRoute = seam.routeChoices({ status: 'ready', groups: [] }, 'gone', 'model/x');
          assert.deepEqual([...staleRoute.options.at(-1).parts], ['gone', 'model/x']);

          // 8. The single-shot switch is a plain checkbox with an explanation
          //    on both languages; the page itself has no conditional logic, so
          //    the wording is what tells the user what it does.
          const conversation = fields.get('continuousConversation');
          check(conversation?.section === 'voice' && conversation.hint === 'hint.continuousConversation'
            && seen.switches.some((control) => control.label === copy.zh['field.continuousConversation'])
            && page.includes(copy.zh[conversation.hint]), 'missing continuous-conversation switch or hint');

          // The dictionary parity check below also covers the English wording.
          for (const code of DIAGNOSTIC_CODES) {
            check(copy.zh[`diagnostic.${code}`]?.trim(), `missing diagnostic wording for ${code}`);
          }

          // The mounted editor exercises a failed read followed by retry.
          assert.equal(routePicker.disabled, false);
          const hint = (status, groups = [], failures = []) => seam.routeHintFor({ status, groups, failures }, 'base');
          for (const [groups, failures, expected] of [
            [['model'], [], 'base'], [['model'], ['provider'], copy.zh['route.partial']],
            [[], [], copy.zh['route.empty']], [[], ['provider'], copy.zh['route.empty']],
          ]) assert.equal(hint('ready', groups, failures), expected);
          assert.equal(hint('loading'), copy.zh['route.loading']);
          for (const state of ['error', 'unavailable']) assert.equal(hint(state), 'base');

          // 12. Copy parity and the dead-hint guard. Every user-visible string
          //     lives in the two inline dictionaries, and a key that only one
          //     language carries (or that no control ever shows) is invisible
          //     until someone reads the page in that language.
          const zhKeys = Object.keys(copy?.zh ?? {}).sort();
          const enKeys = Object.keys(copy?.en ?? {}).sort();
          check(zhKeys.length > 0, 'the bundle must register its zh dictionary');
          check(
            JSON.stringify(zhKeys) === JSON.stringify(enKeys),
            'the zh and en dictionaries must carry the same keys',
          );
          // Structural rather than counted: `fields` is the bundle's own FIELDS
          // table, so a hint whose only reference moved behind `render: false`
          // (or was deleted outright) shows up here even though the rendered
          // snapshot never mentions the field. A hint key is live when a drawn
          // field asks for it, or when a component translates it by name: the
          // Doubao token row lives in a `hidden: true` entry and the empty-field
          // fallback is rendered from code, so both are reached that way.
          const drawnHints = new Set(
            fieldSpecs
              .filter((spec) => spec.render !== false && typeof spec.hint === 'string')
              .map((spec) => spec.hint),
          );
          const deadHints = zhKeys.filter(
            (key) => key.startsWith('hint.') && !drawnHints.has(key) && !translations.has(key),
          );
          check(
            deadHints.length === 0,
            `settings wording exists but no drawn control can show it: ${JSON.stringify(deadHints)}`,
          );
          const missingHints = [
            ...new Set(fieldSpecs.filter((spec) => typeof spec.hint === 'string').map((spec) => spec.hint)),
          ].filter((key) => !zhKeys.includes(key) || !enKeys.includes(key));
          check(
            missingHints.length === 0,
            `a control asks for wording the dictionaries do not carry: ${JSON.stringify(missingHints)}`,
          );
          // The autoSpeak hint has to stay true to what that switch silences.
          // lib/auto-speak.js speaks the approval line even with autoSpeak off
          // (the switch only suppresses the assistant's own reply), and
          // scripts/check-speak.mjs pins that behaviour, so a hint promising a
          // silent speaker would be contradicted by the same release.
          check(
            /审批/.test(String(copy?.zh?.['hint.autoSpeak'] ?? ''))
              && /approval/i.test(String(copy?.en?.['hint.autoSpeak'] ?? '')),
            'the autoSpeak hint must say that the approval line is spoken whether the switch is on or off',
          );
          // translate() falls back to the key itself when the zh dictionary has
          // no wording for it, so a raw "hint." on the page means a control is
          // showing a key instead of an explanation.
          check(!page.includes('hint.') && !summary.includes('hint.'), 'a control shows a hint key instead of its wording');
          for (const key of zhKeys) {
            check(String(copy.en[key] ?? '').length > 0, `the en dictionary is missing wording for ${JSON.stringify(key)}`);
          }
          await verifyEditor({ first, seen, hooks, buttons, copy });
        } catch (err) {
          failures.push('component check failed: ' + String(err?.stack ?? err));
        }
      }
    }
  }
}

/** Persist hook slots between renders and run committed effects in dependency order. */
function createHookDriver() {
  let mounted = false, cursor = 0;
  const cells = [], effects = [];
  const slot = () => cells[cursor++] ??= {};
  const changed = (prev, deps) => !prev || !deps || deps.some((v, i) => !Object.is(v, prev[i]));
  const api = {
    useState(initial) {
      const cell = mounted ? slot() : {};
      if (!('value' in cell)) cell.value = typeof initial === 'function' ? initial() : initial;
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next; }];
    },
    useRef(initial) { return mounted ? (slot().ref ??= { current: initial }) : { current: initial }; },
    useCallback(fn, deps) {
      if (!mounted) return fn;
      const cell = slot();
      if (changed(cell.deps, deps)) { cell.fn = fn; cell.deps = deps; }
      return cell.fn;
    },
    useEffect(fn, deps) {
      if (!mounted) return;
      const cell = slot();
      if (changed(cell.deps, deps)) {
        cell.deps = deps;
        effects.push(() => { cell.cleanup?.(); cell.cleanup = fn(); });
      }
    },
  };
  return {
    api, mount() { mounted = true; }, begin() { cursor = 0; }, commit() { effects.splice(0).forEach((run) => run()); },
    unmount() { cells.splice(0).forEach((cell) => cell.cleanup?.()); mounted = false; },
  };
}

async function verifyEditor({ first, seen, hooks, buttons, copy }) {
  let revision = 1, readError = false, denied = false, denyWrite = false;
  const user = { deviceName: 'kitchen', apiServerPort: 9092, replyerProvider: 'acme', replyerModel: 'm1' };
  const base = { ...DEFAULTS };
  const posts = [];
  let credentialWrite;
  const groups = ['ws1', 'ws2'].map((id) => ({ id, path: '/studio', title: 'Studio' }));
  const health = {
    workspaceRegistryReady: true, workspaces: groups, bridge: { restarts: 1 },
    bridgeApi: { state: 'connected', url: 'http://127.0.0.1:9092', auth: 'bearer' },
    diagnostics: [{ code: 'bridge-timeout' }],
  };
  const response = (status, body) => ({ ok: status === 200, status, json: async () => body });
  sandbox.fetch = async (url, init) => {
    if (denied || (denyWrite && init.method === 'POST')) return response(403, { ok: false, error: 'host owner identity required' });
    if (url === '/plugin/xiaoai/health') return response(200, { ok: true, health: { ...health } });
    if (url !== '/plugin/xiaoai/config') {
      if (init.method === 'POST') credentialWrite = { url, body: JSON.parse(init.body) };
      return response(200, { ok: true });
    }
    if (init.method !== 'POST') return readError ? response(503, { ok: false, error: 'offline' })
      : response(200, { ok: true, descriptor: { value: { ...base, ...user }, base: { ...base }, user: { ...user }, revision } });
    const request = JSON.parse(init.body);
    posts.push(request);
    if (request.revision !== revision) return response(409, { ok: false });
    for (const op of request.ops) {
      if (op.op === 'unset') delete user[op.path[0]];
      else user[op.path[0]] = op.value;
    }
    revision++;
    return response(200, { ok: true });
  };
  hooks.mount();
  const render = () => {
    hooks.begin();
    for (const rows of Object.values(seen)) rows.length = 0;
    buttons.length = 0;
    const text = collectText(first.component({ view: 'page' })).join('');
    hooks.commit();
    return text;
  };
  const tick = async () => { await new Promise(setImmediate); return render(); };
  const field = (key) => seen.valueFields.find((row) => row.id === 'xiaoai-' + key);
  const form = () => seen.forms[0];
  const action = (label) => buttons.find((button) => button.children === label).onClick();
  const rename = (text) => { field('deviceName').onEdit(text); render(); };
  const writeName = (value) => ({ op: 'set', path: ['deviceName'], value });
  render();
  assert.equal(form().state.available, false);
  const page = await tick();
  for (const key of ['status.api', 'status.api.connected', 'status.apiUrl', 'status.apiAuth', 'status.auth.bearer',
    'status.token', 'status.watchdog', 'status.lastError', 'status.diagnostics', 'diagnostic.bridge-timeout']) {
    assert.ok(page.includes(copy.zh[key]), `status card is missing ${key}`);
  }
  const workspace = () => seen.selects.find((s) => s.id === 'xiaoai-sessionWorkspaceId');
  assert.ok(workspace(), 'the target picker must bind to sessionWorkspaceId, not sessionCwd');
  const option = (value) => workspace().children.find(({ props }) => props.value === value)?.props;
  for (const { id, path, title } of groups) {
    const label = option('workspace:' + id)?.children;
    assert.ok([id, path, title].every((part) => label?.includes(part)), `indistinguishable workspace ${id}`);
  }
  assert.equal(workspace().value, '');
  assert.ok(!option('/studio'), 'a path is not a workspace ID');
  const picker = () => seen.selects.find((s) => s.id === 'xiaoai-replyerRoute');
  assert.equal(picker().disabled, true, 'a rejected catalogue is not an empty list');
  assert.ok(page.includes(copy.zh['route.failed'] + 'models/unavailable: catalog offline'));
  action(copy.zh['route.retry']);
  await tick();
  assert.equal(picker().disabled, false);
  const group = picker().children.find((node) => node.type === 'optgroup' && node.props.label === 'OpenAI');
  assert.ok(group?.props.children.some(({ props }) => props.value === 'openai/gpt-5' && props.children === 'GPT-5'));
  assert.equal(picker().value, 'acme/m1');
  assert.ok(picker().children.some(({ props }) => props.value === 'acme/m1' && props.children.includes(copy.zh['route.stale'])));
  const advanced = seen.folds.find((fold) => fold.title === '高级');
  assert.equal(advanced.open, false);
  advanced.onToggle(); render();
  assert.equal(field('bridgeDir').label, '桥接器目录');
  assert.equal(field('pythonPath').label, 'Python 解释器');
  assert.equal(form().state.available, true);
  assert.equal(field('deviceName').text, 'kitchen');
  assert.equal(field('apiServerPort').text, '9092');
  assert.equal(form().state.dirty, false);
  assert.equal(form().state.invalid, false);
  form().onSave(); assert.equal(posts.length, 0);

  // The password control submits directly, never through the settings draft.
  const token = seen.inputs.find(({ id }) => id === 'xiaoai-doubaoAccessKey');
  assert.equal(token.type, 'password');
  token.onChange({ target: { value: 'test' } }); render();
  action(copy.zh['credential.save']); await tick();
  assert.deepEqual(credentialWrite, { url: '/plugin/xiaoai/credential/doubao', body: { value: 'test' } });
  assert.equal(form().state.dirty, false);

  rename('office'); user.apiServerPort = 9100; revision++;
  form().onSave(); await tick();
  assert.equal(field('apiServerPort').text, '9100');
  assert.equal(field('deviceName').text, 'office');
  form().onSave(); await tick();
  assert.deepEqual(posts.slice(-2), [1, 2].map((revision) => ({ revision, ops: [writeName('office')] })));
  assert.equal(form().state.dirty, false);

  for (const keep of [false, true]) {
    rename('local'); user.deviceName = 'remote-' + keep; revision++;
    form().onSave(); await tick();
    assert.equal(form().state.invalid, true);
    const count = posts.length;
    form().onSave(); assert.equal(posts.length, count);
    action(keep ? '保留我的修改' : '采用已保存值'); render();
    assert.equal(form().state.invalid, false);
    assert.equal(field('deviceName').text, keep ? 'local' : user.deviceName);
    assert.equal(form().state.dirty, keep);
    if (keep) { form().onSave(); await tick(); assert.deepEqual(posts.at(-1).ops, [writeName('local')]); }
  }
  field('apiServerPort').onEdit('oops'); render();
  health.diagnostics = [];
  action(copy.zh['status.refresh']);
  assert.ok((await tick()).includes(copy.zh['status.noErrors']));
  assert.equal(field('apiServerPort').text, 'oops');
  assert.equal(form().state.invalid, true);
  form().onDiscard(); render();
  field('apiServerPort').onReset(); render();
  assert.equal(field('apiServerPort').text, String(DEFAULTS.apiServerPort));
  form().onSave(); await tick();
  assert.deepEqual(posts.at(-1).ops, [{ op: 'unset', path: ['apiServerPort'] }]);

  const pick = (value) => { picker().onChange({ target: { value } }); render(); };
  pick('openai/gpt-5'); form().onSave(); await tick();
  assert.equal(picker().value, 'openai/gpt-5');
  assert.deepEqual(posts.at(-1).ops, [
    { op: 'set', path: ['replyerProvider'], value: 'openai' }, { op: 'set', path: ['replyerModel'], value: 'gpt-5' },
  ]);
  pick(''); form().onSave(); await tick();
  assert.deepEqual(posts.at(-1).ops, ['replyerProvider', 'replyerModel'].map((key) => ({ op: 'unset', path: [key] })));

  const refresh = () => { action(copy.zh['status.refresh']); return tick(); };
  const save = () => { form().onSave(); return tick(); };
  const directory = () => seen.inputs.find((row) => row.id === 'xiaoai-sessionDirectory');
  const change = (control, value) => { control.onChange({ target: { value } }); return render(); };
  const choose = (value) => { assert.ok(option(value)); return change(workspace(), value); };
  const remount = () => { hooks.unmount(); hooks.mount(); render(); return tick(); };
  const targetKeys = ['sessionWorkspaceId', 'sessionDirectory', 'sessionCwd'];
  const target = () => targetKeys.map((key) => user[key] ?? base[key] ?? '');
  const saveOther = async () => {
    const before = target(), name = 'speaker-' + revision;
    rename(name); await save();
    assert.deepEqual(posts.at(-1).ops, [writeName(name)]);
    assert.deepEqual(target(), before);
  };
  user.sessionCwd = '/studio'; revision++;
  assert.match(await refresh(), /多个工作区.*重新选择/);
  assert.equal(workspace().value, 'legacy');
  assert.ok(option('legacy').children.includes('/studio'));
  await saveOther();
  choose('workspace:ws2'); assert.equal(form().state.dirty, true);
  await save();
  assert.deepEqual(target(), ['ws2', '', '']);
  assert.equal(form().state.dirty, false);
  await remount(); assert.equal(workspace().value, 'workspace:ws2');
  choose('workspace:ws1'); assert.equal(form().state.dirty, true);
  choose('workspace:ws2'); assert.equal(form().state.dirty, false);
  choose('directory');
  for (const value of ['', 'relative', 'C:relative']) {
    const count = posts.length;
    change(directory(), value); assert.equal(form().state.invalid, true);
    form().onSave(); assert.equal(posts.length, count);
  }
  for (const value of ['D:\\My Project', '/studio']) {
    change(directory(), value); assert.equal(form().state.invalid, false);
    await save(); await remount();
    assert.equal(workspace().value, 'directory'); assert.equal(directory().value, value);
    assert.deepEqual(target(), ['', value, '']);
  }
  choose('workspace:ws2'); await save();
  assert.deepEqual(target(), ['ws2', '', '']);
  health.workspaces = groups.slice(0, 1);
  assert.match(await refresh(), /失效.*ws2/);
  assert.equal(workspace().value, 'workspace:ws2');
  await saveOther();
  action(copy.zh['form.reset']); render(); assert.equal(workspace().value, '');
  action(copy.zh['form.undo']); render(); assert.equal(workspace().value, 'workspace:ws2');
  choose(''); await save(); assert.deepEqual(target(), ['', '', '']);
  health.workspaces = [];
  assert.match(await refresh(), /暂无工作区.*暂停新建/);
  health.workspaceRegistryReady = false;
  assert.match(await refresh(), /工作区列表暂不可用/);
  health.workspaceRegistryReady = true; health.workspaces = groups.slice(0, 1);
  user.sessionCwd = '/studio'; revision++;
  assert.match(await refresh(), /旧路径.*唯一匹配/);
  assert.equal(workspace().value, 'legacy');
  user.sessionCwd = '/elsewhere'; revision++;
  assert.match(await refresh(), /旧路径.*独立目录/);
  await saveOther();

  // Two clients switching different members of the same target must not merge.
  choose('workspace:ws1'); delete user.sessionCwd; user.sessionDirectory = '/remote'; revision++;
  assert.ok((await save()).includes('/remote'));
  assert.equal(form().state.invalid, true);
  action(copy.zh['state.useRemote']); render(); assert.equal(directory().value, '/remote');
  choose('workspace:ws1'); user.sessionDirectory = '/new'; revision++;
  await save(); action(copy.zh['state.keepMine']); render(); await save();
  assert.deepEqual(target(), ['ws1', '', '']);

  base.sessionCwd = '/inherited'; delete user.sessionWorkspaceId; revision++;
  await refresh(); choose('workspace:ws1'); await save();
  assert.deepEqual(target(), ['ws1', '', ''], 'unset must not resurrect an inherited target');

  denyWrite = true; choose('directory'); change(directory(), '/manual');
  await save(); assert.equal(form().state.failed, true);
  assert.match(form().labels.saveFailed, /权限/);
  assert.equal(directory().value, '/manual'); assert.deepEqual(target(), ['ws1', '', '']);
  denyWrite = false; await save(); assert.deepEqual(target(), ['', '/manual', '']);
  denied = true; assert.match(await refresh(), /权限/); assert.equal(form().state.available, false);
  denied = false; await remount(); assert.equal(directory().value, '/manual');
  rename('study'); readError = true; action(copy.zh['status.refresh']);
  assert.ok((await tick()).includes('offline'));
  assert.equal(field('deviceName').text, 'study');
  assert.equal(form().state.available, true);
}

/** Flatten the stubbed element tree into its visible text. */
function collectText(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) collectText(child, out); return out; }
  if (typeof node === 'object' && node.props) {
    // Function elements are our primitives stubs: render them so their own
    // labels (passed as props, not children) join the visible text.
    if (typeof node.type === 'function') return collectText(node.type(node.props), out);
    if (node.props.children !== undefined) collectText(node.props.children, out);
    return out;
  }
  return out;
}

// 7. Package display name and description are localized through locale/*.json:
//    dsh-app-boot resolves `<specifier>/locale/en.json` through the Node
//    resolver, then reads every sibling `*.json` as one language dictionary.
//    Without the exports entry the resource is invisible and the Plugins page
//    falls back to the raw package name.
const LOCALE_DIR = join(PACKAGE_ROOT, 'locale');
let localeNames = [];
try {
  localeNames = readdirSync(LOCALE_DIR).filter((name) => name.endsWith('.json')).sort();
} catch {
  failures.push('locale/ directory is missing (the Plugins page will show the raw package name)');
}
check(localeNames.includes('en.json'), 'locale/en.json is the anchor dsh-app-boot resolves first');
check(localeNames.includes('zh.json'), 'locale/zh.json is missing the Chinese display name');
for (const name of localeNames) {
  const language = name.slice(0, -5);
  check(
    /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(language),
    `locale/${name} must use a language id as its filename`,
  );
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(join(LOCALE_DIR, name), 'utf8'));
  } catch (err) {
    failures.push(`locale/${name} is not valid JSON: ` + String(err?.message ?? err));
    continue;
  }
  const meta = parsed && typeof parsed === 'object' ? parsed.meta : undefined;
  check(meta && typeof meta === 'object', `locale/${name} must carry a "meta" object`);
  for (const field of ['title', 'description']) {
    const value = meta?.[field];
    check(
      typeof value === 'string' && value.trim() !== '',
      `locale/${name}: meta.${field} must be a non-empty string`,
    );
  }
}
check(
  typeof pkg.exports?.['./locale/*'] === 'string',
  'package.json exports must expose "./locale/*" or the resolver cannot reach the dictionaries',
);
check(
  Array.isArray(pkg.files) && pkg.files.includes('locale/'),
  'package.json files must include "locale/" so the dictionaries ship',
);

if (failures.length > 0) {
  console.error('client bundle check FAILED:');
  for (const failure of failures) console.error('  - ' + failure);
  process.exit(1);
}
console.log('client bundle check OK: id=' + pkg.name + ', slot=' + EXPECTED_SLOT.name + ' key=' + pkg.name);
