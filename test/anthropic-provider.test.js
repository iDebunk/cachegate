// providers/anthropic.test.js - offline. No API key, no network.
//
// E100.110's "without cachegate" half is only honest if the router records what Anthropic actually
// charged: a request the provider served mostly from its own prompt cache must not be logged as if every
// prompt token were new. Two properties are pinned here:
//   1. a caller's `cache_control` markers reach the provider byte-for-byte (the adapter must not rebuild
//      messages into a shape that drops them);
//   2. the cache usage fields Anthropic returns (`cache_read_input_tokens`, `cache_creation_input_tokens`)
//      are carried on the result, in both the non-streaming and the streaming path.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const anthropic = require('../providers/anthropic');

const CACHE_BLOCK = { type: 'ephemeral' };

function payloadWithCacheMarkers() {
  return {
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 16,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'a long shared system prompt', cache_control: CACHE_BLOCK }] },
      { role: 'user', content: [{ type: 'text', text: 'hello', cache_control: CACHE_BLOCK }] }
    ]
  };
}

test('chat() forwards a caller\'s cache_control markers to the provider unchanged', async () => {
  let captured;
  const client = {
    messages: {
      create: async (request) => {
        captured = request;
        return {
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [{ type: 'text', text: 'ok' }]
        };
      }
    }
  };

  const payload = payloadWithCacheMarkers();
  const result = await anthropic.chat(client, payload);

  assert.equal(result.content, 'ok');
  assert.deepStrictEqual(captured.messages, payload.messages.filter((m) => m.role !== 'system'),
    'the user messages (with their cache_control blocks) must reach the provider unchanged');
  assert.deepStrictEqual(captured.system, payload.messages[0].content,
    'the system blocks (with cache_control) must reach the provider unchanged');
});

test('chat() carries the prompt-cache usage fields Anthropic returns', async () => {
  const client = {
    messages: {
      create: async () => ({
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 900,
          cache_creation_input_tokens: 100
        },
        content: [{ type: 'text', text: 'ok' }]
      })
    }
  };

  const result = await anthropic.chat(client, payloadWithCacheMarkers());
  assert.equal(result.usage.cache_read_input_tokens, 900, 'a cache read must be recorded, not dropped');
  assert.equal(result.usage.cache_creation_input_tokens, 100, 'a cache write must be recorded, not dropped');
  assert.equal(result.usage.input_tokens, 10);
  assert.equal(result.usage.output_tokens, 5);
});

test('applyStreamEvent records the cache usage fields from message_start', () => {
  const state = { content: '', inputTokens: 0, outputTokens: 0 };
  anthropic.applyStreamEvent(state, {
    type: 'message_start',
    message: {
      usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 800, cache_creation_input_tokens: 200 }
    }
  }, () => {});
  anthropic.applyStreamEvent(state, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } }, () => {});
  anthropic.applyStreamEvent(state, { type: 'message_delta', usage: { output_tokens: 7 } }, () => {});

  assert.equal(state.content, 'hi');
  assert.equal(state.outputTokens, 7);
  assert.equal(state.cacheReadInputTokens, 800);
  assert.equal(state.cacheCreationInputTokens, 200);
});

test('chatStream() returns the cache usage fields as well', async () => {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 800, cache_creation_input_tokens: 200 } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hel' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } },
    { type: 'message_delta', usage: { output_tokens: 2 } }
  ];
  const client = {
    messages: {
      create: async () => (async function* () { for (const e of events) yield e; })()
    }
  };

  const result = await anthropic.chatStream(client, payloadWithCacheMarkers());
  assert.equal(result.content, 'hello');
  assert.equal(result.usage.cache_read_input_tokens, 800, 'the streaming path must not drop the cache read');
  assert.equal(result.usage.cache_creation_input_tokens, 200, 'the streaming path must not drop the cache write');
});

// E100.116: the price table and the cache multipliers. The old table priced an unknown model at $3/$15
// (Sonnet's rate) and ignored cache read/write tokens, so a cached request looked full-price.

test('estimateCost uses the current per-model rates, not a default', () => {
  assert.equal(anthropic.estimateCost('claude-haiku-4-5-20251001', 1_000_000, 0), 1.0);
  assert.equal(anthropic.estimateCost('claude-haiku-4-5-20251001', 0, 1_000_000), 5.0);
  assert.equal(anthropic.estimateCost('claude-sonnet-4-5-20250929', 1_000_000, 0), 3.0);
});

test('estimateCost prices cache reads at 0.1x and cache writes at 1.25x the input rate', () => {
  const base = { cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  assert.equal(anthropic.estimateCost('claude-haiku-4-5-20251001', 0, 0, { cacheReadInputTokens: 1_000_000 }), 0.1);
  assert.equal(anthropic.estimateCost('claude-haiku-4-5-20251001', 0, 0, { cacheCreationInputTokens: 1_000_000 }), 1.25);
  assert.equal(anthropic.estimateCost('claude-haiku-4-5-20251001', 1_000_000, 1_000_000, base), 6.0);
});

test('estimateCost returns null for a model it has no rate for - never Sonnet by default', () => {
  assert.equal(anthropic.estimateCost('claude-made-up-9-9', 1_000_000, 1_000_000), null);
});

test('chat() prices the cache fields it records', async () => {
  const client = {
    messages: {
      create: async () => ({
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 900,
          cache_creation_input_tokens: 100
        },
        content: [{ type: 'text', text: 'ok' }]
      })
    }
  };
  // haiku: 10*1 + 900*0.1 + 100*1.25 + 5*5 = 250 token-dollars per million = $0.00025
  const result = await anthropic.chat(client, payloadWithCacheMarkers());
  assert.equal(result.cost_usd, 250 / 1_000_000);
});

test('estimateCost prices the 5.5-era ids the fleet runs, including Haiku 5.5\'s long-context tier', () => {
  assert.equal(anthropic.estimateCost('claude-sonnet-5', 1_000_000, 0), 2.0);
  assert.equal(anthropic.estimateCost('claude-sonnet-5-5', 0, 1_000_000), 10.0);
  assert.equal(anthropic.estimateCost('claude-opus-5-5', 1_000_000, 0), 4.0);
  assert.equal(anthropic.estimateCost('claude-opus-5-5', 0, 1_000_000), 20.0);
  // Haiku 5.5: $0.10/$0.50 up to 100K prompt tokens; $0.50/$2.50 above.
  assert.equal(anthropic.estimateCost('claude-haiku-5-5', 100_000, 0), 0.01);
  assert.equal(anthropic.estimateCost('claude-haiku-5-5', 100_001, 0), 100_001 * 0.5 / 1_000_000);
  assert.equal(anthropic.estimateCost('claude-haiku-5-5', 0, 1_000_000), 0.5); // short tier: output $0.50/M
  assert.equal(anthropic.estimateCost('claude-haiku-5-5', 100_001, 1_000_000), (100_001 * 0.5 + 1_000_000 * 2.5) / 1_000_000);
});
