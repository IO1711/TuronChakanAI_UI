import { actions, phases, reasons } from '../shared/activity.js';
import { tokenCount } from './context.js';

const number = n => Number.isFinite(n) && n >= 0 && n <= 1e9 ? Math.round(n) : undefined;
const code = (value, allowed) => typeof value === 'string' && Object.hasOwn(allowed, value) ? value : undefined;

// The only serialization boundary for analysis logs. Never copy the source
// object, prompts, settings, exceptions, model names or arbitrary strings.
export function technicalEvent(event) {
  return {
    pass: [1, 2, 3, 4, 5, 6].includes(event.pass) ? event.pass : undefined,
    phase: code(event.phase, phases),
    reason: code(event.reason, reasons),
    action: code(event.action, actions),
    reasoning: ['low', 'medium', 'high'].includes(event.reasoning) ? event.reasoning : undefined,
    httpStatus: Number.isInteger(event.httpStatus) && event.httpStatus >= 400 && event.httpStatus <= 599 ? event.httpStatus : undefined,
    context: number(event.context),
    elapsedMs: number(event.elapsedMs),
    firstTokenMs: number(event.firstTokenMs),
    quietMs: number(event.quietMs),
    promptTokens: number(event.promptTokens),
    generatedTokens: number(event.generatedTokens),
    tokensPerSecond: number(event.tokensPerSecond) === undefined ? undefined : Math.round(event.tokensPerSecond * 10) / 10,
    loadMs: number(event.loadMs),
    promptMs: number(event.promptMs),
    generationMs: number(event.generationMs),
    estimated: event.estimated === true,
  };
}

export function startActivity(pass) {
  const start = performance.now();
  let lastToken;
  const event = { pass, phase: pass === 6 ? 'embedding' : 'checking' };
  return {
    request(prepared, reasoning) {
      event.phase = 'waiting';
      event.reasoning = reasoning;
      event.context = prepared.context;
      event.estimated = true;
      event.generatedTokens = 0;
      event.promptTokens = prepared.messages.reduce((n, message) => n + tokenCount(message.content), 0);
      prepared.promptTokens = event.promptTokens;
      prepared.onStatus = state => {
        if (lastToken === undefined) event.phase = state === 'loaded' ? 'loaded' : state === 'not loaded' ? 'loading' : 'waiting';
      };
      prepared.onTokens = (thinking, content) => {
        lastToken = performance.now();
        event.firstTokenMs ??= lastToken - start;
        event.phase = content ? 'generating' : 'thinking';
        event.generatedTokens += tokenCount(thinking || '') + tokenCount(content || '');
      };
      prepared.onMetrics = metrics => {
        event.phase = 'validating';
        for (const key of ['promptTokens', 'generatedTokens', 'loadMs', 'promptMs', 'generationMs']) {
          if (number(metrics[key]) !== undefined) event[key] = metrics[key];
        }
        event.estimated = number(metrics.generatedTokens) === undefined || number(metrics.promptTokens) === undefined;
      };
    },
    snapshot(reason, action, httpStatus) {
      const now = performance.now();
      const elapsedMs = now - start;
      const generating = event.generationMs ?? elapsedMs - event.firstTokenMs;
      const tokensPerSecond = generating > 0 && event.generatedTokens > 1 ? event.generatedTokens * 1000 / generating : undefined;
      return technicalEvent({ ...event, reason, action, httpStatus, elapsedMs, tokensPerSecond,
        quietMs: lastToken === undefined ? undefined : now - lastToken });
    },
  };
}

export function failureReason(error, phase) {
  if (error.code === 'REPETITION') return 'repeat';
  if (error.code === 'OUTPUT_LIMIT') return 'length';
  if (error.code === 'CONTEXT') return 'context';
  if (error.code === 'EMPTY') return 'empty';
  if (error.code === 'STALLED') return 'stalled';
  if (error.code === 'INVALID' || error instanceof SyntaxError) return 'invalid';
  if (error.code === 'TIMEOUT' || error.name === 'TimeoutError') return ['thinking', 'generating'].includes(phase) ? 'idle' : 'startup';
  if (/out of memory|insufficient (?:system )?memory|requires more (?:system )?memory|unable to allocate|cannot allocate|failed to allocate|allocation failed|not enough (?:free )?(?:system )?memory|metal.*memory|bad_alloc/i.test(error.message)) return 'memory';
  if (/closed the stream|aborted|ECONNRESET/i.test(error.message)) return 'disconnected';
  if (/Could not reach Ollama/.test(error.message)) return 'offline';
  if (error.code === 'STREAM_ERROR') return 'upstream';
  if (error.httpStatus === 404) return 'missing';
  if (error.httpStatus) return 'http';
  return 'other';
}
