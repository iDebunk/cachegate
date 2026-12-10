const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const net = require('net');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

// E100.110's per-request cache-off switch. The value test sends the SAME request through the SAME router
// twice: once with "without" meaning the caches bypassed, once with them on. A second base URL or a second
// key would make the two paths differ in more than the cache, so the switch has to be a per-request header.
//
// The three properties this file pins, each able to fail on its own:
//   1. WITH the header, two identical requests dispatch to the provider TWICE and neither is a cache hit;
//   2. WITHOUT the header, the second identical request is an exact-cache hit (the switch is opt-in);
//   3. the cache-off requests WROTE nothing - a later normal request with the same text still misses.
//
// This needs a real, connected Redis (the exact cache is Redis-backed), so the file spawns its own throwaway
// instance and sets REDIS_URL before requiring server.js - the same pattern as guardrails-cache.test.js,
// because redisClient.js decides connect-or-not once, at require time.

let redisProcess;
let redisClient;
let app;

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

before(async () => {
  const redisPort = await getFreePort();
  process.env.REDIS_URL = `redis://127.0.0.1:${redisPort}`;
  process.env.MODEL_ROUTER_INTERNAL_KEY = 'cache-off-test-key';
  process.env.METRICS_LOG_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cache-off-test-')), 'metrics.jsonl');

  redisProcess = spawn('redis-server', ['--port', String(redisPort), '--save', '', '--appendonly', 'no'], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForRedisReady(redisProcess);

  redisClient = require('../redisClient');
  await redisClient.ready;
  app = require('../server').app;
});

after(async () => {
  try { await redisClient.client.quit(); } catch { /* already closed */ }
  if (redisProcess) redisProcess.kill();
});

function listen() {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, () => resolve(server));
  });
}

function request(server, options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: server.address().port, ...options },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let parsed;
          try { parsed = JSON.parse(data); } catch { parsed = data; }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function installFakeAnthropic(delayMs = 0) {
  const provider = require('../providers/anthropic');
  const originalBuildClient = provider.buildClient;
  const originalChat = provider.chat;
  const state = { dispatches: 0 };
  provider.buildClient = () => ({ __fake: true });
  provider.chat = async (client, payload) => {
    state.dispatches += 1;
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    return {
      provider: 'anthropic',
      model: payload.model,
      content: `reply-${state.dispatches}`,
      usage: { input_tokens: 1, output_tokens: 1 },
      cost_usd: 0,
      latency_ms: 1
    };
  };
  return { state, restore: () => { provider.buildClient = originalBuildClient; provider.chat = originalChat; } };
}

function configureKeys() {
  require('../server').configure({
    resolveProviderKey: async (scope, provider) => (provider === 'anthropic' ? 'fake-key' : null)
  });
}

const OPTS = (extraHeaders = {}) => ({
  method: 'POST',
  path: '/v1/chat/completions',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer cache-off-test-key', ...extraHeaders }
});
const OFF = { 'X-Cachegate-Off': '1' };

test('WITH X-Cachegate-Off: 1, two identical requests dispatch TWICE and neither is a cache hit', async (t) => {
  const fake = installFakeAnthropic();
  configureKeys();
  t.after(fake.restore);
  const server = await listen();
  t.after(() => server.close());

  const body = { model: 'claude-haiku-4-5-20251001', messages: [{ role: 'user', content: 'What is the warranty period for the ACME blender, model X200?' }] };
  const first = await request(server, OPTS(OFF), body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.notEqual(first.body.cached, true, 'the first cache-off request must not be served from a cache');
  assert.equal(fake.state.dispatches, 1);

  const second = await request(server, OPTS(OFF), body);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.notEqual(second.body.cached, true, 'with the switch on, the identical second request must NOT hit the cache');
  assert.equal(fake.state.dispatches, 2, 'the provider must be called twice when the cache is off');
});

test('WITHOUT the header, the same shape is an exact-cache hit (the switch is opt-in)', async (t) => {
  const fake = installFakeAnthropic();
  configureKeys();
  t.after(fake.restore);
  const server = await listen();
  t.after(() => server.close());

  const body = { model: 'claude-haiku-4-5-20251001', messages: [{ role: 'user', content: 'Explain the difference between a lunar eclipse and a solar eclipse.' }] };
  const first = await request(server, OPTS(), body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(fake.state.dispatches, 1);

  const second = await request(server, OPTS(), body);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.cached, true, 'without the header the second identical request must hit the exact cache');
  assert.equal(fake.state.dispatches, 1, 'a hit must not dispatch to the provider');
});

test('cache-off writes NOTHING: a later normal request with the same text still misses', async (t) => {
  const fake = installFakeAnthropic();
  configureKeys();
  t.after(fake.restore);
  const server = await listen();
  t.after(() => server.close());

  const body = { model: 'claude-haiku-4-5-20251001', messages: [{ role: 'user', content: 'Write a haiku about a silent mountain lake at dawn.' }] };
  await request(server, OPTS(OFF), body);
  await request(server, OPTS(OFF), body);
  assert.equal(fake.state.dispatches, 2);

  const normal = await request(server, OPTS(), body);
  assert.equal(normal.status, 200, JSON.stringify(normal.body));
  assert.notEqual(normal.body.cached, true, 'the cache-off pair must not have stored an entry for this text');
  assert.equal(fake.state.dispatches, 3, 'the normal request after the cache-off pair must reach the provider');
});

test('a value other than 1/true/yes/on does NOT switch the cache off', async (t) => {
  const fake = installFakeAnthropic();
  configureKeys();
  t.after(fake.restore);
  const server = await listen();
  t.after(() => server.close());

  const body = { model: 'claude-haiku-4-5-20251001', messages: [{ role: 'user', content: 'List three practical uses for a paperclip.' }] };
  const off = { 'X-Cachegate-Off': '0' };
  await request(server, OPTS(off), body);
  const second = await request(server, OPTS(off), body);
  assert.equal(second.body.cached, true, '0 must read as OFF (caching on), not as a switch');
  assert.equal(fake.state.dispatches, 1);
});

// E100.110 review (claude-ide, pr-117): coalescing is keyed on the exact cache key, which has no
// cache-off component. A cache-off request that LEAD a group would let a later normal request adopt a
// dispatch that is never cached; one that JOINED would serve the "without" half from a caching-path
// leader and understate the comparison. The fix is that a cache-off request dispatches directly - it
// neither leads nor joins - and these two cases are the control.

test('a cache-off request neither leads nor joins a coalesced group (concurrent pair)', async (t) => {
  const fake = installFakeAnthropic(300);
  configureKeys();
  t.after(fake.restore);
  const server = await listen();
  t.after(() => server.close());

  const body = { model: 'claude-haiku-4-5-20251001', messages: [{ role: 'user', content: 'Summarize the plot of Pride and Prejudice in two sentences.' }] };
  const offPromise = request(server, OPTS(OFF), body);
  await new Promise((resolve) => setTimeout(resolve, 50)); // the off request is still in flight
  const normal = await request(server, OPTS(), body);
  const off = await offPromise;

  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(normal.status, 200, JSON.stringify(normal.body));
  assert.equal(fake.state.dispatches, 2, 'the normal request must not join the cache-off leader');

  // And the normal request's own dispatch must have been stored: a later normal request is a hit.
  const third = await request(server, OPTS(), body);
  assert.equal(third.body.cached, true, 'the normal request after the racing pair must have written the cache');
  assert.equal(fake.state.dispatches, 2, 'the third request must be a cache hit, not another dispatch');
});

test('two concurrent cache-off requests both dispatch - they do not coalesce with each other', async (t) => {
  const fake = installFakeAnthropic(300);
  configureKeys();
  t.after(fake.restore);
  const server = await listen();
  t.after(() => server.close());

  const body = { model: 'claude-haiku-4-5-20251001', messages: [{ role: 'user', content: 'Give three tips for keeping a sourdough starter healthy.' }] };
  const first = request(server, OPTS(OFF), body);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = request(server, OPTS(OFF), body);
  const [a, b] = await Promise.all([first, second]);

  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(fake.state.dispatches, 2, 'the "without" path must pay for both calls, not share one');
});
