// Step 5 — hearing from Abillio. With a public URL the sample registers a
// webhook channel (secret generated here, never returned by Abillio) and a
// subscription naming every engagement event; without one it polls the
// same reads the earlier steps make and reports what changed.
import { randomBytes, randomUUID } from 'node:crypto';
import { AbillioError, type Api } from '../lib/abillio.ts';
import { appendEvent, idempotencyKeyFor, type Keyed, type State, type Store, type StoredEvent } from '../lib/store.ts';
import { readSession } from './02-onboard.ts';
import { readInvoice, readPayout } from './04-pay.ts';

export const SUBSCRIBED_EVENTS = [
  'engagement.onboarding.started',
  'engagement.onboarding.completed',
  'engagement.kyc.updated',
  'engagement.requirements_updated',
  'engagement.commission.accepted',
  'engagement.commission.credited',
  'engagement.commission.reversed',
  'engagement.invoice.confirmed',
  'engagement.invoice.status_changed',
  'engagement.invoice.paid',
  'engagement.payout.processing',
  'engagement.payout.completed',
  'engagement.payout.failed',
  'bulk_invoice.completed',
];

// The stored actions the two keyed POSTs of a connect live under. Start over
// (server.ts) keeps their keys with the webhook, so a request still pending
// replays under its own key.
export const WEBHOOK_ACTIONS = { channel: 'webhook:channel', subscription: 'webhook:subscription' } as const;

// The name of the channel and of its subscription. Abillio allows one channel
// of a kind by a name on an account, which is how a connect finds the channel
// an earlier one made (adoptChannel).
export const CHANNEL_NAME = 'gateway-example';

// Connecting is up to three calls (five when it adopts a channel), and each
// answer is stored as it comes, so a press after a partial failure carries on
// where the last one stopped:
// - the channel. What its POST sends (the destination and a secret generated
//   here) is stored before the first call and re-sent as it is: under a kept
//   key another secret or destination would be another request, which
//   Abillio refuses for good (409). A refusal Abillio composed itself (an
//   enveloped 4xx whose code is not `idempotency_*`) clears it with the key,
//   so the next press is a new attempt;
// - for a channel stored before this press, a PATCH that points it here and
//   enables it: the tunnel may have restarted on a new URL, and Abillio
//   switches a channel off after three days in which nothing got through
//   (guide, webhooks), which only `is_enabled` undoes. It sets the destination, the stored secret and
//   `is_enabled`, so it comes out the same however often it is sent; each
//   press sends it under a fresh key, like the test delivery: there is nothing
//   to replay, and going back to an earlier URL always moves the channel. A
//   channel this press created already points here, enabled, unless a
//   replayed create brought back an older URL. A name the account already
//   holds is a channel an earlier connect made, which this press adopts
//   (adoptChannel) instead of failing;
// - the subscription naming every event, for the stored channel.
export async function connectWebhooks(api: Api, keyed: Keyed, store: Store, publicUrl: string, secret: string = randomBytes(32).toString('hex')): Promise<void> {
  const state = store.load();
  const url = `${publicUrl}/webhooks/abillio`;
  let webhook = state.webhook;
  const stored = webhook !== null;
  if (!webhook) {
    const fresh = { url, secret };
    const request = store.update(s => { s.webhook_request ??= fresh; }).webhook_request ?? fresh;
    let created: NonNullable<State['webhook']>;
    try {
      const channel = await keyed(
        state,
        WEBHOOK_ACTIONS.channel,
        () => api<{ id: string }>('POST', '/accounts/notifications/channels/', { name: CHANNEL_NAME, kind: 'webhook', destination: request.url, secret: request.secret, is_enabled: true }, { idempotencyKey: idempotencyKeyFor(state, WEBHOOK_ACTIONS.channel) }),
        { onRefused: s => { s.webhook_request = null; } },
      );
      created = { channel_id: channel.id, subscription_id: null, secret: request.secret, url: request.url };
    } catch (err) {
      // Abillio's own 409 (not its idempotency layer's): the name is taken.
      if (!(err instanceof AbillioError && err.status === 409 && err.verified)) throw err;
      created = await adoptChannel(api, url, secret, err);
    }
    webhook = store.update(s => { s.webhook ??= created; }).webhook ?? created;
  }
  if (stored || webhook.url !== url) {
    const { channel_id, secret: current } = webhook;
    await api('PATCH', `/accounts/notifications/channels/${encodeURIComponent(channel_id)}`, { destination: url, secret: current, is_enabled: true }, { idempotencyKey: randomUUID() });
    webhook = store.update(s => { if (s.webhook?.channel_id === channel_id) s.webhook.url = url; }).webhook ?? { ...webhook, url };
  }
  if (!webhook.subscription_id) {
    const { channel_id } = webhook;
    const subscription = await keyed(state, WEBHOOK_ACTIONS.subscription, () => api<{ id: string }>('POST', '/accounts/notifications/subscriptions/', { name: CHANNEL_NAME, channel_uuids: [channel_id], event_types: SUBSCRIBED_EVENTS }, { idempotencyKey: idempotencyKeyFor(state, WEBHOOK_ACTIONS.subscription) }));
    store.update(s => {
      if (s.webhook?.channel_id !== channel_id) return;
      s.webhook.subscription_id = subscription.id;
      // Complete: the stored request has done its job.
      s.webhook_request = null;
    });
  }
}

// The account already holds a webhook channel by this name: one an earlier
// connect of this sample made, whose state is gone (a fresh data/state.json,
// a redeploy without its volume, another copy of the sample on the same
// account), while the channel, like its subscription, outlives a sandbox reset.
// The listed channel by that name is adopted, without a request of its own to
// store: Abillio never returns a secret, so it is pointed here with a new one
// and enabled, the PATCH Reconnect sends, under a fresh key. Every
// subscription delivers its own copy of an event, so the enabled one that
// already delivers to it is kept, and connectWebhooks creates one only when
// none does. What is returned is stored only after both reads: a press that
// stops in between leaves nothing behind, and the next one adopts again. A 409
// whose channel is not on the list is not this case, and is thrown as it came.
// Names are unique per account and kind, so one page of each list will do.
async function adoptChannel(api: Api, url: string, secret: string, conflict: AbillioError): Promise<NonNullable<State['webhook']>> {
  const channels = await api<{ items: { id: string; name: string; kind: string }[] }>('GET', '/accounts/notifications/channels/?kind=webhook&limit=200');
  const channel = channels.items.find(c => c.name === CHANNEL_NAME && c.kind === 'webhook');
  if (!channel) throw conflict;
  await api('PATCH', `/accounts/notifications/channels/${encodeURIComponent(channel.id)}`, { destination: url, secret, is_enabled: true }, { idempotencyKey: randomUUID() });
  const subscriptions = await api<{ items: { id: string; channel_ids: string[] }[] }>('GET', '/accounts/notifications/subscriptions/?enabled=true&limit=200');
  const subscription = subscriptions.items.find(sub => sub.channel_ids.includes(channel.id));
  return { channel_id: channel.id, subscription_id: subscription?.id ?? null, secret, url };
}

export async function sendTestDelivery(api: Api, channelId: string): Promise<void> {
  // A new key each time: every press is a new test delivery on purpose.
  await api('POST', `/accounts/notifications/channels/${encodeURIComponent(channelId)}/test`, undefined, { idempotencyKey: randomUUID() });
}

export type RowChange = { kind: 'invoice' | 'payout'; id: string; from: string; to: string };
export type PollResult = { events: StoredEvent[]; changes: RowChange[] };

// Whether an event is about the walk the state holds: it names the stored
// session, engagement, invoice or payout. Not every verified delivery is: a
// reset re-creates Abillio's demo freelancers through the real flows, so the
// subscription also hears their invoice events (guide #faq), and a walk left
// behind (another freelancer joined, a Start over) still has events on the
// way. Those are stored like any other, but they are not this walk's.
export function aboutThisWalk(state: State, event: StoredEvent): boolean {
  const ours: [string, string | null | undefined][] = [
    ['session_id', state.freelancer?.session_id],
    ['engagement_id', state.freelancer?.engagement_id],
    ['invoice_uuid', state.invoice?.id],
    ['payout_uuid', state.payout?.id],
  ];
  return ours.some(([key, id]) => Boolean(id) && event.data[key] === id);
}

// An `engagement.onboarding.completed` for the stored session that says the
// freelancer can be paid is step 2's answer, as the join page's status check
// is. Both writers, the receiver and the poll, record it as they store the
// event, so the back office learns it without the join page open. The
// engagement's status read before it describes the engagement before the
// completion (`invited`, not `active`), so it is dropped until a check reads
// it again. While something a simulation reopened is open (step 2b), only
// the completion of an update link minted after the reopen counts, and it
// closes the list. The session stored when the list reopened
// (`reopened_after_session`: the first link, or an earlier round's update
// link) predates it, so that link's completion, however late it arrives (a
// slow delivery, the poll of a session still stored), says nothing about it.
export function recordCompletion(state: State, event: StoredEvent): void {
  const f = state.freelancer;
  if (!f || event.event_type !== 'engagement.onboarding.completed') return;
  if (event.data.session_id !== f.session_id || event.data.can_be_paid !== true) return;
  if (f.requirements ? event.data.purpose !== 'update' || event.data.session_id === f.reopened_after_session : f.can_be_paid) return;
  f.can_be_paid = true;
  f.engagement_status = null;
  f.requirements = null;
  f.reopened_after_session = null;
}

// The webhook's name for a payout's move, as the backend announces it: a
// return (a paid or processing payout back at pending) is
// `engagement.payout.failed` with status pending. A move no webhook announces
// (to approved, say) gets the sample's own name, so it never passes for an
// event Abillio sends.
function payoutEventName(from: string, to: string): string {
  if (to === 'paid') return 'engagement.payout.completed';
  if (to === 'processing') return 'engagement.payout.processing';
  if (to === 'rejected') return 'engagement.payout.failed';
  if (to === 'pending' && (from === 'paid' || from === 'processing')) return 'engagement.payout.failed';
  return 'poll.payout.status_changed';
}

// The same reads the steps make, compared with what the state remembers. The
// poll writes nothing: it returns the events, named as the webhook names them
// so the page reads the same with or without a public URL, and each row's
// status change, for the caller to record (`recordPoll`). A draft invoice is
// the issue route's, which alone turns it into an issued one and stores its
// number, so the poll leaves it alone. Each read stands alone: one that
// fails is logged once, and the others still report what they found.
export async function pollForEvents(api: Api, state: State, now: () => number = Date.now): Promise<PollResult> {
  const found: PollResult = { events: [], changes: [] };
  const f = state.freelancer;
  if (!f) return found;
  const event = (event_type: string, data: Record<string, unknown>, dedupe_key: string): StoredEvent => ({ received_at: new Date(now()).toISOString(), event_type, data, via: 'poll', dedupe_key });
  const tryRead = async <T>(what: string, read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch (err) {
      console.warn(`poll: ${what} failed:`, (err as Error).message);
      return null;
    }
  };
  // The session is read until its completion is recorded, by a poll or by a
  // webhook (both carry the session id), and not at all for a freelancer
  // stored without one. Its `state` says when the link has done its job, as
  // Abillio's own event does: for a first link that is the moment
  // `can_be_paid` turns true, while an update link can be payable long before
  // it is done (a mandate to grant again, say). The event carries what the
  // session says, its `purpose` included.
  const completed = state.events.some(e => e.event_type === 'engagement.onboarding.completed' && e.data.session_id === f.session_id);
  if (f.session_id && !completed) {
    const session = await tryRead('the session read', () => readSession(api, f.session_id));
    if (session?.state === 'complete') found.events.push(event('engagement.onboarding.completed', { session_id: f.session_id, can_be_paid: session.can_be_paid, purpose: session.purpose }, f.session_id));
  }
  const engagementId = f.engagement_id;
  const invoice = state.invoice;
  if (engagementId && invoice && invoice.status !== 'draft') {
    const read = await tryRead('the invoice read', () => readInvoice(api, invoice.id));
    if (read && read.status !== invoice.status) {
      found.events.push(event(read.status === 'paid' ? 'engagement.invoice.paid' : 'engagement.invoice.status_changed', { invoice_uuid: invoice.id, old_status: invoice.status, new_status: read.status }, `${invoice.id}:${read.status}`));
      found.changes.push({ kind: 'invoice', id: invoice.id, from: invoice.status, to: read.status });
    }
  }
  const payout = state.payout;
  if (engagementId && payout) {
    const read = await tryRead('the payout read', () => readPayout(api, engagementId, payout.id));
    if (read && read.status !== payout.status) {
      found.events.push(event(payoutEventName(payout.status, read.status), { payout_uuid: payout.id, status: read.status }, `${payout.id}:${read.status}`));
      found.changes.push({ kind: 'payout', id: payout.id, from: payout.status, to: read.status });
    }
  }
  return found;
}

// What a poll found, written onto the state as it is now, which may have
// moved on while the reads were out (an issue, a payment, a simulation, a
// start over). A row takes only its new status, and only while it is still
// the row the poll compared, at the status it compared from: the issue
// route's guard on its draft, the same pattern. The rest of a row (the number
// an issue stored) is the routes' to write. Events are appended once each by
// their dedupe key (an event without one is never a copy, so it is always
// appended), and the log keeps the newest EVENT_LIMIT; a completion is
// recorded as it is appended. Answers what was written, for the caller to say
// so (or not).
export function recordPoll(s: State, found: PollResult): PollResult {
  const written: PollResult = { events: [], changes: [] };
  for (const change of found.changes) {
    const row = change.kind === 'invoice' ? s.invoice : s.payout;
    if (row?.id !== change.id || row.status !== change.from) continue;
    row.status = change.to;
    written.changes.push(change);
  }
  for (const e of found.events) {
    if (!e.dedupe_key || !s.events.some(x => x.dedupe_key === e.dedupe_key)) {
      appendEvent(s, e);
      recordCompletion(s, e);
      written.events.push(e);
    }
  }
  return written;
}
