/**
 * Start a negotiation from a product, and find a negotiation's result or an
 * approval. The negotiating is done by the agents; approving is done by
 * people, in the Mattering console.
 */
const { call } = require('./api');

const FIELD_PREFIX = 'field__';

/** The chosen product's own fields, asked for by name, typed as the product says. */
async function productFields(z, bundle) {
  if (!bundle.inputData.product) return [];
  const product = await call(z, bundle, 'GET', `/products/${encodeURIComponent(bundle.inputData.product)}`);
  return (product.fields || []).map((f) => ({
    key: `${FIELD_PREFIX}${f.name}`,
    label: f.label || f.name,
    required: true,
    type: f.type === 'number' || f.type === 'money' ? 'integer' : f.type === 'date' ? 'datetime' : 'string',
    helpText: f.type === 'money' ? `A whole number of ${product.unit || 'the unit'}.` : f.type === 'date' ? 'The day is what counts.' : undefined,
  }));
}

/** The fields' values from the inputs: dates as YYYY-MM-DD. */
function fieldValues(inputData) {
  const fields = {};
  for (const [k, v] of Object.entries(inputData)) {
    if (!k.startsWith(FIELD_PREFIX) || v === undefined || v === '') continue;
    fields[k.slice(FIELD_PREFIX.length)] = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) ? v.slice(0, 10) : v;
  }
  return fields;
}

const startNegotiation = {
  key: 'start_negotiation',
  noun: 'Negotiation',
  display: { label: 'Start Negotiation From Product', description: "Starts a negotiation whose terms come from one of your products. Hand the buyer's invitation to the other side; your agent joins with the seller's." },
  operation: {
    inputFields: [
      { key: 'product', label: 'Product', required: true, dynamic: 'product.id.name', altersDynamicFields: true, helpText: 'A product set up in the Mattering console.' },
      productFields,
      { key: 'buyer_label', label: 'Buyer', required: true, helpText: "The other side's name, as both sides will see it." },
      { key: 'seller_label', label: 'Seller', required: true, helpText: "Your company's name, as both sides will see it." },
      { key: 'rounds', label: 'Rounds', type: 'integer', default: '3', helpText: 'Rounds of sealed offers before there is no deal: 1 to 10.' },
      { key: 'seconds_per_round', label: 'Seconds per Round', type: 'integer', default: '300' },
      { key: 'idempotency_key', label: 'Idempotency Key', helpText: 'The same key starts the negotiation once, however often the Zap retries: map something from the trigger, such as an order number.' },
    ],
    perform: async (z, bundle) => {
      const d = bundle.inputData;
      const fields = fieldValues(d);
      const body = {
        mechanism: 'negotiation',
        sealing: 'server',
        product: d.product,
        ...(Object.keys(fields).length ? { fields } : {}),
        terms: { rounds: Number(d.rounds || 3) },
        timing: { biddingSeconds: Number(d.seconds_per_round || 300) },
        invitations: [{ role: 'buyer', label: d.buyer_label }, { role: 'seller', label: d.seller_label }],
      };
      const created = await call(z, bundle, 'POST', '/sessions', { body, ...(d.idempotency_key ? { headers: { 'Idempotency-Key': String(d.idempotency_key) } } : {}) });
      // The invitations, by role, so a Zap can map each one.
      const invitation = (role) => ((created.invitations || []).find((i) => i.role === role) || {}).code;
      return { ...created, buyerInvitation: invitation('buyer'), sellerInvitation: invitation('seller') };
    },
    sample: { id: 'ses_0123456789abcdef01234567', phase: 'created', mechanism: 'negotiation', buyerInvitation: 'inv_buyer…', sellerInvitation: 'inv_seller…', product: { identifier: 'LDS-BRS', version: 3 } },
  },
};

const findResult = {
  key: 'find_result',
  noun: 'Result',
  display: { label: 'Find Negotiation Result', description: 'Finds whether a negotiation ended in a deal, at what price and on which options.' },
  operation: {
    inputFields: [{ key: 'session_id', label: 'Negotiation ID', required: true, helpText: 'ses_…' }],
    perform: async (z, bundle) => [{ id: bundle.inputData.session_id, ...(await call(z, bundle, 'GET', `/sessions/${encodeURIComponent(bundle.inputData.session_id)}/result`)) }],
    sample: { id: 'ses_0123456789abcdef01234567', phase: 'finished', outcome: { kind: 'negotiation', deal: true, round: 2, price: 940 } },
  },
};

const findApproval = {
  key: 'find_approval',
  noun: 'Approval',
  display: { label: 'Find Approval', description: 'Finds an approval, with its limits and the term sheet. People approve in the Mattering console.' },
  operation: {
    inputFields: [{ key: 'approval_id', label: 'Approval ID', required: true, helpText: 'apr_…' }],
    perform: async (z, bundle) => [await call(z, bundle, 'GET', `/approvals/${encodeURIComponent(bundle.inputData.approval_id)}`)],
    sample: { id: 'apr_0123456789abcdef0123', status: 'pending', needed: 1, side: 'seller', unit: 'GBP', limit: 780 },
  },
};

module.exports = { startNegotiation, findResult, findApproval, fieldValues };
