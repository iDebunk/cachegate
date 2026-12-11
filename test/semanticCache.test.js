// Exercises the real storage/lookup machinery (list writes, trimming,
// cosine-similarity scoring) against an actual Redis instance, not a
// mock - this test file spins up its own throwaway redis-server for
// the duration of the run so `npm test` stays self-contained. It never
// calls a real embedding API: a deterministic fake embedder is injected
// via the `embeddings` option both findMatch() and store() accept, so
// the similarity math is genuinely exercised without needing
// OPENAI_API_KEY or network access.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const net = require('net');

let redisProcess;
let redisClient;
let semanticCache;
let cache;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function waitForRedisReady(proc) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('redis-server did not become ready in time')), 10_000);
    proc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Ready to accept connections')) {
        clearTimeout(timeout);
        resolve();
      }
    });
    proc.on('error', reject);
  });
}

// A small fixed-dimension deterministic "embedding": each word maps to
// a pseudo-random but stable vector slot via a simple hash, so two
// texts sharing words end up with similar vectors and unrelated texts
// don't - enough to exercise cosine-similarity thresholding
// meaningfully without a real embedding model.
function fakeEmbed(text) {
  const dims = 32;
  const vec = new Array(dims).fill(0);
  for (const word of text.toLowerCase().split(/\W+/).filter(Boolean)) {
    let h = 0;
    for (let i = 0; i < word.length; i++) h = (h * 31 + word.charCodeAt(i)) >>> 0;
    vec[h % dims] += 1;
  }
  return Promise.resolve(vec);
}

const fakeEmbeddings = { isEnabled: () => true, embed: fakeEmbed };

before(async () => {
  const port = await getFreePort();
  process.env.REDIS_URL = `redis://127.0.0.1:${port}`;
  redisProcess = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForRedisReady(redisProcess);

  redisClient = require('../redisClient');
  await redisClient.ready;
  semanticCache = require('../semanticCache');
  cache = require('../cache');
});

after(async () => {
  try { await redisClient.client.quit(); } catch { /* already closed */ }
  if (redisProcess) redisProcess.kill();
});

test('isEnabled() is true once Redis is connected and embeddings report enabled', () => {
  assert.equal(semanticCache.isEnabled(fakeEmbeddings), true);
});

test('isEnabled() is false when embeddings are disabled, even with Redis connected', () => {
  assert.equal(semanticCache.isEnabled({ isEnabled: () => false }), false);
});

test('the exact-match cache (cache.js) still works over the same shared connection', async () => {
  const payload = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'shared connection check' }] };
  assert.equal(await cache.get(null, payload), null);
  await cache.set(null, payload, { provider: 'openai', model: 'gpt-4o-mini', content: 'ok' });
  const hit = await cache.get(null, payload);
  assert.equal(hit.content, 'ok');
});

test('findMatch() returns null when nothing has been stored yet', async () => {
  const payload = { model: 'router-test-model-empty', messages: [{ role: 'user', content: 'is anyone there' }] };
  const result = await semanticCache.findMatch(null, payload, { embeddings: fakeEmbeddings });
  assert.equal(result, null);
});

test('store() then findMatch() with the identical prompt finds a match (similarity ~1)', async () => {
  const model = 'router-test-model-identical';
  const payload = { model, messages: [{ role: 'user', content: 'how do I reset my password' }] };
  const entry = { provider: 'openai', model, content: 'Go to Settings > Security > Reset password.' };

  const stored = await semanticCache.store(null, payload, entry, { embeddings: fakeEmbeddings });
  assert.equal(stored, true);

  const match = await semanticCache.findMatch(null, payload, { embeddings: fakeEmbeddings });
  assert.ok(match, 'expected a match for the identical prompt');
  assert.equal(match.entry.content, entry.content);
  assert.ok(match.similarity > 0.99, `expected near-1 similarity, got ${match.similarity}`);
});

test('findMatch() does not match an unrelated prompt under the same model', async () => {
  const model = 'router-test-model-unrelated';
  const stored = { model, messages: [{ role: 'user', content: 'how do I reset my password' }] };
  await semanticCache.store(null, stored, { provider: 'openai', model, content: 'reset password steps' }, { embeddings: fakeEmbeddings });

  const unrelated = { model, messages: [{ role: 'user', content: 'what is the weather in Tokyo tomorrow' }] };
  const match = await semanticCache.findMatch(null, unrelated, { embeddings: fakeEmbeddings, threshold: 0.93 });
  assert.equal(match, null);
});

test('E100.114: a long shared system prompt + DIFFERENT last questions does not match', async () => {
  const model = 'router-test-model-114-longctx';
  // A long shared system prompt whose words dominate the fake embedding when the WHOLE conversation is
  // embedded (the pre-fix behaviour); the two final questions are plainly different.
  const system = 'You are a helpful assistant. ' +
    Array.from({ length: 60 }, (_, i) => `context rule ${i} about the document and the policy and the answer`).join(' ');
  const storedPayload = { model, messages: [
    { role: 'system', content: system },
    { role: 'user', content: 'what is the refund policy for a damaged item' }
  ]};
  const query = { model, messages: [
    { role: 'system', content: system },
    { role: 'user', content: 'how do I track my shipped order online' }
  ]};
  await semanticCache.store(null, storedPayload, { provider: 'openai', model, content: 'the stored answer' }, { embeddings: fakeEmbeddings });
  const match = await semanticCache.findMatch(null, query, { embeddings: fakeEmbeddings, threshold: 0.93 });
  assert.equal(match, null, 'a different question under the same long system prompt must not match');
});

test('E100.114: the SAME last question under a DIFFERENT system prompt does not match (exact context hash)', async () => {
  const model = 'router-test-model-114-context';
  const storedPayload = { model, messages: [
    { role: 'system', content: 'You are a support bot for ACME widgets. Answer about widgets and returns.' },
    { role: 'user', content: 'what is the refund policy' }
  ]};
  const query = { model, messages: [
    { role: 'system', content: 'You are a support bot for OTHERCO gadgets. Answer about gadgets and returns.' },
    { role: 'user', content: 'what is the refund policy' }
  ]};
  await semanticCache.store(null, storedPayload, { provider: 'openai', model, content: 'widget refund answer' }, { embeddings: fakeEmbeddings });
  const match = await semanticCache.findMatch(null, query, { embeddings: fakeEmbeddings, threshold: 0.93 });
  assert.equal(match, null, 'the same question under a different system prompt must not share an answer');
});

test('findMatch()/store() skip tool-calling requests entirely (never cached, never matched)', async () => {
  const model = 'router-test-model-tools';
  const payload = {
    model,
    messages: [{ role: 'user', content: 'call the tool' }],
    tools: [{ type: 'function', function: { name: 'do_thing' } }]
  };
  const stored = await semanticCache.store(null, payload, { provider: 'openai', model, content: 'x' }, { embeddings: fakeEmbeddings });
  assert.equal(stored, false);

  const match = await semanticCache.findMatch(null, payload, { embeddings: fakeEmbeddings });
  assert.equal(match, null);
});

test('scope isolates semantic lists: two scopes never see each other\'s stored entries', async () => {
  const model = 'router-test-model-scoped';
  const payload = { model, messages: [{ role: 'user', content: 'how do I reset my password' }] };
  const entry = { provider: 'openai', model, content: 'tenant-a answer' };

  await semanticCache.store('tenant-a', payload, entry, { embeddings: fakeEmbeddings });

  const sameTenant = await semanticCache.findMatch('tenant-a', payload, { embeddings: fakeEmbeddings });
  assert.ok(sameTenant, 'expected tenant-a to see its own stored entry');

  const otherTenant = await semanticCache.findMatch('tenant-b', payload, { embeddings: fakeEmbeddings });
  assert.equal(otherTenant, null, 'tenant-b must not see tenant-a\'s entry');

  const global = await semanticCache.findMatch(null, payload, { embeddings: fakeEmbeddings });
  assert.equal(global, null, 'the unscoped/global list must not see a scoped entry either');
});

test('per-model list is trimmed to SEMANTIC_CACHE_MAX_CANDIDATES', async () => {
  const originalMax = process.env.SEMANTIC_CACHE_MAX_CANDIDATES;
  process.env.SEMANTIC_CACHE_MAX_CANDIDATES = '3';
  delete require.cache[require.resolve('../semanticCache')];
  const scopedSemanticCache = require('../semanticCache');

  const model = 'router-test-model-trim';
  for (let i = 0; i < 5; i++) {
    await scopedSemanticCache.store(
      null,
      { model, messages: [{ role: 'user', content: `distinct prompt number ${i}` }] },
      { provider: 'openai', model, content: `answer ${i}` },
      { embeddings: fakeEmbeddings }
    );
  }

  const length = await redisClient.client.lLen(`SEMANTIC_LIST:${model}`);
  assert.equal(length, 3);

  if (originalMax === undefined) delete process.env.SEMANTIC_CACHE_MAX_CANDIDATES;
  else process.env.SEMANTIC_CACHE_MAX_CANDIDATES = originalMax;
});

test('cosineSimilarity() is 1 for identical vectors and 0 for orthogonal ones', () => {
  assert.equal(semanticCache.cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(semanticCache.cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(semanticCache.cosineSimilarity([1, 0], [0, 0]), 0); // zero vector is defined as no similarity, not NaN
});

// ── storage format (2026-09-10) ────────────────────────────────────────────────
// The vector moved from JSON numbers to base64 Float32, and the norm is stored with it. Both formats must
// keep matching from the same list, because every cache in the wild still holds the old one - these tests
// exist so a future change to the encoding cannot silently stop reading what is already stored.
test('encodeEmbedding()/decodeEmbedding() round-trip within Float32 precision', () => {
  const original = Array.from({ length: 1536 }, (_, i) => Math.sin(i) * 0.5 + 0.25);
  const decoded = semanticCache.decodeEmbedding({ embedding: semanticCache.encodeEmbedding(original) });

  assert.ok(decoded instanceof Float32Array, 'decode returns a typed array, not a plain array');
  assert.equal(decoded.length, original.length);
  for (let i = 0; i < original.length; i++) {
    // Float32 keeps ~7 significant digits; anything looser would hide a real encoding bug.
    assert.ok(Math.abs(decoded[i] - original[i]) < 1e-6, `element ${i} drifted: ${decoded[i]} vs ${original[i]}`);
  }
});

test('decodeEmbedding() still reads the legacy JSON-array format', () => {
  const legacy = [0.5, -0.25, 1];
  assert.deepEqual(semanticCache.decodeEmbedding({ embedding: legacy }), legacy);
});

test('decodeEmbedding() returns null for anything that is not a vector', () => {
  assert.equal(semanticCache.decodeEmbedding({}), null);
  assert.equal(semanticCache.decodeEmbedding({ embedding: null }), null);
  assert.equal(semanticCache.decodeEmbedding({ embedding: 42 }), null);
  // A base64 string that is not a whole number of 4-byte floats must be rejected, not read as a short
  // vector - a wrong-length vector would score 0 against everything and look like a miss.
  const threeBytes = Buffer.from([1, 2, 3]).toString('base64');
  assert.equal(semanticCache.decodeEmbedding({ embedding: threeBytes }), null);
});

test('similarityWithNorms() agrees with cosineSimilarity() on the same vectors', () => {
  const a = [0.3, -0.7, 0.2, 0.9, -0.1];
  const b = [0.6, 0.4, -0.5, 0.2, 0.8];
  const viaNorms = semanticCache.similarityWithNorms(a, semanticCache.normOf(a), b, semanticCache.normOf(b));
  assert.ok(Math.abs(viaNorms - semanticCache.cosineSimilarity(a, b)) < 1e-12, `${viaNorms} vs ${semanticCache.cosineSimilarity(a, b)}`);
});

test('store() writes the new format, and a lookup still matches it', async () => {
  const model = 'router-test-model-newformat';
  const payload = { model, messages: [{ role: 'user', content: 'how do I reset my password' }] };
  const entry = { provider: 'openai', model, content: 'new format answer' };

  await semanticCache.store(null, payload, entry, { embeddings: fakeEmbeddings });

  const stored = await redisClient.client.lRange(`SEMANTIC_LIST:${model}`, 0, 0);
  assert.equal(stored.length, 1);
  const record = JSON.parse(stored[0]);
  assert.equal(typeof record.embedding, 'string', 'the vector is stored as an encoded string');
  assert.equal(typeof record.norm, 'number', 'and its norm is stored beside it');

  const match = await semanticCache.findMatch(null, payload, { embeddings: fakeEmbeddings });
  assert.ok(match, 'a match must still be found for an entry in the new format');
  assert.equal(match.entry.content, entry.content);
});

test('E100.114: a LEGACY entry (no contextHash) is NOT served - the semantic list flushes, safe direction', async () => {
  const model = 'router-test-model-legacyentry';
  const payload = { model, messages: [{ role: 'user', content: 'how do I reset my password' }] };

  // Write the OLD shape by hand: a plain JSON number array, no stored norm, no contextHash - exactly what
  // is sitting in every cache that existed before E100.114. It was embedded over the WHOLE conversation,
  // which is no longer the text a query is embedded over (the last user turn), so it cannot be proven
  // compatible. Serving it could reintroduce the wrong-answer bug this row fixes; skipping it is a miss,
  // never a wrong answer. The semantic list is short-lived (200/model, 1h TTL), so this flush is cheap.
  const vector = await fakeEmbed(semanticCache.extractPromptText(payload));
  await redisClient.client.lPush(
    `SEMANTIC_LIST:${model}`,
    JSON.stringify({ embedding: vector, entry: { provider: 'openai', model, content: 'legacy answer' }, storedAt: Date.now() })
  );

  const match = await semanticCache.findMatch(null, payload, { embeddings: fakeEmbeddings });
  assert.equal(match, null, 'a legacy entry with no contextHash must not be served (safe flush)');
});

test('a malformed vector is skipped, and the good entry beside it still wins', async () => {
  const model = 'router-test-model-mixed';
  const payload = { model, messages: [{ role: 'user', content: 'how do I reset my password' }] };

  await redisClient.client.lPush(`SEMANTIC_LIST:${model}`, '{"embedding":"not-a-vector","entry":{"content":"corrupt"}}');
  await redisClient.client.lPush(`SEMANTIC_LIST:${model}`, 'this is not json at all');
  await semanticCache.store(null, payload, { provider: 'openai', model, content: 'good answer' }, { embeddings: fakeEmbeddings });

  const match = await semanticCache.findMatch(null, payload, { embeddings: fakeEmbeddings });
  assert.ok(match, 'the valid entry must still match despite its neighbours');
  assert.equal(match.entry.content, 'good answer');
});
// --- answer-shape gate (review 2026-09-10) ------------------------------------------------------
// cache.js keyed response_format and this path never did, so a json_object caller could be served a
// cached PLAIN-TEXT answer - which fails to parse in the caller and surfaces as an upstream outage,
// worse than a miss. Matching here is by embedding, so the shape cannot go into a key: it is stored
// beside the entry and enforced as a hard filter. Same reasoning that already excludes tool calls.
test('a json_object request is not served a cached plain-text answer', async () => {
  const model = 'router-test-model-shape-1';
  const base = { model, messages: [{ role: 'user', content: 'what is the capital of France' }] };

  await semanticCache.store(null, base, { provider: 'openai', model, content: 'Paris, in prose.' },
    { embeddings: fakeEmbeddings });

  const asJson = await semanticCache.findMatch(null,
    { ...base, response_format: { type: 'json_object' } }, { embeddings: fakeEmbeddings });
  assert.equal(asJson, null, 'a json_object caller must not be handed the prose entry');

  const asProse = await semanticCache.findMatch(null, base, { embeddings: fakeEmbeddings });
  assert.ok(asProse, 'the same question with the same shape must still hit');
  assert.equal(asProse.entry.content, 'Paris, in prose.');
});

test('the gate is a filter, not a blanket refusal: matching shapes still hit', async () => {
  const model = 'router-test-model-shape-2';
  const payload = {
    model,
    messages: [{ role: 'user', content: 'list the three primary colours' }],
    response_format: { type: 'json_object' }
  };
  await semanticCache.store(null, payload, { provider: 'openai', model, content: '{"colours":["red"]}' },
    { embeddings: fakeEmbeddings });

  const hit = await semanticCache.findMatch(null,
    { ...payload, messages: [{ role: 'user', content: 'list the three primary colours please' }] },
    { embeddings: fakeEmbeddings });
  assert.ok(hit, 'a json_object request must still hit a json_object entry');
});

test('an entry with NO recorded shape is refused to a caller that demands a shape', async () => {
  const model = 'router-test-model-shape-legacy';
  const payload = { model, messages: [{ role: 'user', content: 'a question from before the gate' }] };

  // Store normally, then rewrite the record without its `shape` field - byte-for-byte what the old
  // code wrote. Reusing the stored embedding keeps this a real similarity match, so the ONLY reason
  // the lookup can miss is the gate itself.
  await semanticCache.store(null, payload, { provider: 'openai', model, content: 'old answer' },
    { embeddings: fakeEmbeddings });
  const [raw] = await redisClient.client.lRange(`SEMANTIC_LIST:${model}`, 0, 0);
  const record = JSON.parse(raw);
  assert.ok(record.shape, 'the store must record a shape at all');
  await redisClient.client.del(`SEMANTIC_LIST:${model}`);
  // Keep contextHash (E100.114) so the CONTEXT gate passes here and this test still isolates the SHAPE
  // gate: the only field removed is `shape`.
  await redisClient.client.lPush(`SEMANTIC_LIST:${model}`,
    JSON.stringify({ embedding: record.embedding, contextHash: record.contextHash, entry: record.entry, storedAt: Date.now() }));

  const log = console.log;
  console.log = () => {};
  let asJson, asProse;
  try {
    // The dangerous direction, and the reason the gate exists: a json_object caller handed prose fails
    // to parse it, which reads as an upstream outage rather than a cache miss.
    asJson = await semanticCache.findMatch(null,
      { ...payload, response_format: { type: 'json_object' } }, { embeddings: fakeEmbeddings });
    // The other direction is deliberately allowed, and it is what keeps "an upgrade is not a cache
    // flush" true: a request that demands nothing about the answer's shape can consume either form, so
    // an entry predating the gate is still served. Both properties are asserted here because the
    // asymmetry between them IS the design - see the gate in findMatch.
    asProse = await semanticCache.findMatch(null, payload, { embeddings: fakeEmbeddings });
  } finally {
    console.log = log;
  }
  assert.equal(asJson, null, 'an unproven shape must not be served to a caller that demands one');
  assert.ok(asProse, 'but a shape-neutral caller still gets it, so the gate is not a cache flush');
  assert.equal(asProse.entry.content, 'old answer');
});

// --- slot-value guard (22.3 follow-up) ---------------------------------------
// MiniLM (the local backend) scores "What happened on 2024-01-15?" vs
// "2024-03-22?" at cosine ~0.95 - a wrong answer. The guard refuses a hit
// across a literal date/number difference. A constant-vector embedder makes
// cosine 1.0 for ANY two texts, so the ONLY thing that can reject here is the
// slot guard itself - this isolates the guard from the similarity math.
const constantEmbeddings = {
  isEnabled: () => true,
  embed: () => Promise.resolve(new Array(32).fill(1))
};

test('a same-template/different-date prompt is NOT served, even at cosine 1.0', async () => {
  const model = 'router-test-model-slotguard';
  const storePayload = { model, messages: [{ role: 'user', content: 'what happened on 2024-01-15' }] };
  await semanticCache.store(null, storePayload,
    { provider: 'openai', model, content: 'answer for jan 15' }, { embeddings: constantEmbeddings });

  const differentDate = { model, messages: [{ role: 'user', content: 'what happened on 2024-03-22' }] };
  const match = await semanticCache.findMatch(null, differentDate, { embeddings: constantEmbeddings });
  assert.equal(match, null, 'a different date must be refused even though the vectors are identical');

  const sameDate = { model, messages: [{ role: 'user', content: 'what happened on 2024-01-15' }] };
  const hit = await semanticCache.findMatch(null, sameDate, { embeddings: constantEmbeddings });
  assert.ok(hit, 'the same date must still hit');
  assert.equal(hit.entry.content, 'answer for jan 15');
});

// ===== E100.121: a document inside the last user turn must not make different QUESTIONS match =====
// Fixture: real SQuAD v1.1 train contexts/questions, rajpurkar/squad, CC BY-SA 4.0 (named in the fixture file).
const SQUAD_E121 = require('./fixtures/e100-121-squad.json');
function squadPayload(ctx, q, model) {
  return {
    model: model || 'router-test-e121',
    messages: [
      { role: 'system', content: 'Answer the question using only the document below. Be brief.' },
      { role: 'user', content: `Document:\n${ctx}\n\nQuestion: ${q}` }
    ]
  };
}

test('E100.121: extractPromptText embeds only the final (question) paragraph, never the document', () => {
  const ctx = SQUAD_E121.contexts.reduce((a, b) => (a.words > b.words ? a : b));
  const p = squadPayload(ctx.context, ctx.questions[0]);
  const text = semanticCache.extractPromptText(p);
  assert.equal(text, `Question: ${ctx.questions[0]}`, 'the embedded text is the question paragraph');
  assert.ok(!text.includes(ctx.context), 'the document must not be in the embedded text');
});

test('E100.121: the document is in the context hash - same doc equal, different doc not', () => {
  const [c1, c2] = SQUAD_E121.contexts;
  const h = (c, q) => semanticCache.contextHashOf(squadPayload(c.context, q));
  assert.equal(h(c1, c1.questions[0]), h(c1, c1.questions[1]), 'same document -> same hash despite different questions');
  assert.notEqual(h(c1, c1.questions[0]), h(c2, c2.questions[0]), 'different document -> different hash');
});

test('E100.121: NONE of the different-question pairs on one document matches', async () => {
  let pairs = 0; const bad = [];
  for (const c of SQUAD_E121.contexts) {
    for (let i = 0; i < c.questions.length; i++) {
      for (let j = i + 1; j < c.questions.length; j++) {
        const model = `e121-${c.words}-${i}-${j}`;
        const A = squadPayload(c.context, c.questions[i], model);
        const B = squadPayload(c.context, c.questions[j], model);
        await semanticCache.store(null, A, { provider: 'openai', model, content: 'a' }, { embeddings: fakeEmbeddings });
        const m = await semanticCache.findMatch(null, B, { embeddings: fakeEmbeddings, threshold: 0.93 });
        pairs += 1;
        if (m) bad.push(`${c.words}w sim=${m.similarity.toFixed(4)}`);
      }
    }
  }
  assert.ok(pairs >= 50, `expected >=50 pairs, got ${pairs}`);
  assert.equal(bad.length, 0, `${bad.length}/${pairs} different-question pairs matched a document: ${bad.slice(0, 6).join(', ')}`);
});

test('E100.121: positive control - the same question under the same document still matches', async () => {
  const c = SQUAD_E121.contexts.find((x) => x.words >= 100) || SQUAD_E121.contexts[0];
  const model = 'e121-control';
  const q = c.questions[0];
  await semanticCache.store(null, squadPayload(c.context, q, model), { provider: 'openai', model, content: 'x' }, { embeddings: fakeEmbeddings });
  const m = await semanticCache.findMatch(null, squadPayload(c.context, q, model), { embeddings: fakeEmbeddings, threshold: 0.93 });
  assert.ok(m, 'the identical question under the same document must still hit');
});

test('E100.121 (a): the BANKING77 tagging layout SPLITS at its last line - only the message is embedded', () => {
  const p = { model: 'm', messages: [{ role: 'user', content: 'Classify this customer message into its BANKING77 intent:\nMy card was declined at the store' }] };
  assert.equal(semanticCache.extractPromptText(p), 'My card was declined at the store');
  assert.equal(semanticCache.extractPromptText(p).includes('Classify'), false, 'the shared instruction joins the hash, not the embedding');
});

test('E100.121 (a): a SINGLE newline before the question is split too - different questions do not match', async () => {
  const oneNl = (ctx, q, model) => ({ model: model || 'e121-nl', messages: [
    { role: 'system', content: 'Answer the question using only the document below. Be brief.' },
    { role: 'user', content: `Document:\n${ctx}\nQuestion: ${q}` }
  ] });
  let bad = [];
  for (const c of SQUAD_E121.contexts) {
    for (let i = 0; i < c.questions.length; i++) {
      for (let j = i + 1; j < c.questions.length; j++) {
        const model = `e121nl-${c.words}-${i}-${j}`;
        await semanticCache.store(null, oneNl(c.context, c.questions[i], model), { provider: 'openai', model, content: 'a' }, { embeddings: fakeEmbeddings });
        const m = await semanticCache.findMatch(null, oneNl(c.context, c.questions[j], model), { embeddings: fakeEmbeddings, threshold: 0.93 });
        if (m) bad.push(`${c.words}w`);
      }
    }
  }
  assert.equal(bad.length, 0, `single-newline different-question pairs matched: ${bad.slice(0, 6).join(', ')}`);
});

test('E100.121 (a): a CRLF prompt splits the same way as LF (dsk-harness review note)', () => {
  const ctx = SQUAD_E121.contexts.reduce((a, b) => (a.words > b.words ? a : b));
  const q = ctx.questions[0];
  const crlf = { model: 'm', messages: [{ role: 'user', content: `Document:\r\n${ctx.context}\r\nQuestion: ${q}` }] };
  assert.equal(semanticCache.extractPromptText(crlf), `Question: ${q}`);
});
