/**
 * Automatic speaking.
 *
 * A voice turn has to end in sound, and the agent's own text is not what should
 * come out of the speaker (see {@link module:dsh-xiaoai-bridge/replyer}). This
 * module watches one session's events and decides, per turn, what the speaker
 * says:
 *
 * - `user/message` is not read here: the bridge already posts each recognized
 *   utterance to `/asr`, and that call is what opens a turn.
 * - `assistant/message` only records a draft. A turn can contain several
 *   assistant messages (one per step), and the last text-bearing one is the one
 *   the user should hear — the same "newest text wins, committed at `turn/end`"
 *   rule the harness uses for its own turn previews.
 * - `tool/call` discards superseded text. The executing tool owns its reservation.
 * - `approval/asked` speaks the approval line right away and drops the draft:
 *   nothing has been answered yet, and the payload belongs on the screen. That
 *   one line is what the tool contract promises (see
 *   `skills/xiaoai-speak/SKILL.md` rule 3), so unlike a reply it is not the
 *   `autoSpeak` switch's to silence.
 * - `turn/end` is the only moment anything is spoken, so a reply never starts
 *   while the agent is still working.
 *
 * Everything is keyed by session id, which is the same identity the tool
 * execution context carries, so manual and automatic speaking share one
 * "already said this turn" flag.
 * @module dsh-xiaoai-bridge/auto-speak
 */

import { SPEAK_TOOL_NAME } from './tools.js';
import { truncateSpokenText } from './replyer.js';

/** Fallback failure line when the setting is empty. */
export const DEFAULT_FAILURE_TEXT = '回复器调用失败';

/** Fallback approval line when the setting is empty. */
export const DEFAULT_APPROVAL_TEXT = '需要你到电脑上确认一下';

/** @param {unknown} err @returns {string} a bounded message string */
function messageOf(err) {
  return String(err?.message ?? err).slice(0, 300);
}

/** @param {unknown} value @returns {string} trimmed string, '' when absent */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Create the automatic speaker.
 *
 * @param {object} options
 * @param {() => object} options.getConfig live settings projection
 * @param {object} options.bridge bridge API client (`playText`)
 * @param {object} options.replyer reply generator
 * @param {object} [options.spokenLog] appended-line log
 * @param {(sessionId: string) => ({provider?: string, model?: string})} [options.sessionRoute] the
 *   session's own model route, used when the settings do not override it
 * @param {object} [options.logger] host logger
 * @returns {object} auto-speak handle
 */
export function createAutoSpeak({ getConfig, bridge, replyer, spokenLog, sessionRoute, logger }) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  /** @type {Map<string, object>} per-session turn state */
  const turns = new Map();
  // Tool calls can run without a voice turn (global exposure). Track actual
  // work independently, including the time spent waiting for bridge startup.
  const active = new Set();

  async function runPlayback(sessionId, run) {
    signal.throwIfAborted();
    const controller = new AbortController();
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const task = { sessionId, controller, done };
    active.add(task);
    try {
      return await run(controller.signal);
    } finally {
      active.delete(task);
      finish();
    }
  }

  async function stop(sessionId) {
    const state = turns.get(sessionId);
    if (state) state.pending = null;
    turns.delete(sessionId);
    const tasks = [...active].filter(task => task.sessionId === sessionId);
    for (const task of tasks) task.controller.abort();
    await Promise.all(tasks.map(task => task.done));
  }

  /**
   * @param {string} sessionId session key
   * @param {string} [deviceKey] device key, when known
   * @returns {object} the session's state, created on first use
   */
  function ensureState(sessionId, deviceKey) {
    let state = turns.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        deviceKey: deviceKey ?? '',
        history: [],
        awaiting: false,
        draft: '',
        toolCalled: false,
        claimed: false,
        speaking: false,
        pending: null,
        approvalAnnounced: false,
      };
      turns.set(sessionId, state);
    }
    if (deviceKey) state.deviceKey = deviceKey;
    return state;
  }

  /**
   * Remember one line of the conversation for the reply generator, keeping at
   * most `replyerHistoryTurns` exchanges.
   *
   * @param {object} state session state
   * @param {'user'|'assistant'} role who said it
   * @param {string} body what was said
   * @returns {void}
   */
  function pushHistory(state, role, body) {
    const cfg = getConfig();
    const turns_ = Math.floor(Number(cfg?.replyerHistoryTurns ?? 0));
    if (!Number.isFinite(turns_) || turns_ <= 0) {
      state.history.length = 0;
      return;
    }
    const value = text(body);
    if (value.length === 0) return;
    state.history.push({ role, text: value });
    const cap = turns_ * 2;
    while (state.history.length > cap) state.history.shift();
  }

  /**
   * Write one spoken line to the log and to the reply generator's history.
   *
   * @param {object} input
   * @param {string} [input.sessionId] session key
   * @param {string} [input.deviceKey] device key
   * @param {string} input.intent what the agent meant
   * @param {string} input.spoken what the speaker said
   * @param {string} input.source `replyer` | `tool` | `failure` | `raw` | `approval`
   * @param {string} [input.provider] model provider
   * @param {string} [input.model] model id
   * @param {string} [input.degraded] the replyer's stream ended with this failure
   *   code after the text had already read as finished (`replyer.js`), so the
   *   line sounding right does not mean the model call was clean. Omitted from
   *   the record entirely when absent, which keeps the record shape of every
   *   ordinary line unchanged.
   * @returns {Promise<void>} resolves when the log write settled
   */
  async function noteSpoken({ sessionId, deviceKey, intent, spoken, source, provider = '', model = '', degraded = '' }) {
    const state = sessionId ? turns.get(sessionId) : null;
    if (state) pushHistory(state, 'assistant', spoken);
    const record = {
      status: 'accepted',
      time: new Date().toISOString(),
      device: deviceKey || state?.deviceKey || '',
      intent,
      spoken,
      provider,
      model,
      source,
    };
    if (degraded) record.degraded = degraded;
    await spokenLog?.write?.(record);
  }

  /**
   * Speak one turn's reply.
   *
   * @param {object} state session state
   * @param {string} intent the agent's own text for this turn
   * @param {AbortSignal} signal session playback lifetime
   * @returns {Promise<void>} resolves when the line was handed to the speaker
   */
  async function speakTurn(state, intent, signal) {
    const cfg = getConfig();
    const generated = await replyer.generate({
      intent,
      history: state.history,
      cfg,
      signal,
      fallbackRoute: sessionRoute?.(state.sessionId) ?? null,
    });
    if (signal.aborted) return;

    let spoken = '';
    let source = 'replyer';
    let provider = '';
    let model = '';
    if (generated.ok) {
      spoken = generated.text;
      provider = generated.provider ?? '';
      model = generated.model ?? '';
    } else if (generated.reason === 'no-route') {
      // No route is a settings gap, not a broken reply generator: saying the
      // failure line here would hide a working agent behind a config mistake.
      spoken = truncateSpokenText(intent, cfg?.spokenMaxChars);
      source = 'raw';
      logger?.warn?.('dsh-xiaoai-bridge: no model route for the reply generator; speaking the agent text as-is');
    } else {
      spoken = text(cfg?.replyerFailureText) || DEFAULT_FAILURE_TEXT;
      source = 'failure';
      logger?.warn?.(`dsh-xiaoai-bridge: reply generator failed (${generated.error}); speaking the failure line`);
    }
    if (spoken.length === 0) return;
    await playSpoken(state, { intent, spoken, source, provider, model, degraded: text(generated.degraded) }, signal);
  }

  /**
   * Hand one already-final line to the speaker and record it.
   *
   * @param {object} state session state
   * @param {object} input
   * @param {string} input.intent what the line answers
   * @param {string} input.spoken the exact words to speak
   * @param {string} input.source where the words came from
   * @param {string} [input.provider] model provider
   * @param {string} [input.model] model id
   * @param {string} [input.degraded] the replyer's degraded stream code, when there was one
   * @param {AbortSignal} signal session playback lifetime
   * @returns {Promise<void>} resolves when playback was handed over
   */
  async function playSpoken(state, { intent, spoken, source, provider = '', model = '', degraded = '' }, signal) {
    const played = await bridge.playText(spoken, signal);
    if (signal.aborted) return;
    if (!played?.ok) {
      logger?.warn?.(`dsh-xiaoai-bridge: auto speak failed: ${messageOf(played?.error ?? 'playback refused')}`);
      return;
    }
    logger?.info?.(`dsh-xiaoai-bridge[${state.deviceKey}] accepted (${source}): ${spoken.slice(0, 200)}`);
    await noteSpoken({ sessionId: state.sessionId, deviceKey: state.deviceKey, intent, spoken, source, provider, model, degraded });
  }

  /**
   * Put one line at the head of this session's queue and start draining.
   *
   * @param {object} state session state
   * @param {{intent: string, verbatim?: string, source?: string}} job the line to speak
   * @returns {void}
   */
  function queue(state, job) {
    state.pending = job;
    if (!state.speaking) void runPlayback(state.sessionId, signal => drain(state, signal));
  }

  /**
   * Speak anything queued for this session, one line at a time. A turn that
   * ends while a line is still playing replaces the queue instead of stacking:
   * only the newest reply is worth hearing.
   *
   * The queue is per session on purpose: ordering ACROSS sessions belongs to
   * the bridge, not here. Every playback goes through the one lock and the
   * bounded queue in `POST /api/play/text`
   * (bridge/core/services/api_server.py), so two sessions speaking at once are
   * serialised there and the excess is refused with 503 instead of stacking.
   *
   * @param {object} state session state
   * @param {AbortSignal} signal session playback lifetime
   * @returns {Promise<void>} resolves when the queue drained
   */
  async function drain(state, signal) {
    state.speaking = true;
    try {
      while (!signal.aborted && state.pending !== null) {
        const job = state.pending;
        state.pending = null;
        // `autoSpeak` gates the replies this module composes on its own. The
        // approval line is not one of them: it announces that a tool is blocked
        // on the screen, which the skill promises unconditionally
        // (skills/xiaoai-speak/SKILL.md rule 3). Only that source skips the gate.
        try {
          if (job.source !== 'approval' && !getConfig()?.autoSpeak) continue;
          if (job.verbatim) await playSpoken(state, { intent: job.intent, spoken: job.verbatim, source: job.source }, signal);
          else await speakTurn(state, job.intent, signal);
        } catch (err) {
          if (signal.aborted) return;
          logger?.warn?.(`dsh-xiaoai-bridge: auto speak failed: ${messageOf(err)}`);
        }
      }
    } finally {
      state.speaking = false;
    }
  }

  return {
    /** Shared with proactive playback, which can outlive its tool registration. */
    signal,
    runPlayback,
    stop,

    /**
     * Open a turn: the bridge just delivered a recognized utterance.
     *
     * @param {object} input
     * @param {string} [input.sessionId] session key
     * @param {string} [input.deviceKey] device key
     * @param {string} [input.text] what the user said
     * @returns {void}
     */
    onUtterance({ sessionId, deviceKey, text: utterance }) {
      if (signal.aborted || !sessionId) return;
      const state = ensureState(sessionId, deviceKey);
      state.awaiting = true;
      state.draft = '';
      state.toolCalled = false;
      state.claimed = false;
      state.approvalAnnounced = false;
      pushHistory(state, 'user', utterance);
    },

    /**
     * Record a text-bearing assistant message as this turn's draft.
     *
     * @param {string} sessionId session key
     * @param {string} body assistant text
     * @returns {void}
     */
    onAssistantText(sessionId, body) {
      if (!sessionId) return;
      const state = turns.get(sessionId);
      if (!state || !state.awaiting || state.toolCalled) return;
      const value = text(body);
      if (value.length === 0) return;
      state.draft = value;
    },

    /**
     * Notice that the agent used the speaker itself.
     *
     * @param {string} sessionId session key
     * @param {string} name tool name
     * @returns {void}
     */
    onToolCall(sessionId, name) {
      if (!sessionId || name !== SPEAK_TOOL_NAME) return;
      const state = turns.get(sessionId);
      if (!state) return;
      state.draft = '';
    },

    /**
     * A tool call is waiting for the user to approve something on screen.
     *
     * The approval payload is never read out — the speaker says the one line
     * that tells the user where to go, and nothing else. Whatever the agent had
     * written before asking is dropped with it: the user has not acted yet, so
     * that text is not an answer to anything. The turn itself stays open, so the
     * post-approval text becomes the draft and is spoken at `turn/end`.
     *
     * One line per turn: two tools blocked in the same step are still one walk
     * to the computer.
     *
     * @param {string} sessionId session key
     * @param {object} [data] `approval/asked` payload
     * @returns {void}
     */
    onApprovalAsked(sessionId, data) {
      if (!sessionId) return;
      const state = turns.get(sessionId);
      if (!state) return;
      if (state.approvalAnnounced) {
        logger?.debug?.('dsh-xiaoai-bridge: another approval in the same turn; the user is already on their way');
        return;
      }
      state.approvalAnnounced = true;
      state.draft = '';
      const name = text(data?.toolName);
      logger?.info?.(`dsh-xiaoai-bridge[${state.deviceKey}]: approval asked for ${name || 'a tool'}; asking the user to confirm on screen`);
      const spoken = text(getConfig()?.approvalText) || DEFAULT_APPROVAL_TEXT;
      queue(state, { intent: name ? `approval: ${name}` : 'approval', verbatim: spoken, source: 'approval' });
    },

    /**
     * Close a turn: this is the moment the speaker talks.
     *
     * @param {string} sessionId session key
     * @returns {void}
     */
    onTurnEnd(sessionId) {
      if (!sessionId) return;
      const state = turns.get(sessionId);
      if (!state) return;
      // A turn boundary is also where the next approval earns a fresh line.
      state.approvalAnnounced = false;
      if (!state.awaiting) return;
      const intent = state.draft;
      const toolCalled = state.toolCalled;
      state.awaiting = false;
      state.draft = '';
      state.toolCalled = false;
      state.claimed = false;
      if (intent.length === 0) return;
      if (toolCalled) {
        logger?.debug?.('dsh-xiaoai-bridge: xiaoai_speak handled this turn; the drafted text is dropped');
        return;
      }
      if (!getConfig()?.autoSpeak) {
        logger?.debug?.('dsh-xiaoai-bridge: autoSpeak is off; not speaking this turn');
        return;
      }
      queue(state, { intent });
    },

    /**
     * Reserve this turn's single spoken line for the `xiaoai_speak` tool.
     *
     * @param {string} [sessionId] session key
     * @returns {{allowed: boolean, reason?: string}} whether the tool may speak
     */
    claimToolSpeak(sessionId) {
      const state = sessionId ? turns.get(sessionId) : null;
      // No tracked turn (a desktop session, or the first call before any
      // utterance): nothing to deduplicate against.
      if (!state || !state.awaiting) return { allowed: true };
      // A `tool/call` event arrives before the tool body runs, so `toolCalled`
      // is already true on the first call; only `claimed` marks a spoken line.
      if (state.claimed) return { allowed: false, reason: 'already' };
      const owner = Symbol('tool playback');
      state.claimed = owner;
      state.toolCalled = true;
      state.draft = '';
      return { allowed: true, owner };
    },

    /** Only the original execution may release a live turn reservation. */
    releaseToolSpeak(sessionId, owner) {
      const state = turns.get(sessionId);
      if (!owner || !state?.awaiting || state.claimed !== owner) return;
      state.claimed = false;
      state.toolCalled = false;
      logger?.debug?.('dsh-xiaoai-bridge: xiaoai_speak did not speak; the turn may speak again');
    },

    /** @see noteSpoken */
    noteSpoken,

    /**
     * A read-only view of the tracked turns, for the log and for tests.
     *
     * @returns {Array<object>} one summary per session
     */
    snapshot() {
      return [...turns.values()].map((state) => ({
        sessionId: state.sessionId,
        deviceKey: state.deviceKey,
        awaiting: state.awaiting,
        toolCalled: state.toolCalled,
        claimed: Boolean(state.claimed),
        pending: state.pending !== null,
        history: state.history.length,
      }));
    },

    /** Pending drains hold their state even after it leaves the map. */
    async dispose() {
      lifetime.abort(new Error('xiaoai_speak: 插件已卸载'));
      turns.clear();
      const tasks = [...active];
      for (const task of tasks) task.controller.abort(signal.reason);
      await Promise.all(tasks.map(task => task.done));
    },
  };
}
