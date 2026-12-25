import { createHash } from 'node:crypto';
import { REASONING_OPTIONS } from '../shared/ollama.js';
import { failureReason } from './activity.js';

export function prepareAttempt(item, step, details, activity, infer) {
  const { kind } = step;
  const retry = item.passes.retries?.[kind] ?? {};
  const levels = details.reasoningLevels ?? REASONING_OPTIONS.slice(0, REASONING_OPTIONS.indexOf(details.high) + 1);
  const effort = Math.max(0, levels.length - 1 - (retry.down ?? 0));
  const model = { ...details, high: levels[effort], retry };
  const attempt = { model, retry, effort };
  attempt.ask = async (prepared, format, reasoning, signal) => {
    if (retry.simpler) {
      prepared.messages[0].content += kind === 'overview'
        ? ' State the scope first. List each distinct finding once. Finish when the source is covered.'
        : ' Return only the requested fields. Use direct language. Do not repeat a finding.';
    }
    if (retry.manual) {
      prepared.options = { temperature: 0.15, seed: retry.manual };
    }
    // The signature stays in the private checkpoint, never in diagnostics.
    const signature = createHash('sha256').update(JSON.stringify([
      prepared.messages, prepared.context, prepared.options, format, reasoning,
    ])).digest('hex');
    if (retry.failed?.includes(signature)) {
      throw Object.assign(new Error('Automatic retries exhausted.'), { code: 'STALLED' });
    }
    attempt.signature = signature;
    attempt.inputSize = prepared.inputSize;
    activity.request(prepared, reasoning);
    try {
      return await infer(prepared, format, reasoning, signal);
    } catch (error) {
      attempt.reason = failureReason(error, activity.snapshot().phase);
      // Section extraction can save a valid prefix or split the remaining
      // blocks itself. Only split loops after adapting reasoning first.
      if (kind === 'sections' && !effort && retry.simpler && ['repeat', 'invalid', 'empty', 'idle'].includes(attempt.reason)) {
        error.code = 'OUTPUT_LIMIT';
      }
      throw error;
    }
  };
  return attempt;
}

export function recoverAttempt(attempt, reason, kind) {
  const { retry, signature, effort, inputSize } = attempt;
  if (!signature || reason === 'stalled') return 'manual';
  (retry.failed ??= []).push(signature);
  if (reason !== 'context' && (effort || !retry.simpler)) {
    retry.simpler = true;
    if (effort) retry.down = (retry.down ?? 0) + 1;
    return effort ? 'lower' : 'simpler';
  }
  // Halve the actual payload, never empty space in the context. Avoid
  // shredding short rules into isolated words to fix generation failures.
  if (inputSize > 512 || (reason === 'context' && inputSize > 1)) {
    retry.budget = Math.floor(Math.min(inputSize, retry.budget ?? Infinity) / 2);
    if (kind !== 'overview' && retry.budget < 2) return 'manual';
    return 'smaller';
  }
  return 'manual';
}
