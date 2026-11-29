import { createActivityTracker, createParser, excerpt } from '../observation.mjs';
import { resolveDshModelAndEffort, writeDshModelPatchFile } from './dsh-protocol.mjs';

export { resolveDshModelAndEffort, writeDshModelPatchFile } from './dsh-protocol.mjs';

const TERMINAL_DSH_TYPES = new Set(['final', 'result', 'done', 'turn/end']);
const TEXT_DSH_TYPES = new Set(['text', 'message', 'assistant_message', 'assistant/message']);
const TOOL_CALL_DSH_TYPES = new Set(['tool_call', 'tool/call']);
const TOOL_RESULT_DSH_TYPES = new Set(['tool_result', 'tool/result']);

function extractDshTouchedFiles(toolName, input) {
  if (!/write|edit|patch/i.test(String(toolName || '')) || !input || typeof input !== 'object') {
    return [];
  }
  const candidate = input.path || input.file_path || input.filePath;
  return typeof candidate === 'string' && candidate ? [candidate] : [];
}

function extractDshTextPayload(event) {
  for (const key of ['text', 'result', 'response', 'answer', 'output', 'content']) {
    if (typeof event?.[key] === 'string') return event[key];
  }
  return null;
}

function cleanDshStderr(stderr) {
  return String(stderr || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l && !l.startsWith('dsh: reasoning:'))
    .join('\n');
}

function pickDshErrorText(candidates, fallback = 'DeepSeek Harness turn ended with error.') {
  for (const raw of candidates) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (text) return text;
  }
  return fallback;
}

function extractDshTerminalError(event, priorError = null) {
  const fallback = priorError || 'DeepSeek Harness turn ended with error.';
  if (event?.reason?.kind === 'error') {
    return pickDshErrorText(
      [event.reason.error, event.reason.error?.message, event.reason.message, event.message, event.text],
      fallback
    );
  }
  const explicitError = pickDshErrorText([event?.error, event?.error?.message], null);
  if (explicitError) return explicitError;
  if (event?.isError === true || event?.is_error === true) {
    return pickDshErrorText([event.message, event.text], fallback);
  }
  return null;
}

export const dshDriver = {
  id: 'dsh',
  displayName: 'DeepSeek Harness CLI',
  supportsSpeed: false,
  installHint: 'DeepSeek Harness CLI (`dsh`) was not found. Install DeepSeek Harness and verify with `dsh --version`.',

  humanResumeCommand(conversationId) {
    return conversationId ? `dsh tui --resume ${conversationId}` : null;
  },

  resolveConfig({ kind = 'send', model, effort, config } = {}) {
    return resolveDshModelAndEffort({ kind, model, effort, config });
  },

  buildInvocation({
    kind = 'send',
    prompt,
    model = null,
    effort = null,
    workspace,
    readonly = false,
    permissions = 'unrestricted',
    conversationId = null,
  }) {
    const effectiveReadonly = kind === 'ask' || Boolean(readonly);
    const permPreset =
      permissions !== 'restricted'
        ? 'danger-full-access'
        : effectiveReadonly
          ? 'read-only'
          : 'workspace-write';
    const patchFile = writeDshModelPatchFile({ workspace, model, effort });
    return {
      args: [
        '--profile',
        'headless',
        ...(patchFile ? ['--patch', patchFile] : []),
        '--json',
        ...(kind !== 'ask' && conversationId ? ['--session-id', conversationId] : []),
        '--permission-mode',
        permPreset,
        '--approval-policy',
        'never',
        '-',
      ],
      stdinText: prompt,
      cwd: workspace,
    };
  },

  parseForegroundOutput({ stdout, stderr, exitCode }) {
    const cleanedStderr = cleanDshStderr(stderr);
    const session = dshDriver.createStreamSession();
    const parser = createParser((ev) => session.acceptEvent(ev), session.warn);
    parser.write(Buffer.from(stdout || '', 'utf8'));
    parser.end();
    session.writeStderr(cleanedStderr);
    const finalized = session.finalize(exitCode);
    if (finalized.streamFailure) {
      throw Object.assign(new Error(finalized.streamFailure), { native: finalized.native });
    }
    if (!finalized.payload) {
      throw Object.assign(
        new Error(`dsh ask did not return a completed turn (exit ${exitCode}): ${cleanedStderr || stdout}`),
        { native: finalized.native }
      );
    }
    return {
      response: finalized.payload.response,
      conversationId: finalized.payload.conversation_id,
      usage: finalized.payload.usage,
      native: finalized.native,
    };
  },

  createStreamSession({ onConversation = () => {} } = {}) {
    const tracker = createActivityTracker();
    const toolNames = new Map();
    const state = {
      sessionId: null,
      accumulatedText: '',
      finalResponse: null,
      turnCompleted: false,
      usage: null,
      streamError: null,
    };

    return {
      warn: tracker.warn,
      snapshot: tracker.snapshot,
      writeStderr() {},
      acceptEvent(event) {
        tracker.touch();
        const cid = event?.sessionId || event?.session_id || event?.session?.id;
        if (typeof cid === 'string' && cid && cid.length <= 256 && cid !== state.sessionId) {
          state.sessionId = cid;
          onConversation(cid);
        }
        const type = event?.type;
        if (type === 'error') {
          state.streamError = pickDshErrorText([event.message, event.error, event.error?.message]);
          return true;
        }
        if (TERMINAL_DSH_TYPES.has(type)) {
          const err = extractDshTerminalError(event, state.streamError);
          if (err) {
            state.streamError = err;
            return true;
          }
          state.turnCompleted = true;
          state.usage = event.usage || state.usage;
          const text = extractDshTextPayload(event);
          if (text !== null) state.finalResponse = text;
          tracker.updateText({
            key: `${state.sessionId || 'dsh'}:final`,
            text: state.finalResponse ?? state.accumulatedText,
            status: 'done',
          });
          return true;
        }
        if (TEXT_DSH_TYPES.has(type)) {
          const key = `${state.sessionId || 'dsh'}:text`;
          if (typeof event.delta === 'string') {
            state.accumulatedText += event.delta;
            tracker.updateText({ key, text: event.delta, delta: true });
          } else {
            const full = extractDshTextPayload(event);
            if (full !== null) {
              state.accumulatedText = full;
              tracker.updateText({ key, text: full, delta: false });
            }
          }
          return false;
        }
        if (TOOL_CALL_DSH_TYPES.has(type)) {
          const id = event.id || event.callId || event.toolCallId || 'dsh_tool';
          const name = event.name || event.tool || event.toolName || 'tool';
          const input = event.input ?? event.args ?? event.arguments;
          toolNames.set(id, name);
          tracker.upsertActivity({
            key: id,
            tool: name,
            status: 'running',
            input,
            touchedFiles: extractDshTouchedFiles(name, input),
          });
        } else if (TOOL_RESULT_DSH_TYPES.has(type)) {
          const id = event.id || event.callId || event.toolCallId || 'dsh_tool';
          const name = event.name || event.tool || event.toolName || toolNames.get(id) || 'tool';
          const isErr = Boolean(event.isError || event.is_error || event.error);
          tracker.upsertActivity({
            key: id,
            tool: name,
            status: isErr ? 'error' : 'done',
            output: event.error ?? event.output ?? event.result ?? event.content,
          });
        }
        return false;
      },
      finalize(exitCode) {
        const native = {
          target: 'dsh',
          exit_code: exitCode,
          ...(state.streamError ? { stream_error: excerpt(state.streamError, 512).text } : {}),
        };
        if (state.streamError) return { payload: null, streamFailure: state.streamError, native };
        const resolvedText =
          state.finalResponse ?? (state.accumulatedText.length > 0 ? state.accumulatedText : null);
        if (state.turnCompleted || resolvedText !== null) {
          return {
            payload: { response: resolvedText ?? '', conversation_id: state.sessionId, usage: state.usage },
            streamFailure: null,
            native,
          };
        }
        return { payload: null, streamFailure: null, native };
      },
    };
  },
};
