export const phases = {
  checking: 'Checking the local model',
  waiting: 'Waiting for Ollama’s first output',
  loading: 'Waiting for Ollama to load the model',
  loaded: 'Model loaded, waiting for first output',
  thinking: 'Receiving reasoning tokens',
  generating: 'Receiving analysis',
  embedding: 'Building search vectors',
  validating: 'Checking the result',
};

export const reasons = {
  repeat: 'Ollama repeated the same output',
  length: 'Generation ended at the model limit',
  context: 'The input exceeded the available context',
  memory: 'Ollama could not allocate memory',
  invalid: 'The model returned an incomplete or invalid result',
  empty: 'Ollama returned no analysis',
  startup: 'Timed out before the first token',
  idle: 'Ollama stopped sending tokens for 90 seconds',
  disconnected: 'The stream closed before completion',
  offline: 'Could not reach local Ollama',
  missing: 'The local model is missing',
  http: 'Ollama rejected the request',
  upstream: 'Ollama reported an error in its stream. See Library for the local error',
  storage: 'Could not save progress. Check free disk space and folder permissions',
  stalled: 'No different automatic retry remains',
  interrupted: 'Paused for chat or a library change',
  other: 'Analysis failed. Check Library on this Mac',
};

export const actions = {
  saved: 'Checkpoint saved',
  smaller: 'Retry with less input',
  simpler: 'Retry with simpler instructions',
  lower: 'Retry with lower reasoning',
  memory: 'Retry with a smaller context',
  later: 'Retry in 60 seconds',
  paused: 'Resume from checkpoint',
  manual: 'Retry in Library',
};
