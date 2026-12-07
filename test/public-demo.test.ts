// The public demo every visitor shares (PUBLIC_DEMO=1, owner decision Q131):
// A – only an @example.com address is taken; B – the page shows the
// freelancer's e-mail masked and received events with personal keys redacted;
// C – the walk starts over every night at 03:00 Riga time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, maskEmail, startOver } from '../server.ts';
import { Trace } from '../lib/trace.ts';
import { msUntilNext } from '../lib/nightly.ts';
import type { Api } from '../lib/abillio.ts';
import { TEST_ENV, memoryState, sandboxState } from './helpers.ts';

function appWith(api: Api, state = memoryState(sandboxState()), publicDemo = true) {
  const app = createApp({ api, state, trace: new Trace(), publicUrl: 'https://demo.example.test', port: 4000, abillioOrigin: () => 'https://new.abillio.dev', onStored: () => {}, now: Date.now, pollIntervalMs: null, allowProduction: false, keyId: TEST_ENV.keyId, account: TEST_ENV.account, publicDemo });
  return { app, state };
}

const join = (app: ReturnType<typeof appWith>['app'], email: string) =>
  app.request('/join', { method: 'POST', body: new URLSearchParams({ first_name: 'Anna', last_name: 'Ozola', email, tax_country: 'LV', locale: 'lv' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });

const minting = (calls: string[]) => (async (method: string, path: string) => {
  calls.push(`${method} ${path}`);
  if (method === 'POST' && path === '/onboarding/sessions/') return { session_id: 's1', url: 'https://new.abillio.dev/s/tok', status: 'awaiting_freelancer', purpose: 'onboarding' };
  throw new Error(`${method} ${path}`);
}) as Api;

test('A: the public demo refuses a real address before calling Abillio, and takes an @example.com one', async () => {
  const calls: string[] = [];
  const { app } = appWith(minting(calls));
  const refused = await join(app, 'someone@gmail.com');
  assert.equal(refused.status, 422);
  assert.match(await refused.text(), /@example\.com/);
  assert.deepEqual(calls, []);
  assert.equal((await join(app, 'Anna+1@Example.com')).status, 200);
  assert.deepEqual(calls, ['POST /onboarding/sessions/']);
});

test('A: a private copy takes any address', async () => {
  const calls: string[] = [];
  const { app } = appWith(minting(calls), memoryState(sandboxState()), false);
  assert.equal((await join(app, 'me@company.lv')).status, 200);
});

test('B: the page masks the e-mail on the public demo and redacts personal keys in received events', async () => {
  const s = sandboxState();
  s.freelancer = { email: 'anna+1@example.com', session_id: 's1', session_url: 'https://new.abillio.dev/s/tok', engagement_id: 'e1', engagement_status: 'active', can_be_paid: false, servicing_company_slug: 'abillio-ks', requirements: null, reopened_after_session: null };
  s.events = [{ received_at: '2026-12-07T10:00:00Z', event_type: 'engagement.onboarding.completed', via: 'webhook', data: { engagement_id: 'e1', email: 'anna+1@example.com', first_name: 'Anna', last_name: 'Ozola', counterparty_name: 'Anna Ozola' } }];
  const { app } = appWith((async () => ({})) as Api, memoryState(s));
  const shown = await (await app.request('/api/state')).json();
  assert.equal(shown.freelancer.email, 'a***@example.com');
  assert.deepEqual(shown.events[0].data, { engagement_id: 'e1', email: '[redacted]', first_name: '[redacted]', last_name: '[redacted]', counterparty_name: 'Anna Ozola' });
  const html = await (await app.request('/')).text();
  assert.ok(!html.includes('anna+1@example.com'), 'the address appears nowhere on the page');
  assert.ok(html.includes('a***@example.com'));
});

test('maskEmail keeps the first letter and the domain', () => {
  assert.equal(maskEmail('anna@example.com'), 'a***@example.com');
  assert.equal(maskEmail('@example.com'), '[redacted]');
});

test('C: the nightly run waits until the next 03:00 on the Riga clock', () => {
  // 2026-12-07 12:00 UTC is 14:00 in Riga (UTC+2): 13 hours to 03:00.
  assert.equal(msUntilNext(3, 'Europe/Riga', Date.parse('2026-12-07T12:00:00Z')), 13 * 3600_000);
  // 00:30 UTC is 02:30 in Riga: half an hour.
  assert.equal(msUntilNext(3, 'Europe/Riga', Date.parse('2026-12-08T00:30:00Z')), 1800_000);
  // At 03:00 itself: the next night, never at once again.
  assert.equal(msUntilNext(3, 'Europe/Riga', Date.parse('2026-12-08T01:00:00Z')), 24 * 3600_000);
});

test('C: starting over resets the sandbox, forgets the walk and keeps the key check and webhooks', async () => {
  const s = sandboxState();
  s.freelancer = { email: 'anna@example.com', session_id: 's1', session_url: 'u', engagement_id: 'e1', engagement_status: 'active', can_be_paid: true, servicing_company_slug: 'abillio-ks', requirements: null, reopened_after_session: null };
  const state = memoryState(s);
  const calls: string[] = [];
  await startOver({ api: (async (method: string, path: string) => { calls.push(`${method} ${path}`); return {}; }) as Api, state });
  assert.deepEqual(calls, ['POST /accounts/sandbox/reset']);
  assert.equal(state.load().freelancer, null);
  assert.equal(state.load().account?.slug, 'acme');
});

test('C: a refused reset forgets nothing', async () => {
  const s = sandboxState();
  s.freelancer = { email: 'anna@example.com', session_id: 's1', session_url: 'u', engagement_id: 'e1', engagement_status: 'active', can_be_paid: true, servicing_company_slug: 'abillio-ks', requirements: null, reopened_after_session: null };
  const state = memoryState(s);
  await assert.rejects(startOver({ api: (async () => { throw new Error('refused'); }) as Api, state }));
  assert.equal(state.load().freelancer?.session_id, 's1');
});
