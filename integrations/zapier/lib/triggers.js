/**
 * Instant triggers on Mattering's webhooks. Turning a Zap on subscribes a
 * webhook for the trigger's events (its secret kept with the subscription),
 * and turning it off removes it. A delivery runs the Zap only if its
 * signature holds and it is the trigger's event. Deliveries carry no
 * amounts, so a deal's price and options are read from the result.
 */
const { call, signatureHolds, header } = require('./api');

const SAMPLE_DEAL = {
  id: 'evt_ses_0123456789abcdef01234567_9',
  type: 'session.finished',
  sessionId: 'ses_0123456789abcdef01234567',
  at: '2027-01-12T10:15:00.000Z',
  data: { kind: 'negotiation', deal: true, round: 2, agreement: 'a619c05c0f3793d6bd31bc58f578663dabd8afd75716814396cf1df9e74f4c97' },
  result: {
    phase: 'finished',
    outcome: { kind: 'negotiation', deal: true, round: 2, price: 940, options: { delivery: 'express' } },
    // The deal's agreement record, in brief: Find Agreement Record gets the whole of it.
    agreement: { hash: 'a619c05c0f3793d6bd31bc58f578663dabd8afd75716814396cf1df9e74f4c97', issuer: { key: '6d801dbb526614096505e1b5e7fef920909d3a5d1f7f35df564ece122137e402', name: 'Mattering Cloud (demonstration)' }, agreedAt: '2027-01-12T10:15:00Z', acceptedBy: [] },
  },
};
const SAMPLE_APPROVAL = {
  id: 'evt_apr_0123456789abcdef0123_1',
  type: 'approval.requested',
  sessionId: 'ses_0123456789abcdef01234567',
  at: '2027-01-12T10:00:00.000Z',
  data: { sessionId: 'ses_0123456789abcdef01234567', approval: { id: 'apr_0123456789abcdef0123', status: 'pending', needed: 1, side: 'seller', unit: 'GBP', product: { identifier: 'LDS-BRS', name: 'Pallets, Leeds to Bristol', version: 3 }, requestedBy: 'Sales agent', decisions: [], createdAt: '2027-01-12T10:00:00.000Z', expiresAt: '2027-01-13T10:00:00.000Z' } },
};

const TRIGGERS = {
  deal_reached: { noun: 'Deal', label: 'Deal Reached', description: 'Triggers when a negotiation ends in a deal, with its price and the options chosen.', events: ['session.finished'], fires: (e) => e.type === 'session.finished' && e.data && e.data.deal === true, sample: SAMPLE_DEAL },
  no_deal: { noun: 'Negotiation', label: 'No Deal', description: 'Triggers when a negotiation ends without a deal, is cancelled or expires.', events: ['session.finished', 'session.cancelled', 'session.expired'], fires: (e) => (e.type === 'session.finished' ? Boolean(e.data) && e.data.deal === false : ['session.cancelled', 'session.expired'].includes(e.type)), sample: { ...SAMPLE_DEAL, data: { kind: 'negotiation', deal: false, round: 3 }, result: { phase: 'finished', outcome: { kind: 'negotiation', deal: false, round: 3, reason: 'the offers did not meet' } } } },
  approval_requested: { noun: 'Approval', label: 'Approval Requested', description: "Triggers when an agent asks the company's people to approve its limits. People approve in the Mattering console.", events: ['approval.requested'], fires: (e) => e.type === 'approval.requested', sample: SAMPLE_APPROVAL },
  approval_decided: { noun: 'Approval', label: 'Approval Decided', description: 'Triggers when an approval is approved or refused.', events: ['approval.decided'], fires: (e) => e.type === 'approval.decided', sample: { ...SAMPLE_APPROVAL, id: 'evt_apr_0123456789abcdef0123_2', type: 'approval.decided', data: { ...SAMPLE_APPROVAL.data, approval: { ...SAMPLE_APPROVAL.data.approval, status: 'approved', decisions: [{ by: 'finance@example.com', decision: 'approve', at: '2027-01-12T10:20:00.000Z' }] } } } },
};

/** A deal comes with its result: the price and options are never in a delivery. */
async function withResult(z, bundle, key, event) {
  if (key !== 'deal_reached' || !event.sessionId) return event;
  return { ...event, result: await call(z, bundle, 'GET', `/sessions/${encodeURIComponent(event.sessionId)}/result`) };
}

function hookTrigger(key) {
  const t = TRIGGERS[key];
  return {
    key,
    noun: t.noun,
    display: { label: t.label, description: t.description },
    operation: {
      type: 'hook',
      performSubscribe: (z, bundle) => call(z, bundle, 'POST', '/webhooks', { body: { url: bundle.targetUrl, events: t.events } }),
      performUnsubscribe: (z, bundle) => call(z, bundle, 'DELETE', `/webhooks/${encodeURIComponent(bundle.subscribeData.id)}`),
      perform: async (z, bundle) => {
        const raw = bundle.rawRequest || {};
        if (!signatureHolds(bundle.subscribeData && bundle.subscribeData.secret, header(raw, 'mattering-signature'), raw.content)) return [];
        const event = bundle.cleanedRequest || JSON.parse(raw.content);
        if (!t.fires(event)) return [];
        return [await withResult(z, bundle, key, event)];
      },
      // Recent examples, when a Zap is set up: the company's latest negotiations or approvals, shaped as deliveries are.
      performList: async (z, bundle) => {
        if (key.startsWith('approval')) {
          const listed = await call(z, bundle, 'GET', '/approvals', { params: { status: key === 'approval_requested' ? 'pending' : 'approved' } });
          return (listed.approvals || []).slice(0, 3).map((a) => ({ id: `evt_${a.id}`, type: t.events[0], sessionId: a.sessionId, at: a.createdAt, data: { sessionId: a.sessionId, approval: a } }));
        }
        const listed = await call(z, bundle, 'GET', '/sessions', { params: { limit: 10 } });
        const found = [];
        for (const s of listed.sessions || []) {
          if (found.length >= 3) break;
          const result = await call(z, bundle, 'GET', `/sessions/${encodeURIComponent(s.id)}/result`);
          const outcome = result && result.outcome;
          const event = { id: `evt_${s.id}`, type: 'session.finished', sessionId: s.id, at: s.createdAt, data: outcome ? { kind: outcome.kind, deal: outcome.kind === 'auction' ? outcome.winner !== null : outcome.deal, ...(outcome.round ? { round: outcome.round } : {}) } : undefined };
          if (outcome && t.fires(event)) found.push(key === 'deal_reached' ? { ...event, result } : event);
        }
        return found;
      },
      sample: t.sample,
    },
  };
}

/** The company's products, for the product dropdown. Hidden: not a trigger anyone starts a Zap from. */
const products = {
  key: 'product',
  noun: 'Product',
  display: { label: 'New Product', description: 'Lists products, for choosing one.', hidden: true },
  operation: {
    perform: async (z, bundle) => ((await call(z, bundle, 'GET', '/products')).products || []).map((p) => ({ id: p.identifier, name: `${p.name} (${p.identifier})`, identifier: p.identifier, version: p.version, unit: p.unit })),
    sample: { id: 'LDS-BRS', name: 'Pallets, Leeds to Bristol (LDS-BRS)', identifier: 'LDS-BRS', version: 3, unit: 'GBP' },
  },
};

/** The company's recent negotiations, for the Negotiation ID dropdown. Hidden. */
const sessions = {
  key: 'session',
  noun: 'Negotiation',
  display: { label: 'New Negotiation', description: 'Lists recent negotiations, for choosing one.', hidden: true },
  operation: {
    perform: async (z, bundle) => ((await call(z, bundle, 'GET', '/sessions', { params: { limit: 50 } })).sessions || []).map((s) => ({ id: s.id, name: `${s.mechanism || 'session'}, ${String(s.createdAt || '').slice(0, 16).replace('T', ' ')} (${s.id})`, mechanism: s.mechanism, createdAt: s.createdAt })),
    sample: { id: 'ses_0123456789abcdef01234567', name: 'negotiation, 2027-01-14 09:30 (ses_0123456789abcdef01234567)', mechanism: 'negotiation', createdAt: '2027-01-14T09:30:00Z' },
  },
};

/** The company's approvals, for the Approval ID dropdown. Hidden. */
const approvals = {
  key: 'approval',
  noun: 'Approval',
  display: { label: 'New Approval', description: 'Lists approvals, for choosing one.', hidden: true },
  operation: {
    perform: async (z, bundle) => ((await call(z, bundle, 'GET', '/approvals')).approvals || []).map((a) => ({ id: a.id, name: `${a.status}${a.product && a.product.name ? `, ${a.product.name}` : ''} (${a.id})`, status: a.status, sessionId: a.sessionId, createdAt: a.createdAt })),
    sample: { id: 'apr_0123456789abcdef0123', name: 'pending, Pallets, Leeds to Bristol (apr_0123456789abcdef0123)', status: 'pending', sessionId: 'ses_0123456789abcdef01234567', createdAt: '2027-01-14T09:30:00Z' },
  },
};

module.exports = { TRIGGERS, hookTrigger, products, sessions, approvals };
