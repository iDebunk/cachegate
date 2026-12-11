// test/dashboard-unpriced.test.js - E100.120's SERVED half: the data layer can count an unpriced cost, but a
// person reads public/dashboard.html. This asserts the page renders the count beside the dollar figures (the
// Total cost card and every provider view) when it is > 0, and renders nothing at 0.
//
// It is a STATIC check of the served page's own source (a browser page has no unit-test seam here), and it
// fails against main, where none of these strings exist - that is the control, stated honestly rather than
// dressed as an executed render.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');

test('the dashboard defines one cost-with-unpriced label and uses it at every dollar site (E100.120)', () => {
  assert.match(html, /function costLabel\(cost, unpriced\)/, 'the shared costLabel helper must exist');
  const uses = (html.match(/costLabel\(/g) || []).length;
  assert.ok(uses >= 5, `expected the helper plus four render sites, found ${uses} uses`);
});

test('the Total cost card names the unpriced count when it is > 0, and shows nothing at 0', () => {
  assert.match(html, /data\.unknown_cost_requests > 0 \? ' - ' \+ data\.unknown_cost_requests \+ ' unpriced' : ''/, 'the KPI total must append the count only when > 0');
});

test('every provider view carries the count: the chart table, the bar label, and the provider table', () => {
  assert.match(html, /costLabel\(data\.by_provider\[name\]\.cost_usd, data\.by_provider\[name\]\.unknown_cost_requests\)/, 'provider chart table');
  assert.match(html, /valueLabel\.textContent = costLabel\(cost, data\.by_provider\[name\]\.unknown_cost_requests\)/, 'provider bar label');
  assert.match(html, /costLabel\(p\.cost_usd, p\.unknown_cost_requests\)/, 'provider table');
  assert.match(html, /costLabel\(d\.cost_usd, d\.unknown_cost_requests\)/, 'cost-over-time table (the day)');
});
