import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApp } from '../server.ts';
import { Trace } from '../lib/trace.ts';
import { defaultState, type RequirementItem, type Requirements, type State } from '../lib/store.ts';
import { setupDone } from '../steps/02-onboard.ts';
import { AbillioError, type Api } from '../lib/abillio.ts';
import { TEST_ENV, fileLikeState, memoryState, sandboxState } from './helpers.ts';

export function appWith(api: Api, state = memoryState(), publicUrl: string | null = null, onStored: () => void = () => {}, now: () => number = Date.now, pollIntervalMs: number | null = null, allowProduction = false) {
  const trace = new Trace();
  const app = createApp({ api, state, trace, publicUrl, port: 4000, abillioOrigin: () => 'https://new.abillio.dev', onStored, now, pollIntervalMs, allowProduction, keyId: TEST_ENV.keyId, account: TEST_ENV.account });
  return { app, trace, state };
}

test('GET / renders the company page with the five step panels', async () => {
  const { app } = appWith((async () => ({})) as Api);
  const res = await app.request('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  for (const title of ['Step 1', 'Step 2', 'Step 3', 'Step 4', 'Step 5']) assert.ok(html.includes(title), title);
});

test('GET /healthz answers ok without touching Abillio or the state', async () => {
  // A liveness probe runs every few seconds: neither an Abillio call nor a
  // read of data/state.json may decide whether the container is alive.
  const untouchable = { load: () => { throw new Error('must not be read'); }, update: () => { throw new Error('must not be written'); } };
  const { app } = appWith((async () => { throw new Error('must not be called'); }) as Api, untouchable);
  const res = await app.request('/healthz');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');
});

test('the progress line and the rail read where the walk stands off the stored state', async () => {
  // Joined, and Abillio says the freelancer can be paid.
  const joined = (): State => {
    const s = sandboxState();
    s.freelancer = { email: 'anna@example.com', session_id: 's1', session_url: 'https://new.abillio.dev/s/tok', engagement_id: 'e1', engagement_status: 'active', can_be_paid: true, servicing_company_slug: 'abillio-ks', requirements: null, reopened_after_session: null };
    return s;
  };
  // The freelancer agreed, so Abillio knows the engagement, but they cannot be
  // paid yet: what the owner met on the hosted copy.
  const invited = (): State => {
    const s = joined();
    s.freelancer = { ...s.freelancer!, engagement_status: 'invited', can_be_paid: false };
    return s;
  };
  const invoice = (status: string) => ({ id: 'inv-1', number: 'DEMO-1', status, public_url: 'https://new.abillio.dev/invoice/x' });
  const event = { received_at: '2026-10-19T10:00:00.000Z', event_type: 'engagement.onboarding.started', data: { session_id: 's1' }, via: 'webhook' as const, dedupe_key: 'k' };
  // What a reset sends about Abillio's demo freelancers (guide #faq): a real
  // event, about an engagement this walk never had.
  const demo = { received_at: '2026-10-19T10:00:00.000Z', event_type: 'engagement.invoice.paid', data: { engagement_id: 'e-demo', invoice_uuid: 'inv-demo' }, via: 'webhook' as const, dedupe_key: 'd' };
  const cases: { label: string; state: State; done: number; current: number | null; step2: string; facts?: string; expanded?: number }[] = [
    { label: 'nothing stored', state: defaultState(), done: 0, current: 1, step2: 'Not yet' },
    {
      label: 'an engagement Abillio cannot pay yet is a step under way, not one done, and says so; step 3 is up next',
      state: invited(), done: 1, current: 3, step2: 'In progress', expanded: 2,
      facts: 'engagement <code>e1</code> <code class="state is-neutral">invited</code>, can_be_paid <code>false</code>,',
    },
    { label: 'once Abillio says the freelancer can be paid, step 2 is done', state: joined(), done: 2, current: 3, step2: 'Done', facts: 'engagement <code>e1</code> <code class="state is-ok">active</code>, can_be_paid <code>true</code>,' },
    // A withdrawn mandate stops invoicing, not payouts: Abillio can still pay
    // them, and step 2 is under way again all the same (step 2b).
    { label: 'a requirement reopened after setup is a step under way again, though Abillio can still pay them', state: reopenedState('mandate'), done: 1, current: 3, step2: 'In progress', expanded: 2 },
    { label: 'a draft is not an issued invoice', state: Object.assign(joined(), { invoice: invoice('draft') }), done: 2, current: 3, step2: 'Done' },
    { label: 'an event heard before the invoice leaves the current step where it is', state: Object.assign(joined(), { events: [event] }), done: 3, current: 3, step2: 'Done' },
    { label: 'paid, and heard from Abillio: the walk is done', state: Object.assign(joined(), { invoice: invoice('paid'), events: [event] }), done: 5, current: null, step2: 'Done' },
    { label: 'an event about another walk is not step 5', state: Object.assign(joined(), { invoice: invoice('paid'), events: [demo] }), done: 4, current: 5, step2: 'Done' },
  ];
  for (const { label, state, done, current, step2, facts, expanded } of cases) {
    const html = await (await appWith((async () => ({})) as Api, memoryState(state)).app.request('/')).text();
    assert.ok(html.includes(`${done} of 5 steps done`), label);
    assert.equal(html.match(/<li class="step is-current">[\s\S]*?id="step-(\d)"/)?.[1] ?? null, current === null ? null : String(current), label);
    assert.equal(html.match(/id="step-2-title">[^<]*<\/h2><span class="step-status">(?:<span class="visually-hidden">)?([^<]*)</)?.[1], step2, label);
    if (facts) assert.ok(html.includes(facts), `${label}: step 2 says what Abillio said`);
    const open = [...html.matchAll(/<details class="panel step-panel" id="step-(\d)" open>/g)].map(m => Number(m[1]));
    assert.deepEqual(open, expanded ? [expanded] : current === null ? [] : [current], `${label}: only the next task is expanded`);
    assert.match(html, /<details class="console developer-console" id="integration">/, `${label}: diagnostics start folded`);
  }
});

test('an unsuccessful action reopens its completed step so the error can be corrected', async () => {
  const state = joinedState();
  state.invoice = { id: 'inv-1', number: 'DEMO-1', status: 'paid', public_url: '' };
  state.events = [{ received_at: '2026-10-20T10:00:00Z', event_type: 'engagement.invoice.paid', data: { invoice_uuid: 'inv-1' }, via: 'poll' }];
  const { app } = appWith((async () => { throw new Error('Connection unavailable'); }) as Api, memoryState(state));
  const before = await (await app.request('/')).text();
  assert.match(before, /Walkthrough complete/);
  assert.ok(!before.includes('id="step-1" open'));
  const failed = await (await app.request('/steps/key', { method: 'POST' })).text();
  assert.match(failed, /role="alert"[^]*Connection unavailable/);
  assert.match(failed, /<details class="panel step-panel" id="step-1" open>/);
  assert.equal([...failed.matchAll(/<details class="panel step-panel"[^>]* open>/g)].length, 1);
});

test('every font the pages name is served from here as woff2 and kept for a year; nothing asks a third party; the stylesheet is not kept', async () => {
  const { app } = appWith((async () => ({})) as Api);
  const html = await (await app.request('/')).text();
  const cssRes = await app.request('/public/style.css');
  const css = await cssRes.text();
  assert.equal(cssRes.headers.get('cache-control'), null, 'unversioned files keep the default revalidation');
  assert.ok(!/fonts\.googleapis|fonts\.gstatic/.test(html + css), 'the hosted copy must not send visitors to Google');
  const urls = new Set([
    ...[...html.matchAll(/<link rel="preload" href="([^"]+)" as="font"/g)].map(m => m[1]),
    ...[...css.matchAll(/url\("(fonts\/[^"]+\.woff2)"\)/g)].map(m => `/public/${m[1]}`),
  ]);
  assert.equal(urls.size, 2, [...urls].join(', '));
  for (const url of urls) {
    const res = await app.request(url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get('content-type'), 'font/woff2', url);
    assert.match(res.headers.get('cache-control') ?? '', /max-age=31536000/, url);
    assert.equal(new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()).slice(0, 4)), 'wOF2', url);
  }
});

test('POST /steps/key stores the account and shows the actions table; an error renders as the envelope', async () => {
  const api = (async (_m: string, path: string) => {
    if (path === '/me/session/') return { account: { id: 'a1', name: 'Acme', slug: 'acme', is_sandbox: true, kind: 'company' }, is_owner: true, user_email: 'dev@acme.test' };
    if (path === '/me/authorization/') return { actions: { 'freelancers.invite': { state: 'available' } } };
    throw new Error(path);
  }) as Api;
  const { app, state } = appWith(api);
  const res = await app.request('/steps/key', { method: 'POST' });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('Acme') && html.includes('freelancers.invite'));
  assert.match(html, /class="step-hint">Connected to Acme · Some required actions are unavailable<\/span>/, 'missing permissions remain visible in the folded summary');
  assert.ok(!html.includes('dev@acme.test'), "the key owner's e-mail is not on the page");
  assert.deepEqual(state.load().account, { id: 'a1', name: 'Acme', slug: 'acme', is_sandbox: true, key_id: TEST_ENV.keyId, env_account: '' }, 'with whether it is a sandbox, which every write route asks, and the key and ABILLIO_ACCOUNT the answer is for');
});

test("GET /api/state returns the stored state as JSON, without the webhook secret, the API key id or the freelancer's onboarding link", async () => {
  const { app } = appWith((async () => ({})) as Api);
  const res = await app.request('/api/state');
  assert.equal(res.headers.get('content-type')?.includes('application/json'), true);
  assert.deepEqual(await res.json(), defaultState());
  const withSecret = defaultState();
  withSecret.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: 'a'.repeat(60) + 'beef', url: 'https://x/webhooks/abillio' };
  withSecret.webhook_request = { url: 'https://x/webhooks/abillio', secret: 'c'.repeat(60) + 'f00d' };
  // The key check stores the key id it was made with (the running one, or the
  // page would show no account at all); .env treats it as a secret.
  withSecret.account = sandboxState().account;
  // The link is the freelancer's bearer credential until they act on it (guide #gateway).
  const token = 't'.repeat(40) + 'wxyz';
  withSecret.freelancer = { email: 'anna@example.com', session_id: 's1', session_url: `https://new.abillio.dev/s/${token}`, engagement_id: null, engagement_status: null, can_be_paid: false, servicing_company_slug: null, requirements: null, reopened_after_session: null };
  const { app: app2 } = appWith((async () => ({})) as Api, memoryState(withSecret));
  const body = await (await app2.request('/api/state')).text();
  assert.ok(!body.includes('a'.repeat(60)), 'the secret never leaves the server');
  assert.ok(!body.includes('c'.repeat(60)), "nor does a pending channel request's");
  assert.ok(!body.includes(TEST_ENV.keyId.slice(0, -4)), 'nor does the API key id');
  assert.ok(!body.includes(token.slice(0, -4)), "nor does the freelancer's onboarding link");
  assert.ok(body.includes('beef') && body.includes('f00d') && body.includes(TEST_ENV.keyId.slice(-4)) && body.includes('wxyz'), 'their last four characters identify them');
  for (const path of ['/', '/join']) {
    const html = await (await app2.request(path)).text();
    assert.ok(!html.includes('a'.repeat(60)) && !html.includes('c'.repeat(60)) && !html.includes(TEST_ENV.keyId.slice(0, -4)) && !html.includes(token.slice(0, -4)), path);
  }
});

test('the join page opens the popup from the session url and polls the status', async () => {
  // Abillio's answers move as the freelancer goes on: the engagement is
  // `invited` from when they agree, `active` once they can be paid.
  let payable = false;
  const api = (async (method: string, path: string) => {
    if (method === 'POST' && path === '/onboarding/sessions/') return { session_id: 's1', url: 'https://new.abillio.dev/s/tok', status: 'awaiting_freelancer', purpose: 'onboarding' };
    if (path === '/onboarding/sessions/s1') return payable ? { state: 'complete', can_be_paid: true, purpose: 'onboarding', requirements: [] } : { state: 'in_progress', can_be_paid: false, purpose: 'onboarding', requirements: [{ key: 'kyc', state: 'in_progress' }] };
    if (path.startsWith('/engagements/?search=')) return { count: 1, items: [{ id: 'e1', status: payable ? 'active' : 'invited', counterparty: { email: 'anna@example.com', servicing_company: { slug: 'abillio-ks' } }, compliance: { can_be_paid: payable } }] };
    throw new Error(`${method} ${path}`);
  }) as Api;
  const { app, state } = appWith(api, memoryState(sandboxState()));
  const form = new URLSearchParams({ first_name: 'Anna', last_name: 'Ozola', email: 'anna@example.com', tax_country: 'LV', locale: 'lv' });
  const created = await app.request('/join', { method: 'POST', body: form, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(created.status, 200);
  assert.deepEqual(await created.json(), { session_id: 's1', url: 'https://new.abillio.dev/s/tok', origin: 'https://new.abillio.dev' });
  assert.equal(state.load().freelancer?.session_id, 's1');
  const said = () => {
    const f = state.load().freelancer;
    return { engagement_id: f?.engagement_id, engagement_status: f?.engagement_status, can_be_paid: f?.can_be_paid };
  };
  assert.deepEqual(said(), { engagement_id: null, engagement_status: null, can_be_paid: false }, 'a new session: Abillio has said nothing about it yet');
  const status = await app.request('/join/status');
  const body = await status.json();
  assert.equal(body.state, 'in_progress');
  assert.equal(body.engagement_id, 'e1');
  assert.deepEqual(said(), { engagement_id: 'e1', engagement_status: 'invited', can_be_paid: false }, 'they agreed: an engagement, not yet one that can be paid');
  payable = true;
  await app.request('/join/status');
  assert.deepEqual(said(), { engagement_id: 'e1', engagement_status: 'active', can_be_paid: true }, 'each check stores what Abillio says now');
  const back = await app.request('/back');
  assert.ok((await back.text()).includes('close this window'));
});

test('the join page rejects a malformed e-mail before calling Abillio', async () => {
  let called = false;
  const { app } = appWith((async () => { called = true; return {}; }) as Api, memoryState(sandboxState()));
  const res = await app.request('/join', { method: 'POST', body: new URLSearchParams({ first_name: 'A', last_name: 'B', email: 'nope', tax_country: 'LV', locale: 'lv' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(res.status, 422);
  assert.equal(called, false);
});

test('a /join mint is spent once Abillio answers: after a success or a refusal the next press mints anew, while a lost answer or an idempotency-layer 409, bare or enveloped, keeps the key for the identical press to replay', async () => {
  const keys: (string | undefined)[] = [];
  const session = { session_id: 's1', url: 'https://new.abillio.dev/s/tok', status: 'awaiting_freelancer', purpose: 'onboarding' };
  const outcomes: (() => unknown)[] = [
    () => { throw new TypeError('fetch failed'); },
    () => { throw new AbillioError(409, { detail: 'A request with this idempotency key is still in progress.' }, ''); },
    () => { throw new AbillioError(409, { error: { code: 'idempotency_in_progress', message: 'A request with this idempotency key is still in progress' } }, ''); },
    () => session,
    () => ({ ...session, session_id: 's2', url: 'https://new.abillio.dev/s/tok2' }),
    () => { throw new AbillioError(409, { error: { code: 'requirements_complete', message: 'Nothing left to complete.' } }, ''); },
    () => session,
  ];
  const api = (async (_m: string, _p: string, _b: unknown, opts?: { idempotencyKey?: string }) => {
    keys.push(opts?.idempotencyKey);
    return outcomes[keys.length - 1]();
  }) as Api;
  const { app, state } = appWith(api, fileLikeState(sandboxState()));
  const press = async () => (await app.request('/join', { method: 'POST', body: new URLSearchParams({ first_name: 'Anna', last_name: 'Ozola', email: 'Anna@Example.com', tax_country: 'LV', locale: 'lv' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status;
  const statuses: number[] = [];
  for (let i = 0; i < outcomes.length; i++) statuses.push(await press());
  assert.deepEqual(statuses, [502, 502, 502, 200, 200, 502, 200]);
  assert.equal(keys[1], keys[0], 'a network failure leaves the outcome unknown: the next press reuses the key');
  assert.equal(keys[2], keys[1], 'so does a bare 409 from the idempotency layer: the key is held by an earlier request');
  assert.equal(keys[3], keys[2], 'and the same answer in the envelope, as an idempotency_* code: the identical press replays the mint whose answer was lost');
  assert.notEqual(keys[4], keys[3], 'the link is single-use and may already be spent: after a success the next press mints a new one');
  assert.notEqual(keys[5], keys[4], 'every answered press spends its key');
  assert.notEqual(keys[6], keys[5], 'Abillio refused in its own envelope (nothing left to complete): the next press is a new attempt');
  assert.deepEqual(Object.keys(state.load().idempotency).filter(action => action.startsWith('onboard:')), [], 'no mint key outlives its answer');
});

test('/join writes back only its own key, so a key another press stored meanwhile survives', async () => {
  const store = fileLikeState(sandboxState());
  const api = (async () => {
    // Another tab's press lands while the onboarding call is in flight.
    store.update(s => { s.idempotency['draft:e9'] = 'another-press'; });
    return { session_id: 's1', url: 'https://new.abillio.dev/s/tok', status: 'awaiting_freelancer', purpose: 'onboarding' };
  }) as Api;
  const { app, state } = appWith(api, store);
  const res = await app.request('/join', { method: 'POST', body: new URLSearchParams({ first_name: 'Anna', last_name: 'Ozola', email: 'anna@example.com', tax_country: 'LV', locale: 'lv' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(res.status, 200);
  assert.equal(state.load().idempotency['draft:e9'], 'another-press');
});

test('the /join key follows the exact body: a changed form never goes out under the key a lost mint holds, and the identical form replays it', async () => {
  const keys: string[] = [];
  const api = (async (_m: string, _p: string, _b: unknown, opts?: { idempotencyKey?: string }) => {
    keys.push(opts?.idempotencyKey ?? '');
    // The first mint's answer is lost on the way back.
    if (keys.length === 1) throw new TypeError('fetch failed');
    return { session_id: 's1', url: 'https://new.abillio.dev/s/tok', status: 'awaiting_freelancer', purpose: 'onboarding' };
  }) as Api;
  const { app } = appWith(api, fileLikeState(sandboxState()));
  const join = (locale: string) => app.request('/join', { method: 'POST', body: new URLSearchParams({ first_name: 'Anna', last_name: 'Ozola', email: 'anna@example.com', tax_country: 'LV', locale }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  await join('lv');
  await join('en');
  await join('lv');
  assert.notEqual(keys[1], keys[0], 'another locale: another body, so a new attempt with a new key');
  assert.equal(keys[2], keys[0], 'the form of the lost mint: the same body under the key Abillio holds for it');
});

test("GET /join pre-fills a fresh made-up address on every load, never the stored freelancer's, whose session stays in the console", async () => {
  const s = sandboxState();
  s.freelancer = { email: 'last.visitor@example.com', session_id: 's1', session_url: 'https://new.abillio.dev/s/tok', engagement_id: 'e1', engagement_status: 'active', can_be_paid: true, servicing_company_slug: 'abillio-ks', requirements: null, reopened_after_session: null };
  const { app } = appWith((async () => ({})) as Api, memoryState(s));
  const html = await (await app.request('/join')).text();
  const prefilled = /<input name="email" type="email" required value="([^"]*)">/.exec(html)?.[1];
  assert.match(prefilled ?? '', /^anna\+[0-9a-z]+@example\.com$/, 'an untouched submit mints for a new made-up address');
  assert.ok(/id="status">[\s\S]*last\.visitor@example\.com/.test(html), 'the stored session is still shown');
});

test("GET /join carries the done card hidden, for popup.js to show in the form's place: what it means and Back to company view as its action; the popup's own line has its place under How this demo connects to Abillio", async () => {
  const { app } = appWith((async () => ({})) as Api, memoryState(sandboxState()));
  const html = await (await app.request('/join')).text();
  assert.match(html, /<section class="panel join-card" id="join-start" aria-labelledby="join-form-title">[\s\S]*?<form id="join"/, "the form's card");
  const done = /<section class="panel join-card join-done" id="join-done" aria-labelledby="join-done-title" hidden>([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
  assert.match(done, /<h2 id="join-done-title" tabindex="-1">You’re set up<\/h2>/, 'a heading popup.js can move the focus to');
  assert.ok(done.includes('<p>Abillio confirmed you can be paid. Your Company can now issue your first invoice.</p>'));
  assert.ok(done.includes('<a class="button-link" href="/">Back to company view</a>'), 'the primary action, to the back office');
  assert.match(html, /<details class="console join-technical" id="session">[\s\S]*?<div id="status">[\s\S]*?<p id="popup-message" class="note"><\/p>\s*<\/details>/);
});

// What the hosted copy stored on 2026-10-20: the freelancer finished the
// popup and the engagement is `active`, but the join page was closed before
// its status check stored that they can be paid, and no webhook was connected
// to say so.
function notYetPayable(): State {
  const s = joinedState();
  s.freelancer = { ...s.freelancer!, can_be_paid: false };
  return s;
}

const SESSION_READ = 'GET /onboarding/sessions/s1';
const ENGAGEMENT_READ = 'GET /engagements/?search=anna%40example.com';

// Step 3's service list for e1: what GET /engagements/e1/services/ answers,
// the plan's catalog in Abillio's order (by group), and what the sample keeps
// of it. The names are Abillio's own text, so the page escapes them.
const SERVICES_READ = 'GET /engagements/e1/services/';
const SERVICES = [
  { slug: 'educational-subjects', name: 'Educational subjects', group: 'Learning and development', vat_mode: '', default_unit_code: '', supports_royalties: false },
  { slug: 'language-lessons', name: 'Language lessons', group: 'Learning and development', vat_mode: '', default_unit_code: '', supports_royalties: false },
  { slug: 'music-lessons', name: 'Music & singing lessons', group: 'Music & performing arts', vat_mode: '', default_unit_code: '', supports_royalties: false },
];
const STORED_SERVICES = SERVICES.map(({ slug, name, group }) => ({ slug, name, group }));

// Abillio's two status reads about Anna, recorded: the session answers
// `answer` (an Error fails the read), the engagement is e1, `active`, and
// its services are SERVICES. `meanwhile` runs while the session read is out.
function statusApi(answer: { can_be_paid: boolean } | Error, meanwhile: () => void = () => {}) {
  const calls: string[] = [];
  const api = (async (method: string, path: string) => {
    const call = `${method} ${path}`;
    calls.push(call);
    if (call === SESSION_READ) {
      meanwhile();
      if (answer instanceof Error) throw answer;
      return { state: answer.can_be_paid ? 'complete' : 'in_progress', can_be_paid: answer.can_be_paid, purpose: 'onboarding', requirements: [] };
    }
    if (call === ENGAGEMENT_READ) return { count: 1, items: [{ id: 'e1', status: 'active', counterparty: { email: 'anna@example.com', servicing_company: { slug: 'abillio-ks' } }, compliance: { can_be_paid: !(answer instanceof Error) && answer.can_be_paid } }] };
    if (call === SERVICES_READ) return SERVICES;
    throw new Error(`unexpected ${call}`);
  }) as Api;
  return { api, calls };
}

const step2Status = (html: string) => html.match(/id="step-2-title">[^<]*<\/h2><span class="step-status">(?:<span class="visually-hidden">)?([^<]*)</)?.[1];

test('opening the back office asks Abillio about a freelancer it cannot pay yet: once the session says they can be paid, step 2 is done, with no join page open and no webhook', async () => {
  // The hosted copy's bug: once the join page was closed nothing read the
  // session again, and step 2 read "In progress" for good.
  const abillio = statusApi({ can_be_paid: true });
  const { app, state } = appWith(abillio.api, fileLikeState(notYetPayable()), 'https://x');
  const html = await (await app.request('/')).text();
  assert.deepEqual(abillio.calls, [SESSION_READ, ENGAGEMENT_READ, SERVICES_READ], 'the two reads a status check makes, once each, then the services step 3 offers, now that the freelancer is ready');
  assert.deepEqual(state.load(), { ...joinedState(), services: { engagement_id: 'e1', items: STORED_SERVICES } }, 'what a status check stores: the freelancer can be paid');
  assert.ok(html.includes('2 of 5 steps done'));
  assert.equal(step2Status(html), 'Done');
});

test('a load whose reads change nothing renders the page as stored and stores nothing: the session still says not yet, the read is refused, or a newer join replaced the session while the reads were out', async () => {
  const ben = { email: 'ben@example.com', session_id: 's2', session_url: 'https://new.abillio.dev/s/t2', engagement_id: null, engagement_status: null, can_be_paid: false, servicing_company_slug: null, requirements: null, reopened_after_session: null };
  const cases: { label: string; answer: { can_be_paid: boolean } | Error; newerJoin?: boolean; calls: string[] }[] = [
    { label: 'the session still says not yet', answer: { can_be_paid: false }, calls: [SESSION_READ, ENGAGEMENT_READ] },
    // A refused read does not take the page down with it (the trace shows it).
    { label: 'the session read is refused', answer: new AbillioError(401, { error: { code: 'unauthorized', message: 'Unauthorized' } }, ''), calls: [SESSION_READ] },
    // The answer is about Anna's session, and Ben joined while it was out.
    { label: 'a newer join replaced the session', answer: { can_be_paid: true }, newerJoin: true, calls: [SESSION_READ, ENGAGEMENT_READ] },
  ];
  for (const { label, answer, newerJoin, calls } of cases) {
    const store = fileLikeState(notYetPayable());
    const abillio = statusApi(answer, () => { if (newerJoin) store.update(s => { s.freelancer = ben; }); });
    const res = await appWith(abillio.api, store, 'https://x').app.request('/');
    assert.equal(res.status, 200, label);
    const html = await res.text();
    assert.deepEqual(abillio.calls, calls, `${label}: the reads were made`);
    assert.deepEqual(store.load(), newerJoin ? { ...notYetPayable(), freelancer: ben } : notYetPayable(), `${label}: nothing is written`);
    assert.ok(html.includes('1 of 5 steps done') && step2Status(html) === 'In progress', `${label}: the page reads as stored`);
    assert.ok(!html.includes('role="alert"'), `${label}: with no error of its own`);
  }
});

test("the back office reads nothing on load unless the key is checked and a freelancer Abillio cannot pay yet is stored, or step 3's form has no service list for one it can", async () => {
  const cases: [string, State][] = [
    ['nobody has joined', sandboxState()],
    ['the freelancer can be paid and their services are stored', { ...joinedState(), services: { engagement_id: 'e1', items: STORED_SERVICES } }],
    // Past the form there is nothing left to choose.
    ['the freelancer can be paid and a draft is stored', { ...joinedState(), invoice: { id: 'inv-1', number: '', status: 'draft', public_url: '' } }],
    ['the key is not checked', { ...notYetPayable(), account: null }],
    ['the key is not checked and the freelancer can be paid', { ...joinedState(), account: null }],
    // A check stored under another key reads as none, on the page too.
    ['the key was checked under another key id', { ...notYetPayable(), account: { ...sandboxState().account!, key_id: 'key_0' } }],
  ];
  for (const [label, initial] of cases) {
    const abillio = statusApi({ can_be_paid: true });
    const res = await appWith(abillio.api, memoryState(initial), 'https://x').app.request('/');
    assert.equal(res.status, 200, label);
    assert.deepEqual(abillio.calls, [], label);
  }
});

test('on a public URL with no webhook connected, step 2 says the page learns about a freelancer it cannot pay yet only when it is opened', async () => {
  const hint = `<p class="muted">Webhooks are not connected yet, so this page learns about the freelancer's progress only when it is opened. Connect them in step 5 to hear about it as it happens.</p>`;
  const connected = { ...notYetPayable(), webhook: { channel_id: 'ch1', subscription_id: 'sub1', secret: 'a'.repeat(64), url: 'https://x/webhooks/abillio' } };
  const cases: [string, State, string | null, boolean][] = [
    ['a public URL, no webhook, not payable yet', notYetPayable(), 'https://x', true],
    ['no public URL: the server polls', notYetPayable(), null, false],
    ['webhooks connected', connected, 'https://x', false],
    ['the freelancer can be paid', joinedState(), 'https://x', false],
    ['nobody has joined', sandboxState(), 'https://x', false],
  ];
  for (const [label, initial, publicUrl, shown] of cases) {
    const html = await (await appWith(statusApi({ can_be_paid: false }).api, memoryState(initial), publicUrl).app.request('/')).text();
    assert.equal(html.includes(hint), shown, label);
    if (shown) assert.ok(html.includes(`their status updates automatically.</p>${hint}`), `${label}: right after the facts line`);
  }
});

// --- Step 2b ------------------------------------------------------------------

// The engagement as the requirement simulator answers it, and as
// GET /engagements/ lists it (abridged).
function engagementOut(requirements: Requirements | null, canBePaid: boolean) {
  return { id: 'e1', status: 'active', counterparty: { email: 'anna@example.com', servicing_company: { slug: 'abillio-ks' } }, compliance: { can_be_paid: canBePaid }, requirements };
}

function pressRequirement(app: App, outcome: string) {
  return app.request('/steps/onboard/simulate', { method: 'POST', body: new URLSearchParams({ outcome }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
}

// What popup.js sends: an empty form, the answer read as JSON or as text.
function pressUpdateLink(app: App) {
  return app.request('/steps/onboard/update-link', { method: 'POST', body: new URLSearchParams(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
}

test('a requirement simulation is an event: its key is claimed as simulate-requirement:<engagement>:<kind>:<outcome> before the call, a lost answer keeps it for the identical retry, and a settled one spends it', async () => {
  const sent: { call: string; body: unknown; key: string; claimed: Record<string, string> }[] = [];
  const store = fileLikeState(joinedState());
  const outcomes: (() => unknown)[] = [
    () => { throw new TypeError('fetch failed'); },
    () => engagementOut(reopenedList('identity_verification'), false),
    () => { throw new AbillioError(409, { error: { code: 'requirement_transition_not_allowed', message: 'The identity is not approved, so it cannot lapse.' } }, ''); },
  ];
  const api = (async (method: string, path: string, body: unknown, opts?: { idempotencyKey?: string }) => {
    sent.push({ call: `${method} ${path}`, body, key: opts?.idempotencyKey ?? '', claimed: { ...store.load().idempotency } });
    return outcomes[sent.length - 1]();
  }) as Api;
  const { app, state } = appWith(api, store);
  for (let i = 0; i < outcomes.length; i++) await pressRequirement(app, 'expired');
  assert.deepEqual(sent.map(s => [s.call, s.body]), Array(3).fill(['POST /engagements/e1/requirements/sandbox/simulate', { kind: 'identity_verification', outcome: 'expired' }]));
  assert.deepEqual(sent[0].claimed, { 'simulate-requirement:e1:identity_verification:expired': sent[0].key }, 'claimed in the store under its action before the call, and that key is the one sent');
  assert.match(sent[0].key, /^[0-9a-f-]{36}$/);
  assert.equal(sent[1].key, sent[0].key, 'no answer: the outcome is unknown, so the retry sends the same key');
  assert.notEqual(sent[2].key, sent[1].key, 'a settled simulation spends its key: the next press plays again instead of replaying');
  assert.deepEqual(state.load().idempotency, {}, 'no simulate-requirement key outlives its answer');
});

test('what a simulation answers is stored on the walk it was pressed for: what reopened, whether Abillio can still pay them, the engagement status and the session stored when it ran', async () => {
  for (const [outcome, kind] of [['expired', 'identity_verification'], ['revoked', 'mandate']] as const) {
    const canBePaid = kind === 'mandate';
    const { app, state } = appWith((async () => engagementOut(reopenedList(kind), canBePaid)) as Api, fileLikeState(joinedState()));
    assert.equal((await pressRequirement(app, outcome)).status, 200, outcome);
    const f = state.load().freelancer!;
    assert.deepEqual({ can_be_paid: f.can_be_paid, engagement_status: f.engagement_status, requirements: f.requirements, reopened_after_session: f.reopened_after_session }, { can_be_paid: canBePaid, engagement_status: 'active', requirements: reopenedList(kind), reopened_after_session: 's1' }, `${outcome}: a withdrawn mandate leaves them payable, the list says what is open, and s1's completion predates it`);
  }
  // A list Abillio could not work out (`null`) proves nothing: the one stored stays.
  const kept = fileLikeState(reopenedState('identity_verification'));
  await pressRequirement(appWith((async () => engagementOut(null, false)) as Api, kept).app, 'removed');
  assert.deepEqual(kept.load().freelancer?.requirements, reopenedList('identity_verification'), 'a null list does not wipe the stored one');
  // The answer comes back after another freelancer joined: it is e1's, not theirs.
  const store = fileLikeState(joinedState());
  const ben: State['freelancer'] = { email: 'ben@example.com', session_id: 's3', session_url: 'https://new.abillio.dev/s/t3', engagement_id: 'e2', engagement_status: 'invited', can_be_paid: false, servicing_company_slug: 'abillio-ks', requirements: null, reopened_after_session: null };
  const api = (async () => { store.update(s => { s.freelancer = ben; }); return engagementOut(reopenedList('mandate'), true); }) as Api;
  await pressRequirement(appWith(api, store).app, 'revoked');
  assert.deepEqual(store.load().freelancer, ben, 'nothing is written onto the walk that replaced it');
});

test('a refused simulation is shown in step 2 as Abillio said it, and nothing is stored, not even its key', async () => {
  const refused = new AbillioError(409, { error: { code: 'requirement_transition_not_allowed', message: 'No mandate is in force, so none can be withdrawn.', field_details: { outcome: { reason: 'no_mandate_in_force' } } } }, '');
  const { app, state } = appWith((async () => { throw refused; }) as Api, fileLikeState(joinedState()));
  const html = await (await pressRequirement(app, 'revoked')).text();
  assert.match(html, /role="alert"><p class="error-title">No mandate is in force, so none can be withdrawn\.<\/p><p class="error-code"><code>409 requirement_transition_not_allowed<\/code><\/p>/);
  assert.match(html, /<details class="panel step-panel" id="step-2" open>/, 'step 2 opens on its error');
  assert.deepEqual(state.load(), joinedState());
});

test('an outcome the sample does not offer, or a walk with no engagement yet, is refused before any call', async () => {
  const cases: [string, State, string][] = [['paid', joinedState(), "the payout simulator's outcome"], ['expired', sandboxState(), 'nobody has joined']];
  for (const [outcome, initial, label] of cases) {
    let calls = 0;
    const html = await (await pressRequirement(appWith((async () => { calls++; return {}; }) as Api, memoryState(initial)).app, outcome)).text();
    assert.ok(html.includes('Pick one of the three outcomes once a freelancer has joined (step 2).'), label);
    assert.equal(calls, 0, label);
  }
});

test('Send a new link mints an update link for the stored address under a key spent once Abillio answers, and the new session replaces the stored one; the engagement, can_be_paid and what is open stay', async () => {
  const calls: { path: string; body: unknown; key: string }[] = [];
  const api = (async (_m: string, path: string, body: unknown, opts?: { idempotencyKey?: string }) => {
    calls.push({ path, body, key: opts?.idempotencyKey ?? '' });
    return { session_id: 's2', url: 'https://new.abillio.dev/s/tok2', expires_at: '2026-10-22T09:00:00Z', status: 'awaiting_freelancer', purpose: 'update', mode: 'maintenance' };
  }) as Api;
  const { app, state } = appWith(api, fileLikeState(reopenedState('identity_verification')));
  const res = await pressUpdateLink(app);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { session_id: 's2', url: 'https://new.abillio.dev/s/tok2', origin: 'https://new.abillio.dev' }, 'the link goes to the browser that pressed, with the origin popup.js trusts');
  assert.deepEqual(calls.map(c => [c.path, c.body]), [['/onboarding/sessions/', { email: 'anna@example.com', return_url: 'http://localhost:4000/back', purpose: 'update' }]]);
  const before = reopenedState('identity_verification');
  assert.deepEqual(state.load(), { ...before, freelancer: { ...before.freelancer!, session_id: 's2', session_url: 'https://new.abillio.dev/s/tok2' } }, 'only the session moves, and no mint key is left');
  await pressUpdateLink(app);
  assert.notEqual(calls[1].key, calls[0].key, 'every answered press is a new mint: Abillio hands back the same link while it is open');
});

test('a refused update link comes back as text for the note under the button and stores nothing; a page out of date gets 409: with nobody joined nothing is sent, and once Abillio lists nothing left to complete the stored list goes', async () => {
  const refusing = (code: string) => appWith((async () => { throw new AbillioError(409, { error: { code, message: 'Refused.' } }, ''); }) as Api, fileLikeState(reopenedState('mandate')));
  const refused = refusing('onboarding_purpose_mismatch');
  const res = await pressUpdateLink(refused.app);
  assert.deepEqual([res.status, await res.text()], [502, 'onboarding_purpose_mismatch: Refused.']);
  assert.deepEqual(refused.state.load(), reopenedState('mandate'), 'nothing is stored');
  // `requirements_complete`: the list the page shows is stale, so it goes,
  // and popup.js loads the page again.
  const complete = refusing('requirements_complete');
  const stale = await pressUpdateLink(complete.app);
  assert.deepEqual([stale.status, await stale.text()], [409, 'requirements_complete: Refused.']);
  const before = reopenedState('mandate');
  assert.deepEqual(complete.state.load(), { ...before, freelancer: { ...before.freelancer!, requirements: null, reopened_after_session: null } }, 'only the list goes');
  let called = false;
  const nobody = await pressUpdateLink(appWith((async () => { called = true; return {}; }) as Api, memoryState(sandboxState())).app);
  assert.deepEqual([nobody.status, await nobody.text(), called], [409, 'Nobody has joined yet: there is no address to send a link to.', false]);
});

test('while what a simulation reopened is open, each load follows the engagement: what is still open stays, a list that reads complete makes step 2 done again (a freelancer Abillio could pay all along included), and neither a list Abillio could not work out nor a first onboarding is followed', async () => {
  // A withdrawn mandate, and the update link already minted (s2). Step 3's
  // services were read while the freelancer was ready, before it reopened.
  const update = (): State => {
    const s = reopenedState('mandate');
    s.freelancer = { ...s.freelancer!, session_id: 's2' };
    s.services = { engagement_id: 'e1', items: STORED_SERVICES };
    return s;
  };
  const complete: Requirements = { status: 'complete', due: [], upcoming: [] };
  const upcomingOnly: Requirements = { status: 'action_needed', due: [], upcoming: [{ kind: 'billing_details', state: 'upcoming', blocks: [], detail: 'address_missing', due_at: null, resource_id: null }] };
  const cases: { label: string; initial: State; listed: Requirements | null; meanwhile?: (store: ReturnType<typeof fileLikeState>) => void; requirements: Requirements | null; step2: string }[] = [
    { label: 'the mandate is still withdrawn', initial: update(), listed: reopenedList('mandate'), requirements: reopenedList('mandate'), step2: 'In progress' },
    { label: 'the freelancer granted it again', initial: update(), listed: complete, requirements: null, step2: 'Done' },
    { label: 'Abillio could not work the list out', initial: update(), listed: null, requirements: reopenedList('mandate'), step2: 'In progress' },
    { label: 'a simulation stored a newer list while the reads were out', initial: update(), listed: complete, meanwhile: store => store.update(s => { s.freelancer!.requirements = reopenedList('payout_method'); }), requirements: reopenedList('payout_method'), step2: 'In progress' },
    { label: 'a first onboarding: nothing was reopened, so the list is not kept', initial: notYetPayable(), listed: reopenedList('identity_verification'), requirements: null, step2: 'In progress' },
    // Done, since nothing blocks, and the list is still followed until Abillio closes it.
    { label: 'only something upcoming is left', initial: { ...update(), freelancer: { ...update().freelancer!, requirements: upcomingOnly } }, listed: upcomingOnly, requirements: upcomingOnly, step2: 'Done' },
  ];
  for (const { label, initial, listed, meanwhile, requirements, step2 } of cases) {
    const store = fileLikeState(initial);
    const calls: string[] = [];
    const api = (async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      if (path.startsWith('/onboarding/sessions/')) {
        meanwhile?.(store);
        return { state: 'in_progress', can_be_paid: initial.freelancer!.can_be_paid, purpose: path.endsWith('/s2') ? 'update' : 'onboarding', requirements: [] };
      }
      if (path === '/engagements/?search=anna%40example.com') return { count: 1, items: [engagementOut(listed, initial.freelancer!.can_be_paid)] };
      throw new Error(path);
    }) as Api;
    const html = await (await appWith(api, store, 'https://x').app.request('/')).text();
    assert.deepEqual(calls, [`GET /onboarding/sessions/${initial.freelancer!.session_id}`, ENGAGEMENT_READ], `${label}: the two reads, though Abillio may be able to pay them`);
    assert.deepEqual(store.load().freelancer?.requirements, requirements, label);
    assert.equal(step2Status(html), step2, label);
  }
});

test("an update link's completion heard by webhook closes what was reopened; a first link's completion delivered late does not", async () => {
  const v = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')).webhook;
  const initial = reopenedState('mandate');
  initial.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: v.secret, url: 'https://x/webhooks/abillio' };
  const { app, state } = appWith((async () => { throw new Error('a delivery reads nothing'); }) as Api, fileLikeState(initial), 'https://x', () => {}, () => Number(v.timestamp) * 1000 + 1000);
  const deliver = (session_id: string, purpose: string) => {
    const raw = JSON.stringify({ event: 'engagement.onboarding.completed', timestamp: '2026-10-21T10:00:00.000000Z', account_id: 'a1', account_name: 'Acme', data: { session_id, freelancer_account_id: 'f1', freelancer_name: 'Anna Ozola', engagement_id: 'e1', purpose, can_be_paid: true } });
    const v1 = createHmac('sha256', v.secret).update(`${v.timestamp}.`).update(raw).digest('hex');
    return app.request('/webhooks/abillio', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-timestamp': v.timestamp, 'x-signature': `t=${v.timestamp},v1=${v1}` } });
  };
  // The first link (s1) is still the stored session, and its completion arrives late.
  assert.equal((await deliver('s1', 'onboarding')).status, 200);
  assert.deepEqual(state.load().freelancer?.requirements, reopenedList('mandate'), 'a first link says nothing about what reopened after it');
  state.update(s => { s.freelancer!.session_id = 's2'; });
  assert.equal((await deliver('s2', 'update')).status, 200);
  assert.equal(state.load().freelancer?.requirements, null);
  assert.equal(step2Status(await (await app.request('/')).text()), 'Done');
});

test("in a second round the first round's update link is the session stored when the simulation runs: its completion closes nothing, neither read by the poll nor delivered late", async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const v = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')).webhook;
  // The first round closed through the update link s2 on the follow's read of
  // the engagement, before any completion of s2 was recorded.
  const closed = (): State => {
    const s = joinedState();
    s.freelancer = { ...s.freelancer!, session_id: 's2' };
    s.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: v.secret, url: 'https://x/webhooks/abillio' };
    return s;
  };
  let read!: () => void;
  const sessionRead = new Promise<void>(resolve => { read = resolve; });
  const api = (async (method: string, path: string) => {
    if (method === 'POST' && path === '/engagements/e1/requirements/sandbox/simulate') return engagementOut(reopenedList('mandate'), true);
    if (path === '/onboarding/sessions/s2') { read(); return { state: 'complete', can_be_paid: true, purpose: 'update', requirements: [] }; }
    throw new Error(path);
  }) as Api;
  // No PUBLIC_URL: Mandate withdrawn, and one poll tick reads s2, complete
  // and payable.
  const polled = fileLikeState(closed());
  await pressRequirement(appWith(api, polled, null, () => {}, Date.now, 5000).app, 'revoked');
  t.mock.timers.tick(5000);
  await sessionRead;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(polled.load().events.map(e => [e.event_type, e.data.session_id, e.via]), [['engagement.onboarding.completed', 's2', 'poll']], 'the poll found s2 complete');
  assert.deepEqual(polled.load().freelancer?.requirements, reopenedList('mandate'), 'but s2 was stored before the simulation ran: the list stays');
  assert.equal(setupDone(polled.load().freelancer), false);
  // A public URL: Abillio's own delivery of s2's completion comes in late.
  const delivered = fileLikeState(closed());
  const { app } = appWith(api, delivered, 'https://x', () => {}, () => Number(v.timestamp) * 1000 + 1000);
  await pressRequirement(app, 'revoked');
  const raw = JSON.stringify({ event: 'engagement.onboarding.completed', timestamp: '2026-10-21T10:00:00.000000Z', account_id: 'a1', account_name: 'Acme', data: { session_id: 's2', freelancer_account_id: 'f1', freelancer_name: 'Anna Ozola', engagement_id: 'e1', purpose: 'update', can_be_paid: true } });
  const v1 = createHmac('sha256', v.secret).update(`${v.timestamp}.`).update(raw).digest('hex');
  assert.equal((await app.request('/webhooks/abillio', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-timestamp': v.timestamp, 'x-signature': `t=${v.timestamp},v1=${v1}` } })).status, 200);
  assert.deepEqual(delivered.load().freelancer?.requirements, reopenedList('mandate'), 'nor does its completion delivered late');
  assert.equal(setupDone(delivered.load().freelancer), false);
});

// The back office as GET / renders it. A walk not done makes the load-time
// status check; the reads fail here, and the page renders what is stored.
async function officeHtml(s: State): Promise<string> {
  return (await appWith((async () => { throw new Error('unread'); }) as Api, memoryState(s)).app.request('/')).text();
}

test('once the freelancer can be paid, step 2 offers What happens later: one sandbox button per outcome, each posting it to /steps/onboard/simulate', async () => {
  const later = (html: string) => html.match(/<details class="sandbox-tools"><summary>What happens later<\/summary>[\s\S]*?<\/details>/)?.[0];
  const done = (await officeHtml(joinedState()));
  const tools = later(done) ?? '';
  assert.match(tools, /<form method="post" action="\/steps\/onboard\/simulate" class="outcomes">/);
  assert.deepEqual([...tools.matchAll(/<button name="outcome" value="([^"]+)">([^<]+)<\/button>/g)].map(m => [m[1], m[2]]), [['expired', 'Identity lapses'], ['removed', 'Payout method removed'], ['revoked', 'Mandate withdrawn']]);
  assert.ok(!done.includes('id="update-link"'), 'nothing reopened, so no link to send');
  assert.equal(later(await officeHtml(notYetPayable())), undefined, 'not while the freelancer is still onboarding');
  assert.equal(later(await officeHtml(reopenedState('mandate'))), undefined, 'nor while something reopened is open');
});

test('with a requirement reopened, step 2 says in plain words what needs attention and offers Send a new link for popup.js to open from the click', async () => {
  const s = reopenedState('identity_verification');
  s.freelancer!.requirements = {
    status: 'blocked',
    due: [...reopenedList('identity_verification').due, ...reopenedList('mandate').due],
    upcoming: [{ kind: 'document_signature', state: 'upcoming', blocks: ['invoices'], due_at: '2026-11-02T00:00:00Z', resource_id: 'doc-1' }],
  };
  const html = await officeHtml(s);
  assert.ok(html.includes('<p class="facts"><b>anna@example.com</b> — Setup needs attention: identity verification (expired); invoicing mandate (revoked).</p><p class="muted">Also worth doing in the same link: document signature (due 2026-11-02).</p>'), 'what is due, then apart what is ahead, each by its name and Abillio\'s word for it');
  assert.match(html, /class="step-hint">anna@example\.com · Setup needs attention<\/span>/);
  assert.equal(step2Status(html), 'In progress');
  assert.ok(html.includes('<form method="post" action="/steps/onboard/update-link" id="update-link" data-origin="https://new.abillio.dev"><button>Send a new link</button></form>'), 'the origin popup.js trusts a message from');
  assert.ok(html.includes('<p id="popup-note" class="note" aria-live="polite"></p>'));
  assert.ok(html.includes('<script src="/public/steps.js"></script><script src="/public/popup.js"></script>'), 'popup.js before app.js, so its submit handler runs first');
  assert.ok(!html.includes('What happens later'));
});

test('step 2 says what blocks, and apart what is merely worth doing in the same link; with only something upcoming left nothing blocks, and the step is done', async () => {
  const identity = reopenedList('identity_verification').due[0];
  // What a gateway freelancer never gives in the first-time lane.
  const billing: RequirementItem = { kind: 'billing_details', state: 'upcoming', blocks: [], detail: 'address_missing', due_at: null, resource_id: null };
  const listed = (due: RequirementItem[], upcoming: RequirementItem[], canBePaid: boolean): State => {
    const s = joinedState();
    s.freelancer = { ...s.freelancer!, can_be_paid: canBePaid, requirements: { status: due.length ? 'blocked' : 'action_needed', due, upcoming }, reopened_after_session: 's1' };
    return s;
  };
  const aside = '<p class="muted">Also worth doing in the same link: billing details (address missing).</p>';
  const cases: [string, State, string, string, boolean][] = [
    ['something due only', listed([identity], [], false), 'In progress', 'Setup needs attention: identity verification (expired).', false],
    ['something due and something upcoming', listed([identity], [billing], false), 'In progress', 'Setup needs attention: identity verification (expired).', true],
    ['something upcoming only', listed([], [billing], true), 'Done', 'Abillio confirms this freelancer is ready to be paid.', true],
  ];
  for (const [label, s, step2, facts, worthDoing] of cases) {
    const html = await officeHtml(s);
    assert.equal(step2Status(html), step2, label);
    assert.ok(html.includes(`<p class="facts"><b>anna@example.com</b> — ${facts}</p>${worthDoing ? aside : ''}`), label);
    assert.equal(html.includes('id="update-link"'), true, `${label}: the link that does it`);
  }
});

test('what Abillio says about a requirement is escaped on the page, and a kind the sample does not know is said by its own name', async () => {
  const s = reopenedState('mandate');
  s.freelancer!.requirements = {
    status: 'action_needed',
    due: [],
    upcoming: [
      { kind: '<img src=x onerror=alert(1)>', state: 'upcoming', blocks: [] },
      { kind: 'new_requirement', state: 'upcoming', blocks: [], detail: '<b>soon</b>', due_at: '2026-11-02T00:00:00Z' },
    ],
  };
  const html = await officeHtml(s);
  assert.ok(!html.includes('<img src=x') && !html.includes('<b>soon</b>'));
  assert.ok(html.includes('Also worth doing in the same link: &lt;img src=x onerror=alert(1)&gt;; new requirement (&lt;b&gt;soon&lt;/b&gt;, due 2026-11-02).'));
});

// --- Step 3 -------------------------------------------------------------------

type App = ReturnType<typeof appWith>['app'];
type Call = { method: string; path: string; body: unknown; key: string };

// A freelancer who joined (engagement e1, which Abillio can pay) on account a1:
// what the issue route needs.
function joinedState(): State {
  const s = sandboxState();
  s.freelancer = { email: 'anna@example.com', session_id: 's1', session_url: 'https://new.abillio.dev/s/t', engagement_id: 'e1', engagement_status: 'active', can_be_paid: true, servicing_company_slug: 'abillio-ks', requirements: null, reopened_after_session: null };
  return s;
}

// What the engagement lists once a simulation reopened `kind` (step 2b): one
// item due, as the requirements registry words it. Identity and the payout
// method stop payouts, and with them invoicing; a mandate stops invoicing only.
function reopenedList(kind: 'identity_verification' | 'payout_method' | 'mandate'): Requirements {
  const items = {
    identity_verification: { detail: 'expired', blocks: ['payouts', 'invoices'], due_at: '2026-10-21T09:00:00Z', resource_id: null },
    payout_method: { detail: 'not_started', blocks: ['payouts', 'invoices'], due_at: null, resource_id: null },
    mandate: { detail: 'revoked', blocks: ['invoices'], due_at: null, resource_id: 'e1' },
  };
  return { status: 'blocked', due: [{ kind, state: 'due', ...items[kind] }], upcoming: [] };
}

// joinedState() after such a simulation. Abillio can still pay a freelancer
// whose mandate was withdrawn; not one whose identity or payout method went.
// The list reopened after s1, the session stored when the simulation ran.
function reopenedState(kind: 'identity_verification' | 'payout_method' | 'mandate'): State {
  const s = joinedState();
  s.freelancer = { ...s.freelancer!, can_be_paid: kind === 'mandate', requirements: reopenedList(kind), reopened_after_session: 's1' };
  return s;
}

const kycMissing = () => new AbillioError(409, { error: { code: 'kyc_missing', message: 'Identity not verified', blockers: [{ code: 'kyc_missing', message: 'Identity not verified', capability: 'send_invoice' }] } }, '');

// Abillio as step 3 meets it, idempotency included: the services e1's plan
// offers (SERVICES, which the page reads); a draft key it has seen answers
// with that draft again, a new key drafts another invoice; an issue answers
// `pending`, as staging does for a self-client invoice. `answer` may take
// over any call first (throw to fail it).
function fakeIssueApi(answer: (call: Call) => unknown = () => undefined) {
  const calls: Call[] = [];
  const draftForKey = new Map<string, string>();
  const out = (id: string, status: string) => ({ id, invoice_number: id.toUpperCase(), status, public_url: `https://new.abillio.dev/invoice/${id}`, amounts: { total: { amount: '121.00', currency: 'EUR' } } });
  const api = (async (method: string, path: string, body: unknown, opts?: { idempotencyKey?: string }) => {
    const call = { method, path, body, key: opts?.idempotencyKey ?? '' };
    calls.push(call);
    const taken = await answer(call);
    if (taken !== undefined) return taken;
    if (method === 'GET' && path === '/accounts/clients/?limit=100') return { count: 1, items: [{ id: 'c-self', name: 'Acme', company_account_id: 'a1' }] };
    if (`${method} ${path}` === SERVICES_READ) return SERVICES;
    if (method === 'POST' && path === '/engagements/e1/invoices/') {
      if (!draftForKey.has(call.key)) draftForKey.set(call.key, `inv-${draftForKey.size + 1}`);
      return out(draftForKey.get(call.key)!, 'draft');
    }
    const issue = /^\/engagements\/e1\/invoices\/([^/]+)\/issue$/.exec(path);
    if (method === 'POST' && issue) return out(issue[1], 'pending');
    throw new Error(`unexpected ${method} ${path}`);
  }) as Api;
  return {
    api,
    calls,
    drafts: () => calls.filter(c => c.method === 'POST' && c.path === '/engagements/e1/invoices/'),
    issues: () => calls.filter(c => c.method === 'POST' && c.path.endsWith('/issue')),
  };
}

function pressIssue(app: App, form: Record<string, string> = { description: 'Tutoring, October', unit_price: '100.00', currency_code: 'EUR' }) {
  return app.request('/steps/issue', { method: 'POST', body: new URLSearchParams(form), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
}

test('re-joining with the same e-mail keeps steps 3 and 4; a different engagement found later starts them over', async () => {
  const sessionFor: Record<string, string> = { 'anna@example.com': 's2', 'ben@example.com': 's3' };
  const api = (async (method: string, path: string, body: unknown) => {
    if (method === 'POST' && path === '/onboarding/sessions/') {
      const id = sessionFor[(body as { email: string }).email.toLowerCase()];
      return { session_id: id, url: `https://new.abillio.dev/s/${id}`, status: 'awaiting_freelancer', purpose: 'onboarding' };
    }
    if (method === 'GET' && path.startsWith('/onboarding/sessions/')) return { state: 'in_progress', can_be_paid: false, purpose: 'onboarding', requirements: [] };
    if (method === 'GET' && path === '/engagements/?search=Anna%40Example.com') return { count: 1, items: [{ id: 'e1', status: 'active', counterparty: { email: 'anna@example.com', servicing_company: { slug: 'abillio-ks' } }, compliance: { can_be_paid: true } }] };
    if (method === 'GET' && path === '/engagements/?search=ben%40example.com') return { count: 1, items: [{ id: 'e2', status: 'invited', counterparty: { email: 'ben@example.com', servicing_company: { slug: 'abillio-ks' } }, compliance: { can_be_paid: false } }] };
    throw new Error(`unexpected ${method} ${path}`);
  }) as Api;
  const initial = joinedState();
  initial.invoice = { id: 'inv-1', number: 'INV-1', status: 'pending', public_url: 'https://new.abillio.dev/invoice/inv-1' };
  initial.invoice_request = { engagement_id: 'e1', description: 'Tutoring, October', unit_price: '100.00', currency_code: 'EUR', issued_date: '2026-10-19', due_date: '2026-11-02' };
  initial.payout = { id: 'p1', status: 'pending' };
  initial.services = { engagement_id: 'e1', items: STORED_SERVICES };
  // What a simulation reopened on e1 (step 2b) goes with the engagement.
  initial.freelancer!.requirements = reopenedList('mandate');
  const { app, state } = appWith(api, fileLikeState(initial));
  const join = (email: string) => app.request('/join', { method: 'POST', body: new URLSearchParams({ first_name: 'Anna', last_name: 'Ozola', email, tax_country: 'LV', locale: 'lv' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const steps34 = () => { const s = state.load(); return { invoice: s.invoice, invoice_request: s.invoice_request, payout: s.payout, services: s.services }; };
  const before = steps34();
  assert.equal((await join('Anna@Example.com')).status, 200);
  await app.request('/join/status');
  assert.equal(state.load().freelancer?.session_id, 's2', 'a new session for the same freelancer');
  assert.equal(state.load().freelancer?.engagement_id, 'e1', 'on the same engagement');
  assert.deepEqual(steps34(), before, 'steps 3 and 4 stay as they were');
  assert.deepEqual(state.load().freelancer?.requirements, reopenedList('mandate'), 'and so does what a simulation reopened on that engagement');
  assert.equal((await join('ben@example.com')).status, 200);
  await app.request('/join/status');
  assert.equal(state.load().freelancer?.engagement_id, 'e2');
  assert.deepEqual(steps34(), { invoice: null, invoice_request: null, payout: null, services: null }, 'another engagement starts steps 3 and 4 over, its service list with them');
  assert.equal(state.load().freelancer?.requirements, null, 'another freelancer starts with nothing reopened');
});

test('with nothing pending, an empty description or unit price is refused before any call', async () => {
  const abillio = fakeIssueApi();
  const { app, state } = appWith(abillio.api, fileLikeState(joinedState()));
  const forms: Record<string, string>[] = [{ description: ' ', unit_price: '100.00', currency_code: 'EUR' }, { description: 'Tutoring', unit_price: '', currency_code: 'EUR' }, {}];
  for (const form of forms) {
    assert.ok((await (await pressIssue(app, form)).text()).includes('Fill in the description and the unit price'), JSON.stringify(form));
  }
  assert.equal(abillio.calls.length, 0);
  assert.equal(state.load().invoice_request, null);
});

test("a stored request for another engagement is not re-sent: the press drafts the joined freelancer's form", async () => {
  const abillio = fakeIssueApi();
  const initial = joinedState();
  initial.invoice_request = { engagement_id: 'e0', description: 'The previous freelancer', unit_price: '10.00', currency_code: 'EUR', issued_date: '2026-10-01', due_date: '2026-10-15' };
  const { app, state } = appWith(abillio.api, fileLikeState(initial));
  await pressIssue(app);
  const drafts = abillio.drafts();
  assert.equal(drafts.length, 1, 'drafted on e1, not on the stale request\'s e0');
  assert.equal((drafts[0].body as { items: { description: string }[] }).items[0].description, 'Tutoring, October');
  assert.equal(state.load().invoice_request?.engagement_id, 'e1');
});

test('POST /steps/issue drafts and issues in one go and shows a 409 as blockers', async () => {
  const abillio = fakeIssueApi(call => { if (call.path.endsWith('/issue')) throw kycMissing(); });
  const { app, state } = appWith(abillio.api, memoryState(joinedState()));
  const html = await (await pressIssue(app)).text();
  assert.ok(html.includes('<ul class="blockers"><li><span class="blocker-message">Identity not verified</span><span class="blocker-meta"><code>kyc_missing</code> <small>(send_invoice)</small></span></li></ul>'), 'every blocker shows its message, diagnostic code and capability');
  assert.equal(state.load().invoice?.status, 'draft', 'the draft is kept so a retry only issues');
  assert.equal(abillio.issues().length, 1);
});

// The issue form's items, as the draft call sent them.
const draftedItems = (abillio: ReturnType<typeof fakeIssueApi>) => (abillio.drafts()[0]?.body as { items: unknown[] } | undefined)?.items;
const servicesReads = (abillio: ReturnType<typeof fakeIssueApi>) => abillio.calls.filter(c => `${c.method} ${c.path}` === SERVICES_READ).length;

test("once the freelancer can be paid, the back office reads the services their plan offers, once, and step 3 offers them before the description, grouped as Abillio lists them, the first one chosen; the press sends the chosen one's slug on the line", async () => {
  const abillio = fakeIssueApi();
  const { app, state } = appWith(abillio.api, fileLikeState(joinedState()));
  const html = await (await app.request('/')).text();
  await app.request('/');
  assert.equal(servicesReads(abillio), 1, 'read once, then served from what is stored');
  assert.deepEqual(state.load().services, { engagement_id: 'e1', items: STORED_SERVICES });
  // A select with nothing marked selected starts on its first option.
  assert.ok(html.includes('<div class="fields"><label class="wide service">Service <select name="service_slug"><optgroup label="Learning and development"><option value="educational-subjects">Educational subjects</option><option value="language-lessons">Language lessons</option></optgroup><optgroup label="Music &amp; performing arts"><option value="music-lessons">Music &amp; singing lessons</option></optgroup></select></label><label class="wide">Description'));
  await pressIssue(app, { service_slug: 'language-lessons', description: 'Tutoring, October', unit_price: '100.00', currency_code: 'EUR' });
  assert.deepEqual(draftedItems(abillio), [{ service_slug: 'language-lessons', description: 'Tutoring, October', quantity: '1', unit_price: '100.00', unit_code: 'HUR' }]);
  assert.equal(state.load().invoice_request?.service_slug, 'language-lessons', 'stored with the request, so a retry re-sends it');
});

test('with no service to choose, step 3 has no select and says why in a muted line, and the line goes without a service: the plan offers none, which is kept, or the read failed, which the next load tries again', async () => {
  const cases: { label: string; answer: () => unknown; line: string; stored: State['services']; reads: number }[] = [
    { label: 'the plan offers none', answer: () => [], line: '<p class="muted">Abillio lists no services for this freelancer’s plan, so the invoice line goes without one.</p>', stored: { engagement_id: 'e1', items: [] }, reads: 1 },
    {
      label: 'the read fails',
      answer: () => { throw new AbillioError(404, { error: { code: 'not_found', message: 'Engagement not found.' } }, ''); },
      line: '<p class="muted">The freelancer’s services could not be read, so the invoice line goes without one. Reload the page to try again.</p>',
      stored: null,
      reads: 2,
    },
  ];
  for (const { label, answer, line, stored, reads } of cases) {
    const abillio = fakeIssueApi(call => (`${call.method} ${call.path}` === SERVICES_READ ? answer() : undefined));
    const { app, state } = appWith(abillio.api, fileLikeState(joinedState()));
    const html = await (await app.request('/')).text();
    assert.ok(!html.includes('name="service_slug"'), `${label}: no select`);
    assert.ok(html.includes(line), `${label}: the muted line says why`);
    assert.ok(!html.includes('role="alert"'), `${label}: the page itself did not fail`);
    assert.deepEqual(state.load().services, stored, label);
    await app.request('/');
    assert.equal(servicesReads(abillio), reads, label);
    await pressIssue(app);
    assert.deepEqual(draftedItems(abillio), [{ description: 'Tutoring, October', quantity: '1', unit_price: '100.00', unit_code: 'HUR' }], `${label}: no service_slug on the line`);
  }
});

test('one draft per engagement: after a 409 the next press issues the stored draft, and a press after issuing repeats only the issue call', async () => {
  let payable = false;
  const abillio = fakeIssueApi(call => { if (call.path.endsWith('/issue') && !payable) throw kycMissing(); });
  // fileLikeState, like state.json: what a press stores never reaches the
  // copy that press loaded.
  const { app, state } = appWith(abillio.api, fileLikeState(joinedState()));
  assert.ok((await (await pressIssue(app)).text()).includes('kyc_missing'), 'not payable yet: the draft is made, the issue answers the blockers');
  payable = true;
  await pressIssue(app);
  assert.equal(state.load().invoice?.status, 'pending');
  // What a later step's read-back would store; a replayed answer must not undo it.
  state.update(s => { if (s.invoice) s.invoice.status = 'paid'; });
  await pressIssue(app, { description: 'Edited', unit_price: '90.00', currency_code: 'EUR' });
  assert.equal(abillio.drafts().length, 1, 'never drafted again, whatever the form says');
  const keys = abillio.issues().map(c => c.key);
  assert.equal(keys.length, 3);
  assert.notEqual(keys[1], keys[0], 'the 409 spent the first issue key: the next press is a new attempt');
  assert.equal(keys[2], keys[1], 'the press after issuing repeats the issue under its key, so Abillio replays it');
  assert.deepEqual(state.load().invoice, { id: 'inv-1', number: 'INV-1', status: 'paid', public_url: 'https://new.abillio.dev/invoice/inv-1' }, 'the replayed answer is not written over what is stored');
});

test('after a failed keyed call the next press keeps the key while the outcome is unknown, re-sending the stored request byte for byte', async () => {
  const edited = { description: 'Edited', unit_price: '90.00', currency_code: 'EUR' };
  // `retry` is the second press's form: an edited one, or none at all, which
  // is what the Retry button sends (its fields sit in a disabled fieldset).
  const cases: { name: string; call: 'draft' | 'issue'; failure: () => Error; kept: boolean; retry: Record<string, string> }[] = [
    { name: 'network failure on the draft', call: 'draft', failure: () => new TypeError('fetch failed'), kept: true, retry: edited },
    { name: 'bare 409 on the draft', call: 'draft', failure: () => new AbillioError(409, { detail: 'A request with this idempotency key is still in progress.' }, ''), kept: true, retry: {} },
    { name: 'idempotency_in_progress on the draft', call: 'draft', failure: () => new AbillioError(409, { error: { code: 'idempotency_in_progress', message: 'A request with this idempotency key is still in progress' } }, ''), kept: true, retry: {} },
    { name: 'idempotency_reconciliation_required on the issue', call: 'issue', failure: () => new AbillioError(409, { error: { code: 'idempotency_reconciliation_required', message: 'The earlier request under this key requires reconciliation' } }, ''), kept: true, retry: edited },
    { name: '503 on the issue', call: 'issue', failure: () => new AbillioError(503, null, 'upstream unavailable'), kept: true, retry: edited },
    { name: 'enveloped 422 on the draft', call: 'draft', failure: () => new AbillioError(422, { error: { code: 'validation_failed', message: 'Validation failed' } }, ''), kept: false, retry: edited },
  ];
  for (const { name, call, failure, kept, retry } of cases) {
    let failed = false;
    const abillio = fakeIssueApi(c => {
      const isTheCall = c.method === 'POST' && (call === 'issue' ? c.path.endsWith('/issue') : c.path === '/engagements/e1/invoices/');
      if (isTheCall && !failed) { failed = true; throw failure(); }
    });
    let now = Date.parse('2026-10-19T10:00:00Z');
    const { app, state } = appWith(abillio.api, fileLikeState(joinedState()), null, () => {}, () => now);
    await pressIssue(app);
    // The retry comes a day later.
    now += 86_400_000;
    await pressIssue(app, retry);
    const tried = call === 'issue' ? abillio.issues() : abillio.drafts();
    assert.equal(tried.length, 2, name);
    if (kept) {
      assert.equal(tried[1].key, tried[0].key, `${name}: the outcome is unknown, so the same key goes again`);
      assert.deepEqual(tried[1].body, tried[0].body, `${name}: with the same bytes, whatever the day or the form`);
    } else {
      assert.notEqual(tried[1].key, tried[0].key, `${name}: refused for certain, so the next press is a new attempt`);
      assert.equal((tried[1].body as { items: { description: string }[] }).items[0].description, 'Edited', `${name}: built from the form as it is now`);
    }
    assert.equal(state.load().invoice?.status, 'pending', `${name}: the retry completes`);
  }
});

test('a refused GET of the clients touches no stored key: Abillio saw no keyed call in that press', async () => {
  const abillio = fakeIssueApi(call => { if (call.method === 'GET') throw new AbillioError(429, { error: { code: 'rate_limited', message: 'Too many requests' } }, ''); });
  const initial = joinedState();
  initial.invoice_request = { engagement_id: 'e1', description: 'Tutoring, October', unit_price: '100.00', currency_code: 'EUR', issued_date: '2026-10-19', due_date: '2026-11-02' };
  initial.idempotency = { 'draft:e1': 'kept-after-a-network-failure', 'onboard:anna@example.com': 'k-onboard' };
  const { app, state } = appWith(abillio.api, fileLikeState(initial));
  assert.ok((await (await pressIssue(app)).text()).includes('rate_limited'));
  assert.deepEqual(state.load().idempotency, initial.idempotency);
  assert.deepEqual(state.load().invoice_request, initial.invoice_request, 'and the request still waits to be re-sent');
  assert.equal(abillio.calls.filter(c => c.method === 'POST').length, 0);
});

test('two overlapping presses send one request under one key, whichever got further first', async () => {
  // The first press is held at its draft call (it has stored its request and
  // claimed the key) or at the clients read (it has stored nothing yet); the
  // second press, with another form, runs to the end meanwhile.
  for (const holdAt of ['draft', 'clients read'] as const) {
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    let reached = () => {};
    const firstHeld = new Promise<void>(resolve => { reached = resolve; });
    let seen = 0;
    const abillio = fakeIssueApi(async call => {
      const isHeldCall = holdAt === 'draft' ? call.method === 'POST' && call.path === '/engagements/e1/invoices/' : call.method === 'GET';
      if (isHeldCall && ++seen === 1) { reached(); await held; }
    });
    const { app, state } = appWith(abillio.api, fileLikeState(joinedState()));
    const first = pressIssue(app);
    await firstHeld;
    await pressIssue(app, { description: 'Edited', unit_price: '90.00', currency_code: 'EUR' });
    release();
    await first;
    const drafts = abillio.drafts();
    assert.equal(drafts.length, 2, holdAt);
    assert.equal(drafts[1].key, drafts[0].key, `${holdAt}: the key claimed first serves both presses`);
    assert.deepEqual(drafts[1].body, drafts[0].body, `${holdAt}: and so does the request stored first`);
    assert.deepEqual({ id: state.load().invoice?.id, status: state.load().invoice?.status }, { id: 'inv-1', status: 'pending' }, holdAt);
  }
});

test('a refusal forgets only the key its own call sent: a key and a request another press stored meanwhile stay', async () => {
  const store = fileLikeState(joinedState());
  const theirs = { engagement_id: 'e1', description: 'Their press', unit_price: '50.00', currency_code: 'EUR', issued_date: '2026-10-19', due_date: '2026-11-02' };
  const abillio = fakeIssueApi(call => {
    if (call.method !== 'POST') return;
    // While this call is out, another press claims the action afresh and stores its own request.
    store.update(s => { s.idempotency['draft:e1'] = 'their-key'; s.invoice_request = theirs; });
    throw new AbillioError(422, { error: { code: 'validation_failed', message: 'Validation failed' } }, '');
  });
  const { app, state } = appWith(abillio.api, store);
  await pressIssue(app);
  assert.equal(state.load().idempotency['draft:e1'], 'their-key');
  assert.deepEqual(state.load().invoice_request, theirs);
});

test("the issue route writes only onto the walk it acted on: an answer that comes back after another freelancer was found stores nothing on their walk, and the press goes no further", async () => {
  // While a call is out, /join/status finds another freelancer and starts steps 3 and 4 over.
  const moveOn = (s: State) => {
    s.freelancer = { email: 'ben@example.com', session_id: 's2', session_url: 'https://new.abillio.dev/s/t2', engagement_id: 'e2', engagement_status: 'invited', can_be_paid: false, servicing_company_slug: 'abillio-ks', requirements: null, reopened_after_session: null };
    s.invoice = null; s.invoice_request = null; s.payout = null;
  };
  const cases = [
    { during: 'the clients read', drafts: 0, issues: 0 },
    { during: 'the draft', drafts: 1, issues: 0 },
    { during: 'the issue', drafts: 1, issues: 1 },
  ] as const;
  for (const { during, drafts, issues } of cases) {
    const store = fileLikeState(joinedState());
    const abillio = fakeIssueApi(call => {
      const isIt = during === 'the clients read' ? call.method === 'GET' : during === 'the draft' ? call.path === '/engagements/e1/invoices/' : call.path.endsWith('/issue');
      if (isIt) store.update(moveOn);
    });
    const html = await (await pressIssue(appWith(abillio.api, store).app)).text();
    const s = store.load();
    assert.deepEqual({ invoice: s.invoice, invoice_request: s.invoice_request }, { invoice: null, invoice_request: null }, `${during}: nothing of e1's is stored on e2's walk`);
    assert.ok(html.includes('The walk moved on while this press was out'), `${during}: and the page says why`);
    assert.deepEqual([abillio.drafts().length, abillio.issues().length], [drafts, issues], `${during}: nothing more goes out for e1 once the walk has moved on`);
  }
});

// --- Step 4 -------------------------------------------------------------------

function pressSimulate(app: App, outcome: string) {
  return app.request('/steps/pay/simulate', { method: 'POST', body: new URLSearchParams({ outcome }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
}

// joinedState() with invoice inv-1 issued and, once Abillio made one, its payout.
function issuedState(status = 'pending', payout: State['payout'] = null): State {
  const s = joinedState();
  s.invoice = { id: 'inv-1', number: 'INV-1', status, public_url: 'https://new.abillio.dev/invoice/inv-1' };
  s.payout = payout;
  return s;
}

test('the pay routes fund, pay and settle, storing the payout', async () => {
  const deposits: { body: unknown; key: string }[] = [];
  const api = (async (method: string, path: string, body: unknown, opts?: { idempotencyKey?: string }) => {
    if (path === '/accounts/wallet/sandbox/simulate-deposit') { deposits.push({ body, key: opts?.idempotencyKey ?? '' }); return [{ company_slug: 'abillio-services-ou', available: { amount: '250.00' } }]; }
    if (path === '/accounts/wallet/pay-invoice/') return { created: true, operation_id: 'op-1' };
    if (path === '/engagements/e1/payouts/?invoice_uuid=inv-1') return { items: [{ id: 'p1', status: 'pending', invoice_uuid: 'inv-1' }] };
    if (path === '/engagements/e1/payouts/p1/sandbox/simulate') return { id: 'p1', status: 'paid' };
    if (path === '/engagements/e1/payouts/p1') return { id: 'p1', status: 'paid' };
    if (path === '/accounts/invoices/inv-1/') return { id: 'inv-1', invoice_number: 'A-1', status: 'paid', public_url: 'u' };
    throw new Error(`${method} ${path}`);
  }) as Api;
  const initial = sandboxState();
  // Served by the Estonian company, not the default one: the deposit has to land on the freelancer's.
  initial.freelancer = { email: 'anna@example.com', session_id: 's1', session_url: 'https://new.abillio.dev/s/t', engagement_id: 'e1', engagement_status: 'active', can_be_paid: true, servicing_company_slug: 'abillio-services-ou', requirements: null, reopened_after_session: null };
  initial.invoice = { id: 'inv-1', number: 'A-1', status: 'approved', public_url: 'u' };
  const { app, state } = appWith(api, memoryState(initial));
  const fund = () => app.request('/steps/pay/fund', { method: 'POST', body: new URLSearchParams({ amount: '250.00' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal((await fund()).status, 200);
  assert.equal((await fund()).status, 200);
  const sent = { amount: '250.00', currency: 'EUR', company: 'abillio-services-ou' };
  assert.deepEqual(deposits.map(d => d.body), [sent, sent], 'the amount, in EUR, on the company serving the freelancer');
  assert.notEqual(deposits[1].key, deposits[0].key, 'a deposit is a new event every press, so each carries a fresh key');
  assert.equal((await app.request('/steps/pay/pay', { method: 'POST' })).status, 200);
  assert.equal(state.load().invoice?.status, 'paid', 'the invoice is read back after paying');
  assert.equal(state.load().payout?.status, 'pending');
  assert.equal((await pressSimulate(app, 'paid')).status, 200);
  assert.equal(state.load().payout?.status, 'paid');
});

test('Pay keeps its key until Abillio refuses the payment itself: a lost answer, a refused lookup after paying and a repeated press all replay', async () => {
  const keys: string[] = [];
  const outcomes: (() => unknown)[] = [
    () => { throw new AbillioError(409, { error: { code: 'insufficient_balance', message: 'Insufficient balance' } }, ''); },
    () => { throw new TypeError('fetch failed'); },
    () => ({ created: true, operation_id: 'op-1' }),
    () => ({ created: true, operation_id: 'op-1' }),
  ];
  const api = (async (method: string, path: string, _b: unknown, opts?: { idempotencyKey?: string }) => {
    if (method === 'POST' && path === '/accounts/wallet/pay-invoice/') { keys.push(opts?.idempotencyKey ?? ''); return outcomes[keys.length - 1](); }
    if (path === '/engagements/e1/payouts/?invoice_uuid=inv-1') {
      // Right after the payment that went through, the lookup is refused in
      // Abillio's envelope: a verified 4xx, but of a read, not of the payment.
      if (keys.length === 3) throw new AbillioError(429, { error: { code: 'rate_limited', message: 'Too many requests' } }, '');
      return { items: [{ id: 'p1', status: 'pending', invoice_uuid: 'inv-1' }] };
    }
    if (path === '/accounts/invoices/inv-1/') return { id: 'inv-1', status: 'paid' };
    throw new Error(`unexpected ${method} ${path}`);
  }) as Api;
  // fileLikeState, like state.json: a key minted on the copy a press loaded is
  // lost unless the route stores it.
  const { app, state } = appWith(api, fileLikeState(issuedState()));
  const press = async () => (await app.request('/steps/pay/pay', { method: 'POST' })).text();
  assert.ok((await press()).includes('insufficient_balance'), 'the refusal is shown as is');
  await press();
  assert.ok((await press()).includes('rate_limited'), 'so is the refused lookup');
  assert.equal(state.load().invoice?.status, 'pending', 'nothing was read back, so Pay is still offered');
  await press();
  assert.equal(keys.length, 4);
  assert.notEqual(keys[1], keys[0], 'refused in its envelope: nothing was paid, so the next press is a new attempt');
  assert.equal(keys[2], keys[1], 'no answer: the payment may have gone through, so the retry sends the same key');
  assert.equal(keys[3], keys[2], 'paid, and only the lookup was refused: the next press replays the payment, never a second one');
  assert.deepEqual({ status: state.load().invoice?.status, payout: state.load().payout }, { status: 'paid', payout: { id: 'p1', status: 'pending' } }, 'and reads both back');
});

test('a simulation is an event: a settled press spends its key, a lost answer keeps it, and what is stored is a fresh read', async () => {
  const sent: { outcome: string; key: string }[] = [];
  let payoutStatus = 'pending';
  const api = (async (method: string, path: string, body: unknown, opts?: { idempotencyKey?: string }) => {
    if (method === 'POST' && path === '/engagements/e1/payouts/p1/sandbox/simulate') {
      const { outcome } = body as { outcome: string };
      sent.push({ outcome, key: opts?.idempotencyKey ?? '' });
      payoutStatus = outcome === 'returned' ? 'pending' : outcome;
      // The first answer is lost on the way back, though the payout moved.
      if (sent.length === 1) throw new TypeError('fetch failed');
      // An answer can be a replay, older than the payout: it is never what gets stored.
      return { id: 'p1', status: 'processing' };
    }
    if (method === 'GET' && path === '/engagements/e1/payouts/p1') return { id: 'p1', status: payoutStatus };
    throw new Error(`unexpected ${method} ${path}`);
  }) as Api;
  const { app, state } = appWith(api, fileLikeState(issuedState('paid', { id: 'p1', status: 'pending' })));
  // paid (no answer), paid again (the retry), returned (the payout reopens), paid.
  for (const outcome of ['paid', 'paid', 'returned', 'paid']) await pressSimulate(app, outcome);
  assert.equal(sent.length, 4);
  assert.equal(sent[1].key, sent[0].key, 'no answer: the outcome is unknown, so the retry sends the same key');
  assert.notEqual(sent[3].key, sent[1].key, 'a settled simulation spends its key: paid after returned is played again, not replayed');
  assert.deepEqual(Object.keys(state.load().idempotency).filter(action => action.startsWith('simulate:')), [], 'no simulate key outlives its answer');
  assert.deepEqual(state.load().payout, { id: 'p1', status: 'paid' }, 'what is stored is the read-back, not the answer');
});

test('the pay and simulate answers are written only while the invoice and payout they acted on are still stored', async () => {
  const store = fileLikeState(issuedState());
  const api = (async (method: string, path: string) => {
    // While the call is out, another freelancer is found: /join/status starts steps 3 and 4 over.
    if (method === 'POST') store.update(s => { s.invoice = null; s.invoice_request = null; s.payout = null; });
    if (path === '/accounts/wallet/pay-invoice/') return { created: true, operation_id: 'op-1' };
    if (path === '/engagements/e1/payouts/?invoice_uuid=inv-1') return { items: [{ id: 'p1', status: 'pending', invoice_uuid: 'inv-1' }] };
    if (path === '/accounts/invoices/inv-1/') return { id: 'inv-1', status: 'paid' };
    if (path === '/engagements/e1/payouts/p1/sandbox/simulate') return { id: 'p1', status: 'paid' };
    if (path === '/engagements/e1/payouts/p1') return { id: 'p1', status: 'paid' };
    throw new Error(`unexpected ${method} ${path}`);
  }) as Api;
  const { app, state } = appWith(api, store);
  await app.request('/steps/pay/pay', { method: 'POST' });
  assert.equal(state.load().payout, null, "the previous invoice's payout is not stored for the next freelancer");
  store.update(s => { s.invoice = issuedState('paid').invoice; s.payout = { id: 'p1', status: 'pending' }; });
  await pressSimulate(app, 'paid');
  assert.equal(state.load().payout, null, "nor is the previous payout's read");
});

// --- Step 5 -------------------------------------------------------------------

test('the webhook receiver stores a correctly signed delivery once, refuses a bad one, and marks the page for refresh', async () => {
  const v = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')).webhook;
  // The vector is the paid event of invoice inv-1: this walk's invoice.
  const initial = issuedState();
  initial.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: v.secret, url: 'https://x/webhooks/abillio' };
  const stored: string[] = [];
  const { app, state } = appWith((async () => ({})) as Api, memoryState(initial), 'https://x', () => stored.push('refresh'), () => Number(v.timestamp) * 1000 + 1000);
  const deliver = (sig: string, timestamp: string = v.timestamp) => app.request('/webhooks/abillio', { method: 'POST', body: v.body, headers: { 'content-type': 'application/json', 'x-timestamp': timestamp, 'x-signature': sig } });
  assert.equal((await deliver(v.signature_header)).status, 200);
  assert.equal((await deliver(v.signature_header)).status, 200, 'a retry is answered 200');
  assert.equal(state.load().events.length, 1, 'but stored once');
  assert.equal(state.load().events[0].event_type, 'engagement.invoice.paid');
  assert.equal((await deliver('t=1,v1=00')).status, 401);
  assert.equal((await deliver(v.signature_header, String(Number(v.timestamp) - 400))).status, 400, 'a delivery older than 300 s is refused before its signature is checked');
  assert.equal(state.load().events.length, 1);
  assert.equal(stored.length, 1);
});

test('without a PUBLIC_URL there is no connect button, a connect press explains why and calls nothing, and the receiver answers 503', async () => {
  let calls = 0;
  const { app } = appWith((async () => { calls++; return {}; }) as Api, memoryState(sandboxState()));
  const html = await (await app.request('/')).text();
  assert.ok(html.includes('PUBLIC_URL') && !html.includes('Connect webhooks'));
  assert.ok((await (await app.request('/steps/events/connect', { method: 'POST' })).text()).includes('Set PUBLIC_URL (npm run tunnel prints how) and restart to receive webhooks.'));
  assert.equal(calls, 0);
  const refused = await app.request('/webhooks/abillio', { method: 'POST', body: '{}' });
  assert.equal(refused.status, 503);
  assert.equal(await refused.text(), 'webhooks not connected: set PUBLIC_URL and press Connect');
});

test('a form POST from another origin is refused; one from this origin is not, nor is a JSON delivery that carries a foreign Origin', async () => {
  const { app } = appWith((async () => ({})) as Api);
  const foreign = await app.request('http://localhost:4000/steps/key', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.equal(foreign.status, 403);
  const own = await app.request('http://localhost:4000/steps/key', { method: 'POST', headers: { origin: 'http://localhost:4000', 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.notEqual(own.status, 403);
  const delivery = await app.request('http://localhost:4000/webhooks/abillio', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(delivery.status, 503, 'a JSON body is not a form: the guard leaves it to the receiver, which judges it by its signature');
});

test("behind the TLS edge the request URL reads http, so a form POST whose Origin is PUBLIC_URL's passes without Sec-Fetch-Site; a foreign Origin still does not", async () => {
  const { app } = appWith((async () => ({})) as Api, memoryState(), 'https://demo.abillio.dev');
  // An older Safari (before 16.4) sends Origin but no Sec-Fetch-Site.
  const post = (origin: string) => app.request('http://demo.abillio.dev/steps/key', { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.notEqual((await post('https://demo.abillio.dev')).status, 403, 'the page the visitor opened, at PUBLIC_URL');
  assert.notEqual((await post('http://demo.abillio.dev')).status, 403, 'the request URL itself, as before');
  assert.equal((await post('https://evil.example')).status, 403);
  assert.equal((await post('https://demo.abillio.dev.evil.example')).status, 403, 'an origin is compared whole');
});

test('what a delivery says is escaped on the page: neither its event type nor its payload can add markup', async () => {
  const initial = defaultState();
  initial.events = [{ received_at: '2026-10-19T10:00:00.000Z', event_type: '<script>alert(1)</script>', data: { note: '<img src=x onerror=alert(2)>' }, via: 'webhook', dedupe_key: 'k' }];
  const html = await (await appWith((async () => ({})) as Api, memoryState(initial)).app.request('/')).text();
  assert.ok(!html.includes('<script>alert(1)') && !html.includes('<img src=x'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test("an event about another walk (a reset's demo freelancers) is stored but not announced; one about this walk, and a test delivery, refresh the page", async () => {
  const v = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')).webhook;
  const initial = joinedState();
  initial.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: v.secret, url: 'https://x/webhooks/abillio' };
  const told: string[] = [];
  const { app, state } = appWith((async () => ({})) as Api, fileLikeState(initial), 'https://x', () => told.push('refresh'), () => Number(v.timestamp) * 1000 + 1000);
  const deliver = (body: unknown) => {
    const raw = JSON.stringify(body);
    const v1 = createHmac('sha256', v.secret).update(`${v.timestamp}.`).update(raw).digest('hex');
    return app.request('/webhooks/abillio', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-timestamp': v.timestamp, 'x-signature': `t=${v.timestamp},v1=${v1}` } });
  };
  const envelope = (event: string, data: Record<string, unknown>) => ({ event, timestamp: '2026-10-20T10:00:00.000000Z', account_id: 'a1', account_name: 'Acme', data });
  assert.equal((await deliver(envelope('engagement.invoice.confirmed', { engagement_id: 'e-demo', invoice_uuid: 'inv-demo' }))).status, 200);
  assert.equal(state.load().events.length, 1, 'stored, like every verified delivery');
  assert.deepEqual(told, [], 'but no open page reloads for a walk nobody here started');
  await deliver(envelope('engagement.kyc.updated', { engagement_id: 'e1', kyc_status: 'approved' }));
  assert.deepEqual(told, ['refresh'], 'an event about this walk refreshes the page');
  await deliver({ event_type: 'channel.test', message: 'This is a test notification from Abillio.', channel_name: 'gateway-example' });
  assert.deepEqual(told, ['refresh', 'refresh'], 'so does a test delivery, which a button asked for');
  const html = await (await app.request('/')).text();
  assert.equal(html.match(/>not this walk</g)?.length, 2, 'the log tags the demo event and the test delivery: neither is about this walk');
});

test('a completion heard by webhook makes step 2 done without the join page open, and a status check whose reads were out meanwhile does not set it back', async () => {
  const v = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')).webhook;
  // They agreed (Abillio knows the engagement) and are still in the popup.
  const initial = joinedState();
  initial.freelancer = { ...initial.freelancer!, engagement_status: 'invited', can_be_paid: false };
  initial.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: v.secret, url: 'https://x/webhooks/abillio' };
  let completed = false;
  let meanwhile = async () => {};
  const api = (async (_m: string, path: string) => {
    if (path === '/onboarding/sessions/s1') {
      const answer = { state: completed ? 'complete' : 'in_progress', can_be_paid: completed, purpose: 'onboarding', requirements: [] };
      await meanwhile();
      return answer;
    }
    if (path === '/engagements/?search=anna%40example.com') return { count: 1, items: [{ id: 'e1', status: completed ? 'active' : 'invited', counterparty: { email: 'anna@example.com', servicing_company: { slug: 'abillio-ks' } }, compliance: { can_be_paid: completed } }] };
    throw new Error(path);
  }) as Api;
  // fileLikeState: the status check holds its own copy of what it started from, as with state.json.
  const { app } = appWith(api, fileLikeState(initial), 'https://x', () => {}, () => Number(v.timestamp) * 1000 + 1000);
  // What Abillio sends for a link that has done its job (onboarding_payload).
  const deliver = (session_id: string, engagement_id: string) => {
    const raw = JSON.stringify({ event: 'engagement.onboarding.completed', timestamp: '2026-10-20T10:00:00.000000Z', account_id: 'a1', account_name: 'Acme', data: { session_id, freelancer_account_id: 'f1', freelancer_name: 'Anna Ozola', engagement_id, purpose: 'onboarding', can_be_paid: true } });
    const v1 = createHmac('sha256', v.secret).update(`${v.timestamp}.`).update(raw).digest('hex');
    return app.request('/webhooks/abillio', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-timestamp': v.timestamp, 'x-signature': `t=${v.timestamp},v1=${v1}` } });
  };
  const step2 = async () => (await (await app.request('/')).text()).match(/id="step-2-title">[^<]*<\/h2><span class="step-status">(?:<span class="visually-hidden">)?([^<]*)</)?.[1];
  await deliver('s0', 'e0');
  assert.equal(await step2(), 'In progress', "another link's completion says nothing about this session");
  // This session completes while a status check is out: the session answer
  // it holds was read before the completion, the engagement row after it.
  meanwhile = async () => { meanwhile = async () => {}; completed = true; assert.equal((await deliver('s1', 'e1')).status, 200); };
  assert.equal((await app.request('/join/status')).status, 200);
  assert.equal(await step2(), 'Done', 'the completion is the answer, and the status check read before it does not set it back');
});

// A receiver for a walk holding inv-1, and deliveries signed with the vector's secret.
function signedReceiver(events: State['events'] = []) {
  const v = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')).webhook;
  const initial = issuedState();
  initial.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: v.secret, url: 'https://x/webhooks/abillio' };
  initial.events = events;
  const told: string[] = [];
  const { app, state, trace } = appWith((async () => ({})) as Api, fileLikeState(initial), 'https://x', () => told.push('refresh'), () => Number(v.timestamp) * 1000 + 1000);
  const deliver = (raw: string) => {
    const v1 = createHmac('sha256', v.secret).update(`${v.timestamp}.`).update(raw).digest('hex');
    return app.request('/webhooks/abillio', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-timestamp': v.timestamp, 'x-signature': `t=${v.timestamp},v1=${v1}` } });
  };
  return { deliver, state, trace, told };
}

test('a correctly signed body that is not a delivery is answered 200 and dropped, with a line in the trace: a 4xx would count as a failed delivery', async () => {
  const { deliver, state, trace, told } = signedReceiver();
  for (const raw of ['[]', '{"hello":"world"}', '"text"']) assert.equal((await deliver(raw)).status, 200, raw);
  assert.deepEqual(state.load().events, [], 'nothing is stored');
  assert.deepEqual(told, []);
  assert.deepEqual(trace.list().map(e => [e.method, e.path, e.status, e.error?.startsWith('dropped:')]), Array(3).fill(['WEBHOOK', '/webhooks/abillio', 200, true]));
});

test('the receiver keeps the newest 200 events: pressing Send a test delivery in a loop cannot grow the state without bound', async () => {
  const old = Array.from({ length: 200 }, (_, n) => ({ received_at: '2026-10-19T10:00:00.000Z', event_type: 'channel.test', data: { n }, via: 'webhook' as const, dedupe_key: `k${n}` }));
  const { deliver, state } = signedReceiver(old);
  assert.equal((await deliver('{"event_type":"channel.test","message":"This is a test notification from Abillio.","channel_name":"gateway-example"}')).status, 200);
  const events = state.load().events;
  assert.equal(events.length, 200);
  assert.deepEqual(events[0].data, { n: 1 }, 'the oldest one went');
  assert.equal(events.at(-1)?.data.channel_name, 'gateway-example', 'the newest one is the delivery');
});

test('two copies of a delivery that arrive together are stored once, and the page is told once', async () => {
  const v = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')).webhook;
  const initial = issuedState();
  initial.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: v.secret, url: 'https://x/webhooks/abillio' };
  const told: string[] = [];
  // fileLikeState: each request reads its own copy, as two requests read state.json.
  const { app, state } = appWith((async () => ({})) as Api, fileLikeState(initial), 'https://x', () => told.push('refresh'), () => Number(v.timestamp) * 1000 + 1000);
  const deliver = () => app.request('/webhooks/abillio', { method: 'POST', body: v.body, headers: { 'content-type': 'application/json', 'x-timestamp': v.timestamp, 'x-signature': v.signature_header } });
  const answers = await Promise.all([deliver(), deliver()]);
  assert.deepEqual(answers.map(r => r.status), [200, 200]);
  assert.equal(state.load().events.length, 1);
  assert.equal(told.length, 1);
});

type NotificationCall = { method: string; path: string; body: string; key: string };

// Abillio's notification endpoints as the connect press meets them, recording
// each call's exact body and key; `answer` may take over any call first
// (throw to fail it).
function fakeNotificationsApi(answer: (call: NotificationCall) => unknown = () => undefined) {
  const calls: NotificationCall[] = [];
  const api = (async (method: string, path: string, body: unknown, opts?: { idempotencyKey?: string }) => {
    const call = { method, path, body: JSON.stringify(body ?? null), key: opts?.idempotencyKey ?? '' };
    calls.push(call);
    const taken = await answer(call);
    if (taken !== undefined) return taken;
    if (method === 'POST' && path === '/accounts/notifications/channels/') return { id: 'ch1' };
    if (method === 'POST' && path === '/accounts/notifications/subscriptions/') return { id: 'sub1' };
    if (method === 'PATCH' && path === '/accounts/notifications/channels/ch1') return { id: 'ch1' };
    throw new Error(`unexpected ${method} ${path}`);
  }) as Api;
  return {
    api,
    calls: () => calls.map(c => `${c.method} ${c.path}`),
    channels: () => calls.filter(c => c.method === 'POST' && c.path === '/accounts/notifications/channels/'),
    subscriptions: () => calls.filter(c => c.method === 'POST' && c.path === '/accounts/notifications/subscriptions/'),
    moves: () => calls.filter(c => c.method === 'PATCH'),
  };
}

function pressConnect(app: App) {
  return app.request('/steps/events/connect', { method: 'POST' });
}

const A = 'https://a.trycloudflare.com';
const B = 'https://b.trycloudflare.com';

test('a refused subscription keeps the channel stored: the next press creates only the subscription, under a new key, and stores it', async () => {
  let refuse = true;
  const fake = fakeNotificationsApi(call => {
    if (call.path === '/accounts/notifications/subscriptions/' && refuse) { refuse = false; throw new AbillioError(403, { error: { code: 'forbidden', message: 'Not granted' } }, ''); }
  });
  const { app, state } = appWith(fake.api, fileLikeState(sandboxState()), A);
  await pressConnect(app);
  const channel = JSON.parse(fake.channels()[0].body);
  assert.deepEqual(state.load().webhook, { channel_id: 'ch1', subscription_id: null, secret: channel.secret, url: `${A}/webhooks/abillio` }, 'the channel is stored as soon as Abillio answers');
  await pressConnect(app);
  assert.equal(fake.channels().length, 1, 'the channel is not created again');
  const [refused, again] = fake.subscriptions();
  assert.notEqual(again.key, refused.key, 'refused in its envelope: the next press is a new attempt');
  assert.equal(state.load().webhook?.subscription_id, 'sub1');
  assert.equal(state.load().webhook_request, null, 'a complete webhook needs no pending request');
});

test('a lost channel answer: the next press re-sends the stored request byte for byte under the same key, then moves the channel to the new URL', async () => {
  let lose = true;
  const fake = fakeNotificationsApi(call => {
    if (call.path === '/accounts/notifications/channels/' && lose) { lose = false; throw new TypeError('fetch failed'); }
  });
  const store = fileLikeState(sandboxState());
  await pressConnect(appWith(fake.api, store, A).app);
  assert.equal(store.load().webhook, null);
  // The tunnel restarted meanwhile, on another URL.
  await pressConnect(appWith(fake.api, store, B).app);
  const [lost, retry] = fake.channels();
  assert.equal(retry.key, lost.key, 'the outcome is unknown, so the retry sends the same key');
  assert.equal(retry.body, lost.body, 'and the same bytes, secret and destination included: Abillio replays instead of refusing another request');
  assert.deepEqual(fake.moves().map(m => JSON.parse(m.body).destination), [`${B}/webhooks/abillio`], 'then the channel is moved to where this server now answers');
  assert.deepEqual(store.load().webhook, { channel_id: 'ch1', subscription_id: 'sub1', secret: JSON.parse(lost.body).secret, url: `${B}/webhooks/abillio` });
});

test('a channel refused in its envelope: the next press is a new attempt, with a new key and a new request', async () => {
  let refuse = true;
  const fake = fakeNotificationsApi(call => {
    if (call.path === '/accounts/notifications/channels/' && refuse) { refuse = false; throw new AbillioError(422, { error: { code: 'validation_error', message: 'Enter a valid URL.' } }, ''); }
  });
  const { app, state } = appWith(fake.api, fileLikeState(sandboxState()), A);
  await pressConnect(app);
  assert.equal(state.load().webhook_request, null, 'the refused request goes with its key');
  await pressConnect(app);
  const [refused, again] = fake.channels();
  assert.notEqual(again.key, refused.key);
  assert.notEqual(JSON.parse(again.body).secret, JSON.parse(refused.body).secret);
  assert.equal(state.load().webhook?.subscription_id, 'sub1');
});

test('every Reconnect of a stored channel is a PATCH under a fresh key that points it here and re-enables it, the same URL included', async () => {
  const fake = fakeNotificationsApi();
  const connected = sandboxState();
  connected.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: 'a'.repeat(64), url: `${A}/webhooks/abillio` };
  const store = fileLikeState(connected);
  // A first: the same URL, on a channel Abillio may have switched off after three days without a delivery.
  for (const url of [A, B, A, B]) await pressConnect(appWith(fake.api, store, url).app);
  assert.deepEqual(fake.moves().map(m => JSON.parse(m.body)), [A, B, A, B].map(u => ({ destination: `${u}/webhooks/abillio`, secret: 'a'.repeat(64), is_enabled: true })));
  assert.equal(new Set(fake.moves().map(m => m.key)).size, 4, 'back to B is a new move, not a replay of the first one');
  assert.equal(store.load().webhook?.url, `${B}/webhooks/abillio`);
  assert.deepEqual(Object.keys(store.load().idempotency).filter(action => action.startsWith('webhook:patch:')), []);
});

// What Abillio answers a channel POST whose name the account already holds:
// the channel outlived what this sample stored about it.
const nameTaken = () => new AbillioError(409, { error: { code: 'conflict', message: 'A webhook channel named "gateway-example" already exists for this account.' } }, '');
const CHANNEL_LIST = '/accounts/notifications/channels/?kind=webhook&limit=200';
const SUBSCRIPTION_LIST = '/accounts/notifications/subscriptions/?enabled=true&limit=200';

test('a channel name the account already holds (409): the press adopts that channel under a new secret, keeps the subscription that delivers to it or creates one, and step 5 reads connected instead of the error', async () => {
  const channels = { items: [{ id: 'ch-ops', name: 'ops-alerts', kind: 'webhook' }, { id: 'ch-old', name: 'gateway-example', kind: 'webhook' }], count: 2, count_is_estimate: false };
  const cases: [string, { id: string; channel_ids: string[] }[], string[], string][] = [
    ['its subscription still delivers to it', [{ id: 'sub-ops', channel_ids: ['ch-ops'] }, { id: 'sub-old', channel_ids: ['ch-old'] }], [], 'sub-old'],
    ['nothing delivers to it any more', [{ id: 'sub-ops', channel_ids: ['ch-ops'] }], ['POST /accounts/notifications/subscriptions/'], 'sub1'],
  ];
  for (const [label, subscriptions, then, subscriptionId] of cases) {
    const fake = fakeNotificationsApi(call => {
      if (call.method === 'POST' && call.path === '/accounts/notifications/channels/') throw nameTaken();
      if (call.method === 'GET' && call.path === CHANNEL_LIST) return channels;
      if (call.method === 'PATCH' && call.path === '/accounts/notifications/channels/ch-old') return { id: 'ch-old' };
      if (call.method === 'GET' && call.path === SUBSCRIPTION_LIST) return { items: subscriptions, count: subscriptions.length, count_is_estimate: false };
    });
    const { app, state } = appWith(fake.api, fileLikeState(sandboxState()), A);
    const html = await (await pressConnect(app)).text();
    assert.deepEqual(fake.calls(), ['POST /accounts/notifications/channels/', `GET ${CHANNEL_LIST}`, 'PATCH /accounts/notifications/channels/ch-old', `GET ${SUBSCRIPTION_LIST}`, ...then], label);
    const moved = JSON.parse(fake.moves()[0].body);
    assert.match(moved.secret, /^[0-9a-f]{64}$/, `${label}: Abillio never returns a secret, so the adopted channel gets a new one`);
    assert.deepEqual(state.load().webhook, { channel_id: 'ch-old', subscription_id: subscriptionId, secret: moved.secret, url: `${A}/webhooks/abillio` }, `${label}: stored with the secret the channel now signs with`);
    assert.deepEqual([moved.destination, moved.is_enabled], [`${A}/webhooks/abillio`, true], `${label}: pointed here and enabled, as Reconnect does`);
    if (then.length) assert.deepEqual(JSON.parse(fake.subscriptions()[0].body).channel_uuids, ['ch-old'], label);
    assert.equal(state.load().webhook_request, null, label);
    assert.ok(html.includes(`<b>Webhooks connected</b> to <code>${A}/webhooks/abillio</code>`), `${label}: step 5 says so`);
    assert.ok(!html.includes('role="alert"'), `${label}: instead of the error`);
  }
  // A 409 whose channel is not on the list is not one to adopt: Abillio's
  // answer is shown as it said it, and nothing is moved or stored.
  const unlisted = fakeNotificationsApi(call => {
    if (call.method === 'POST' && call.path === '/accounts/notifications/channels/') throw nameTaken();
    if (call.method === 'GET' && call.path === CHANNEL_LIST) return { items: [channels.items[0]], count: 1, count_is_estimate: false };
  });
  const { app, state } = appWith(unlisted.api, fileLikeState(sandboxState()), A);
  assert.match(await (await pressConnect(app)).text(), /role="alert"[^]*A webhook channel named &quot;gateway-example&quot; already exists for this account\./);
  assert.deepEqual(unlisted.moves(), []);
  assert.equal(state.load().webhook, null);
});

test('step 5 says whether webhooks are connected and what was received, and a step 2 the status check confirmed says so instead of waiting', async () => {
  const hooked = (subscription_id: string | null = 'sub1', url = 'https://x/webhooks/abillio') => ({ channel_id: 'ch1', subscription_id, secret: 'a'.repeat(64), url });
  const event = (event_type: string, via: 'webhook' | 'poll', data: Record<string, unknown>, received_at = '2026-10-21T10:00:00.000Z') => ({ received_at, event_type, data, via });
  const connected = '<b>Webhooks connected</b> to <code>https://x/webhooks/abillio</code> (channel <code>gateway-example</code>).';
  const cases: [string, State, string | null, string, string][] = [
    ['a public URL and no channel', sandboxState(), 'https://x', 'Webhooks not connected.', '<b>Not connected</b> — press Connect webhooks.'],
    ['a channel and its subscription', { ...sandboxState(), webhook: hooked() }, 'https://x', 'Webhooks connected.', `${connected} Waiting for the first webhook delivery about this walkthrough.`],
    ['a channel whose subscription was never created', { ...sandboxState(), webhook: hooked(null) }, 'https://x', 'Webhooks not connected.', '<b>Not connected yet</b>: the channel <code>gateway-example</code> exists, but nothing is subscribed to it — press Reconnect.'],
    // Deliveries go to the old URL, so none is awaited here.
    ['a channel still pointing at an earlier tunnel', { ...sandboxState(), webhook: hooked('sub1', 'https://old.trycloudflare.com/webhooks/abillio') }, 'https://x', 'Webhooks point at an earlier address.',
      '<b>Webhooks connected</b> to <code>https://old.trycloudflare.com/webhooks/abillio</code> (channel <code>gateway-example</code>), but this server now answers at <code>https://x/webhooks/abillio</code>: press Reconnect to move the channel.'],
    ['step 2 confirmed by the status check, no channel', joinedState(), 'https://x', 'Webhooks not connected.',
      '<b>Not connected</b> — press Connect webhooks. Step 2 was confirmed by reading the session status; webhook deliveries will appear here once connected.'],
    ['step 2 confirmed by the status check, connected since', { ...joinedState(), webhook: hooked() }, 'https://x', 'Webhooks connected.',
      `${connected} Step 2 was confirmed by reading the session status; webhook deliveries about this walkthrough will appear here as they arrive.`],
    // Two about this walk, one about a demo freelancer a reset re-created, and a test delivery.
    ['deliveries received', { ...joinedState(), webhook: hooked(), events: [event('engagement.onboarding.completed', 'webhook', { session_id: 's1' }), event('channel.test', 'webhook', {}, '2026-10-21T10:05:00.000Z'), event('engagement.invoice.paid', 'webhook', { engagement_id: 'e-demo' }), event('engagement.invoice.confirmed', 'webhook', { engagement_id: 'e1' })] }, 'https://x', '2 updates received for this walkthrough.',
      `${connected} 2 webhook deliveries received for this walkthrough. The last test delivery arrived at 2026-10-21T10:05:00.000Z.`],
    ['no public URL: the server polls', { ...joinedState(), events: [event('engagement.onboarding.completed', 'poll', { session_id: 's1' })] }, null, '1 update received for this walkthrough.', '1 update found by polling for this walkthrough.'],
  ];
  for (const [label, initial, publicUrl, hint, facts] of cases) {
    const html = await (await appWith((async () => { throw new Error('unread'); }) as Api, memoryState(initial), publicUrl).app.request('/')).text();
    assert.ok(html.includes(`<span class="step-hint">${hint}</span>`), `${label}: the folded step says it`);
    assert.ok(html.includes(`<p class="facts">${facts}</p>`), label);
    assert.ok(!html.includes('Waiting for the first update about this walkthrough.'), `${label}: never waiting for what already came, or for what cannot come`);
  }
});

test('a poll writes back only what it found: an event the store no longer has does not come back from its older copy, and what it found about the walk left behind is not announced', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const initial = issuedState('pending', { id: 'p1', status: 'pending' });
  initial.events = [{ received_at: '2026-10-19T10:00:00.000Z', event_type: 'channel.test', data: {}, via: 'webhook', dedupe_key: 'before-the-reset' }];
  const store = fileLikeState(initial);
  let lastRead!: () => void;
  const read = new Promise<void>(resolve => { lastRead = resolve; });
  const api = (async (_m: string, path: string) => {
    if (path === '/onboarding/sessions/s1') {
      // While the poll is out, the partner starts over: the events and steps 3–4 go.
      store.update(s => { s.events = []; s.invoice = null; s.invoice_request = null; s.payout = null; });
      return { state: 'in_progress', can_be_paid: false, purpose: 'onboarding', requirements: [] };
    }
    if (path === '/accounts/invoices/inv-1/') return { id: 'inv-1', status: 'paid' };
    if (path === '/engagements/e1/payouts/p1') { lastRead(); return { id: 'p1', status: 'paid' }; }
    throw new Error(path);
  }) as Api;
  let told = 0;
  appWith(api, store, null, () => { told++; }, Date.now, 5000);
  t.mock.timers.tick(5000);
  await read;
  // The rest of the tick (the write) runs on promises only.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(store.load().events.filter(e => e.dedupe_key === 'before-the-reset'), []);
  assert.deepEqual({ invoice: store.load().invoice, payout: store.load().payout }, { invoice: null, payout: null }, 'nor does a row it read');
  assert.deepEqual(store.load().events.map(e => e.event_type), ['engagement.invoice.paid', 'engagement.payout.completed'], 'what it found is stored');
  assert.equal(told, 0, 'but it names an invoice and a payout the walk no longer has, so no page is told');
});

// A poll tick that lands while the issue call is out, both ways round. The
// draft answers with no number, as staging does; the issue with the real one.
for (const order of ['the tick finishes first', 'the route finishes first'] as const) {
  test(`a poll tick during the issue call never loses the issued number (${order})`, async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const store = fileLikeState(joinedState());
    const settle = () => new Promise(resolve => setImmediate(resolve));
    let issued = false;
    let openGate!: () => void;
    const gate = new Promise<void>(resolve => { openGate = resolve; });
    const row = (number: string, status: string) => ({ id: 'inv-1', invoice_number: number, status, public_url: 'https://new.abillio.dev/invoice/inv-1', amounts: { total: { amount: '121.00', currency: 'EUR' } } });
    const api = (async (method: string, path: string) => {
      if (method === 'GET' && path === '/accounts/clients/?limit=100') return { count: 1, items: [{ id: 'c-self', name: 'Acme', company_account_id: 'a1' }] };
      if (method === 'POST' && path === '/engagements/e1/invoices/') return row('', 'draft');
      if (method === 'POST' && path === '/engagements/e1/invoices/inv-1/issue') {
        issued = true;
        t.mock.timers.tick(5000); // the tick lands while the issue answer travels back
        if (order === 'the tick finishes first') await settle();
        return row('DEMO-1', 'pending');
      }
      if (path === '/onboarding/sessions/s1') return { state: 'in_progress', can_be_paid: false, purpose: 'onboarding', requirements: [] };
      if (path === '/accounts/invoices/inv-1/') {
        if (order === 'the route finishes first') await gate;
        return { id: 'inv-1', status: issued ? 'pending' : 'draft' };
      }
      throw new Error(`${method} ${path}`);
    }) as Api;
    await pressIssue(appWith(api, store, null, () => {}, Date.now, 5000).app);
    openGate();
    await settle();
    assert.deepEqual({ number: store.load().invoice?.number, status: store.load().invoice?.status }, { number: 'DEMO-1', status: 'pending' });
  });
}

test('a poll never sets back what a route moved on meanwhile: it writes a status only over the one it compared', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const store = fileLikeState(issuedState('pending', { id: 'p1', status: 'pending' }));
  let told!: () => void;
  const stored = new Promise<void>(resolve => { told = resolve; });
  const api = (async (_m: string, path: string) => {
    if (path === '/onboarding/sessions/s1') return { state: 'in_progress', can_be_paid: false, purpose: 'onboarding', requirements: [] };
    if (path === '/accounts/invoices/inv-1/') return { id: 'inv-1', status: 'paid' };
    if (path === '/engagements/e1/payouts/p1') {
      // While the poll reads, the simulate route stores the payout it settled.
      store.update(s => { s.payout = { id: 'p1', status: 'paid' }; });
      return { id: 'p1', status: 'processing' };
    }
    throw new Error(path);
  }) as Api;
  appWith(api, store, null, () => told(), Date.now, 5000);
  t.mock.timers.tick(5000);
  await stored;
  assert.deepEqual(store.load().payout, { id: 'p1', status: 'paid' }, 'the payout the route settled is not set back to what the poll read');
  assert.equal(store.load().invoice?.status, 'paid', 'the invoice, still where the poll found it, takes the new status');
});

test('one poll tick at a time: a tick that finds the last one still waiting on Abillio skips', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let reads = 0;
  let answer!: () => void;
  const slow = new Promise<void>(resolve => { answer = resolve; });
  const api = (async (_m: string, path: string) => {
    if (path === '/onboarding/sessions/s1') { reads++; await slow; return { state: 'in_progress', can_be_paid: false, purpose: 'onboarding', requirements: [] }; }
    throw new Error(path);
  }) as Api;
  appWith(api, fileLikeState(joinedState()), null, () => {}, Date.now, 5000);
  t.mock.timers.tick(5000);
  t.mock.timers.tick(5000);
  assert.equal(reads, 1, 'the second tick found the first still out');
  answer();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5000);
  assert.equal(reads, 2, 'once it is back, the next tick polls again');
});

// --- Start over ---------------------------------------------------------------

test('POST /reset resets the sandbox and the state but keeps the account the key reaches and the webhook channel, with its pending request and keys', async () => {
  const initial = sandboxState();
  initial.invoice = { id: 'inv-1', number: 'A-1', status: 'paid', public_url: 'u' };
  // A connect that stopped mid-way: the channel exists on Abillio, the
  // subscription's outcome is unknown, so its request and key wait for a replay.
  initial.webhook = { channel_id: 'ch1', subscription_id: null, secret: 'a'.repeat(64), url: 'https://x/webhooks/abillio' };
  initial.webhook_request = { url: 'https://x/webhooks/abillio', secret: 'a'.repeat(64) };
  initial.idempotency = { 'pay:inv-1': 'k-pay', 'webhook:channel': 'k-channel', 'webhook:subscription': 'k-subscription' };
  let answer: () => Promise<unknown> = async () => { throw new AbillioError(403, { error: { code: 'forbidden', message: 'Not allowed.' } }, ''); };
  const keys: (string | undefined)[] = [];
  const api = (async (method: string, path: string, _body?: unknown, opts?: { idempotencyKey?: string }) => {
    if (method === 'POST' && path === '/accounts/sandbox/reset') { keys.push(opts?.idempotencyKey); return answer(); }
    throw new Error(path);
  }) as Api;
  const { app, state } = appWith(api, fileLikeState(initial));

  const refused = await app.request('/reset', { method: 'POST' });
  assert.equal(refused.status, 200);
  assert.ok((await refused.text()).includes('Not allowed.'), 'the refusal is shown');
  assert.deepEqual(state.load(), initial, 'and the walk is kept: the sandbox still holds it');

  answer = async () => ({ ok: true });
  const res = await app.request('/reset', { method: 'POST' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
  assert.equal(keys.length, 2);
  assert.ok(keys[0] && keys[1] && keys[0] !== keys[1], 'each press is a new reset, under a new key');
  const after = state.load();
  assert.equal(after.invoice, null);
  assert.deepEqual(after.account, initial.account, "the account is the key's, not the walk's: the next walk needs no new key check");
  assert.deepEqual(after.webhook, initial.webhook, 'the channel still exists on Abillio');
  assert.deepEqual(after.webhook_request, initial.webhook_request);
  assert.deepEqual(after.idempotency, { 'webhook:channel': 'k-channel', 'webhook:subscription': 'k-subscription' }, "the webhook's keys stay with its request, so the next Connect replays instead of subscribing twice");
});

// --- Sandbox only ---------------------------------------------------------------

// Every route that writes to Abillio, with a form that gets it past its own checks.
const WRITE_ROUTES: [string, Record<string, string>][] = [
  ['/join', { first_name: 'Anna', last_name: 'Ozola', email: 'anna@example.com', tax_country: 'LV', locale: 'lv' }],
  ['/steps/onboard/simulate', { outcome: 'expired' }],
  ['/steps/onboard/update-link', {}],
  ['/steps/issue', { description: 'Tutoring, October', unit_price: '100.00', currency_code: 'EUR' }],
  ['/steps/pay/fund', { amount: '250.00' }],
  ['/steps/pay/pay', {}],
  ['/steps/pay/simulate', { outcome: 'paid' }],
  ['/steps/events/connect', {}],
  ['/steps/events/test', {}],
  ['/reset', {}],
];

test('every route that writes to Abillio runs only on a sandbox account, unless ALLOW_PRODUCTION is set', async () => {
  // A walk far enough along that every route has something to send: a joined
  // freelancer, an issued invoice, its payout, a webhook that points elsewhere.
  const walk = (account: State['account']) => {
    const s = issuedState('pending', { id: 'p1', status: 'pending' });
    s.account = account;
    s.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: 'a'.repeat(64), url: 'https://old.example/webhooks/abillio' };
    return s;
  };
  const checked = sandboxState().account!;
  const production = { ...checked, is_sandbox: false };
  const PRODUCTION = 'This back office runs against sandbox accounts only (the key belongs to a production account).';
  const CHECK_FIRST = 'Check the key first (step 1): this back office runs against sandbox accounts only.';
  const cases: { label: string; account: State['account']; allowProduction: boolean; refusal: string | null }[] = [
    { label: 'a production account', account: production, allowProduction: false, refusal: PRODUCTION },
    { label: 'no key check yet', account: null, allowProduction: false, refusal: CHECK_FIRST },
    // A check is about the key and ABILLIO_ACCOUNT it was made with: swap either
    // in .env and the stored answer says nothing about the account now reached.
    { label: 'checked under another key id', account: { ...checked, key_id: 'key_0' }, allowProduction: false, refusal: CHECK_FIRST },
    { label: 'checked under another ABILLIO_ACCOUNT', account: { ...checked, env_account: 'other-company' }, allowProduction: false, refusal: CHECK_FIRST },
    // A state file written before the flag existed.
    { label: 'stored without a flag', account: { id: 'a1', name: 'Acme', slug: 'acme', key_id: TEST_ENV.keyId, env_account: '' } as unknown as State['account'], allowProduction: false, refusal: CHECK_FIRST },
    { label: 'ALLOW_PRODUCTION', account: production, allowProduction: true, refusal: null },
  ];
  for (const { label, account, allowProduction, refusal } of cases) {
    for (const [path, form] of WRITE_ROUTES) {
      const calls: string[] = [];
      const api = (async (method: string, p: string) => { calls.push(`${method} ${p}`); throw new Error('stop at the first call'); }) as Api;
      const { app } = appWith(api, fileLikeState(walk(account)), 'https://x', () => {}, Date.now, null, allowProduction);
      const text = await (await app.request(path, { method: 'POST', body: new URLSearchParams(form), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).text();
      if (refusal) {
        assert.ok(text.includes(refusal), `${label}: ${path} refuses`);
        assert.deepEqual(calls, [], `${label}: ${path} sends nothing to Abillio`);
      } else {
        assert.ok(calls.length > 0, `${label}: ${path} goes on to Abillio`);
      }
    }
  }
});

test('the latest key check decides: one that finds a production account, or one that fails, stops the write routes', async () => {
  let session: () => unknown = () => ({ account: { id: 'a1', name: 'Acme', slug: 'acme', is_sandbox: false, kind: 'company' }, user_email: '' });
  const writes: string[] = [];
  const api = (async (method: string, path: string) => {
    if (path === '/me/session/') return session();
    if (path === '/me/authorization/') return { actions: {} };
    writes.push(`${method} ${path}`);
    return { ok: true };
  }) as Api;
  const { app, state } = appWith(api, fileLikeState(sandboxState()));
  const press = async (path: string) => (await app.request(path, { method: 'POST' })).text();
  await press('/steps/key');
  assert.equal(state.load().account?.is_sandbox, false, 'the same key now reaches a production account');
  assert.ok((await press('/reset')).includes('the key belongs to a production account'), 'refused from then on');
  session = () => { throw new AbillioError(401, { error: { code: 'unauthorized', message: 'Unauthorized' } }, ''); };
  await press('/steps/key');
  assert.equal(state.load().account, null, 'a failed check forgets the account');
  assert.ok((await press('/reset')).includes('Check the key first (step 1)'));
  assert.deepEqual(writes, [], 'nothing was written to Abillio');
});

test('a check stored under another key or ABILLIO_ACCOUNT reads as none: step 1 is up next, nobody is acting, and no button that writes to Abillio is enabled', async () => {
  // A whole walk, so every write button has what it needs: only the key
  // check is in question. With something reopened (step 2b), step 2 offers
  // Send a new link where What happens later was.
  const walk = (account: State['account'], reopened: boolean) => {
    const s = issuedState('pending', { id: 'p1', status: 'pending' });
    s.account = account;
    s.webhook = { channel_id: 'ch1', subscription_id: 'sub1', secret: 'a'.repeat(64), url: 'https://x/webhooks/abillio' };
    if (reopened) s.freelancer = { ...s.freelancer!, requirements: reopenedList('mandate'), reopened_after_session: 's1' };
    return s;
  };
  // Each button of a form that posts to a write route, and whether it is disabled.
  const writeButtons = (html: string) => [...html.matchAll(/<form method="post" action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/g)]
    .filter(([, action]) => WRITE_ROUTES.some(([path]) => path === action))
    .flatMap(([, action, inner]) => [...inner.matchAll(/<button\b([^>]*)>/g)].map(b => ({ action, disabled: /\bdisabled\b/.test(b[1]) })));
  // A reopened walk is not done, so a load with the key checked reads
  // Abillio: here the read fails, and the page renders what is stored.
  const render = async (account: State['account'], reopened = false) => {
    const { app } = appWith((async () => { throw new Error('unread'); }) as Api, memoryState(walk(account, reopened)), 'https://x');
    return { html: await (await app.request('/')).text(), join: await (await app.request('/join')).text(), state: (await (await app.request('/api/state')).json()) as State };
  };
  const checked = sandboxState().account!;
  const later = ['/steps/issue', '/steps/pay/fund', '/steps/pay/pay', '/steps/pay/simulate', '/steps/events/connect', '/steps/events/test', '/reset'];
  for (const [label, swapped] of [['another key id', { ...checked, key_id: 'key_0' }], ['another ABILLIO_ACCOUNT', { ...checked, env_account: 'other-company' }]] as const) {
    const { html, join, state } = await render(swapped);
    assert.ok(!html.includes('Acting as'), `${label}: nobody is acting`);
    assert.equal(html.match(/<li class="step is-current">[\s\S]*?id="step-(\d)"/)?.[1], '1', `${label}: step 1 is up next`);
    assert.match(join, /<span class="progress-track" aria-hidden="true"><span class="is-current">/, `${label}: on the join page's progress line too`);
    assert.equal(state.account, null, `${label}: nor does /api/state show the account`);
    for (const [step2, reopened] of [['/steps/onboard/simulate', false], ['/steps/onboard/update-link', true]] as const) {
      const buttons = writeButtons(reopened ? (await render(swapped, true)).html : html);
      assert.deepEqual(new Set(buttons.map(b => b.action)), new Set([step2, ...later]), `${label}: every write button is on the page (${step2})`);
      assert.deepEqual(buttons.filter(b => !b.disabled), [], `${label}: and none is enabled (${step2})`);
    }
  }
  // The same walks, checked with the key this process runs with: all live.
  for (const reopened of [false, true]) {
    const { html } = await render(checked, reopened);
    assert.ok(html.includes('Acting as'));
    assert.deepEqual(writeButtons(html).filter(b => b.disabled), []);
  }
});
