// model-router/providers/anthropic.js
const { Anthropic } = require('@anthropic-ai/sdk');

function buildClient(apiKey) {
  return new Anthropic({ apiKey });
}

// USD per 1M tokens. The Console's usage is the authority; these are the published list prices and they
// change - keep this table current rather than letting a stale default stand in for every model.
const ANTHROPIC_RATES = {
  'claude-sonnet-4-5-20250929': { input: 3.0, output: 15.0 },
  'claude-haiku-4-5-20251001': { input: 1.0, output: 5.0 },
  'claude-3-5-sonnet-20241022': { input: 3.0, output: 15.0 },
  'claude-3-5-sonnet-20240620': { input: 3.0, output: 15.0 },
  // 5.5-era ids the fleet's seats run (E100.110's value test replays their traffic) - the owner's stated
  // list prices, with Haiku 5.5's long-context tier above 100K prompt tokens.
  'claude-haiku-5-5': { input: 0.10, output: 0.50, longInput: 0.50, longOutput: 2.50 },
  'claude-sonnet-5': { input: 2.0, output: 10.0 },
  'claude-sonnet-5-5': { input: 2.0, output: 10.0 },
  'claude-opus-5-5': { input: 4.0, output: 20.0 }
};

// The long-context tier starts when the PROMPT is over this many tokens (Haiku 5.5's published threshold).
const LONG_CONTEXT_THRESHOLD = 100_000;

// Anthropic's prompt-cache multipliers, relative to the model's input rate: a cache WRITE costs 1.25x and a
// cache READ 0.1x. E100.116: ignoring them made a request the provider served from its cache look like a
// full-price prompt (and a heavily cached one undercounted the other way round).
const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;

/**
 * Cost in USD, or **null when the model has no rate** - "unknown", never a silent Sonnet-priced default.
 * E100.116: the old fallback priced an unknown model at $3/$15, and the router's cost comparator already
 * sorts a non-number LAST (router.js comparableCost), so null is both honest and safe for ranking.
 */
function estimateCost(model, inputTokens, outputTokens, { cacheReadInputTokens = 0, cacheCreationInputTokens = 0 } = {}) {
  const rate = ANTHROPIC_RATES[model];
  if (!rate) return null;
  const promptTokens = inputTokens + cacheReadInputTokens + cacheCreationInputTokens;
  const longContext = rate.longInput !== undefined && promptTokens > LONG_CONTEXT_THRESHOLD;
  const inputRate = longContext ? rate.longInput : rate.input;
  const outputRate = longContext ? rate.longOutput : rate.output;
  const inputCost = (inputTokens * inputRate)
    + (cacheReadInputTokens * inputRate * CACHE_READ_MULTIPLIER)
    + (cacheCreationInputTokens * inputRate * CACHE_WRITE_MULTIPLIER);
  const outputCost = outputTokens * outputRate;
  return (inputCost + outputCost) / 1_000_000;
}

async function chat(client, payload) {
  const systemMessage = payload.messages.find(m => m.role === 'system');
  const userMessages = payload.messages.filter(m => m.role !== 'system');

  const request = {
    model: payload.model,
    max_tokens: payload.max_tokens || 1024,
    temperature: typeof payload.temperature === 'number' ? payload.temperature : 0.0,
    messages: userMessages,
    ...(systemMessage && { system: systemMessage.content }),
    ...(payload.tools && { tools: payload.tools }),
    ...(payload.tool_choice && { tool_choice: payload.tool_choice })
  };

  const start = Date.now();
  const response = await client.messages.create(request);
  const latencyMs = Date.now() - start;

  const inputTokens = response.usage.input_tokens;
  const outputTokens = response.usage.output_tokens;
  // E100.110: Anthropic's prompt-cache fields were silently dropped here, so a request that the provider
  // served mostly from its own KV cache was recorded as if every prompt token were new - inflating the
  // "without cachegate" side of the value test and hiding the compounding (README's "Provider prompt
  // caching + Cachegate's own cache"). Carry them when the provider reports them.
  const cacheReadInputTokens = typeof response.usage.cache_read_input_tokens === 'number' ? response.usage.cache_read_input_tokens : undefined;
  const cacheCreationInputTokens = typeof response.usage.cache_creation_input_tokens === 'number' ? response.usage.cache_creation_input_tokens : undefined;
  const costUsd = estimateCost(payload.model, inputTokens, outputTokens, {
    cacheReadInputTokens: cacheReadInputTokens || 0,
    cacheCreationInputTokens: cacheCreationInputTokens || 0
  });

  const toolCall = response.content.find(c => c.type === 'tool_use');
  const textContent = response.content
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('');

  return {
    provider: 'anthropic',
    model: payload.model,
    latency_ms: latencyMs,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      ...(cacheReadInputTokens !== undefined && { cache_read_input_tokens: cacheReadInputTokens }),
      ...(cacheCreationInputTokens !== undefined && { cache_creation_input_tokens: cacheCreationInputTokens })
    },
    cost_usd: costUsd,
    content: textContent,
    tool_calls: toolCall ? [toolCall] : undefined,
    raw: response
  };
}

/**
 * Pure state-accumulation for one Anthropic streaming event - factored
 * out from chatStream() so the trickiest part (pulling usage/cost data
 * out of a stream instead of one final response object) is directly
 * unit-testable with canned events, no live API needed. Mutates
 * `state` ({content, inputTokens, outputTokens}) and calls onDelta()
 * with each new piece of assistant text.
 */
function applyStreamEvent(state, event, onDelta) {
  if (event.type === 'message_start') {
    state.inputTokens = event.message.usage.input_tokens;
    state.outputTokens = event.message.usage.output_tokens || 0;
    // E100.110: the same prompt-cache fields as chat(); message_start carries them, message_delta
    // carries the output total that supersedes the provisional one.
    if (typeof event.message.usage.cache_read_input_tokens === 'number') {
      state.cacheReadInputTokens = event.message.usage.cache_read_input_tokens;
    }
    if (typeof event.message.usage.cache_creation_input_tokens === 'number') {
      state.cacheCreationInputTokens = event.message.usage.cache_creation_input_tokens;
    }
  } else if (event.type === 'content_block_delta' && event.delta && event.delta.type === 'text_delta') {
    state.content += event.delta.text;
    onDelta(event.delta.text);
  } else if (event.type === 'message_delta' && event.usage) {
    // Anthropic reports output_tokens progressively here; the last one
    // received before message_stop is the final total.
    state.outputTokens = event.usage.output_tokens;
  }
}

/**
 * Streaming counterpart to chat(). Scope: plain text content only - no
 * tools/tool_choice forwarded (server.js rejects stream:true + tools
 * before this is ever called; see streaming.js for why).
 */
async function chatStream(client, payload, { onDelta, signal } = {}) {
  const systemMessage = payload.messages.find(m => m.role === 'system');
  const userMessages = payload.messages.filter(m => m.role !== 'system');

  const request = {
    model: payload.model,
    max_tokens: payload.max_tokens || 1024,
    temperature: typeof payload.temperature === 'number' ? payload.temperature : 0.0,
    messages: userMessages,
    ...(systemMessage && { system: systemMessage.content }),
    stream: true
  };

  const start = Date.now();
  const stream = await client.messages.create(request, signal ? { signal } : undefined);

  const state = { content: '', inputTokens: 0, outputTokens: 0 };
  for await (const event of stream) {
    applyStreamEvent(state, event, onDelta || (() => {}));
  }

  const latencyMs = Date.now() - start;
  const costUsd = estimateCost(payload.model, state.inputTokens, state.outputTokens, {
    cacheReadInputTokens: state.cacheReadInputTokens || 0,
    cacheCreationInputTokens: state.cacheCreationInputTokens || 0
  });

  return {
    provider: 'anthropic',
    model: payload.model,
    latency_ms: latencyMs,
    usage: {
      input_tokens: state.inputTokens,
      output_tokens: state.outputTokens,
      ...(state.cacheReadInputTokens !== undefined && { cache_read_input_tokens: state.cacheReadInputTokens }),
      ...(state.cacheCreationInputTokens !== undefined && { cache_creation_input_tokens: state.cacheCreationInputTokens })
    },
    cost_usd: costUsd,
    content: state.content,
    tool_calls: undefined
  };
}

module.exports = { buildClient, chat, chatStream, applyStreamEvent, estimateCost };
