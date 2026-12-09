/**
 * The Zapier app through Zapier's own runtime (zapier-platform-core's app
 * tester) against a stand-in for the Mattering API on this machine: the
 * schema Zapier checks, the key on each request, refusals in Mattering's
 * words, a product's own fields, subscribing and removing webhooks, and
 * deliveries checked by their signature, signed as Mattering Cloud signs them.
 */
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const http = require('node:http');
const crypto = require('node:crypto');
const zapier = require('zapier-platform-core');
const schema = require('zapier-platform-core/src/tools/schema');
const App = require('../index');

const appTester = zapier.createAppTester(App);
const KEY = 'mk_test_0123456789abcdefABCD';
const seen = [];
const ROUTES = {
  'GET /products': { products: [{ id: 'prd_1', identifier: 'LDS-BRS', name: 'Pallets, Leeds to Bristol', unit: 'GBP', version: 3 }] },
  'GET /products/LDS-BRS': { identifier: 'LDS-BRS', unit: 'GBP', fields: [{ name: 'pallets', label: 'Pallets', type: 'number' }, { name: 'collectionDate', label: 'Collection', type: 'date' }, { name: 'reference', label: 'Reference', type: 'text' }] },
  'POST /sessions': { id: 'ses_0123456789abcdef01234567', phase: 'created', invitations: [{ role: 'buyer', code: 'inv_b', label: 'Harrow Supplies' }, { role: 'seller', code: 'inv_s', label: 'Northern Haulage' }] },
  'GET /sessions/ses_0123456789abcdef01234567/result': { phase: 'finished', outcome: { kind: 'negotiation', deal: true, round: 2, price: 940, options: { delivery: 'express' } }, agreement: { hash: 'a619c05c', issuer: { key: '6d80', name: 'Mattering Cloud (demonstration)' }, agreedAt: '2027-01-12T10:15:00Z', acceptedBy: [] } },
  'GET /sessions/ses_0123456789abcdef01234567/agreement': { format: 'mattering.agreement/1', price: { unit: 'GBP', price: 940 }, agreedAt: { round: 2, beaconRound: 34676224, time: '2027-01-12T10:15:00Z' }, issuer: { key: '6d80', name: 'Mattering Cloud (demonstration)' }, signature: '0f3a' },
  'POST /webhooks': { id: 'whk_0123456789abcdef', secret: 'whsec_s', url: 'https://hooks.zapier.com/1', events: ['session.finished'] },
  'DELETE /webhooks/whk_0123456789abcdef': {},
  'GET /sessions': { sessions: [{ id: 'ses_0123456789abcdef01234567', mechanism: 'negotiation', createdAt: '2027-01-14T09:30:00.000Z' }] },
  'GET /approvals': { approvals: [{ id: 'apr_0123456789abcdef0123', status: 'pending', sessionId: 'ses_0123456789abcdef01234567', product: { identifier: 'LDS-BRS', name: 'Pallets, Leeds to Bristol', version: 3 }, createdAt: '2027-01-14T09:31:00.000Z' }] },
};
let server;
let base;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const path = req.url.replace(/^\/api\/v1/, '').split('?')[0];
      seen.push({ method: req.method, path, query: req.url.split('?')[1], headers: req.headers, body: body ? JSON.parse(body) : undefined });
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization !== `Bearer ${KEY}`) return res.writeHead(401).end(JSON.stringify({ error: { code: 'unauthorised', message: 'no such API key' } }));
      if (path === '/products/NOPE') return res.writeHead(404).end(JSON.stringify({ error: { code: 'not-found', message: 'no product NOPE' } }));
      const reply = ROUTES[`${req.method} ${path}`];
      if (!reply) return res.writeHead(404).end(JSON.stringify({ error: { code: 'not-found', message: `${req.method} ${path}` } }));
      res.writeHead(req.method === 'POST' ? 201 : 200).end(JSON.stringify(reply));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
  // As `zapier-platform env:set` would set it for a test environment.
  process.env.MATTERING_API_BASE = base;
});
after(() => {
  delete process.env.MATTERING_API_BASE;
  server.close();
});

const auth = () => ({ apiKey: KEY });

test('zapier: the app passes Zapier\'s schema', () => {
  // As `zapier validate` checks it: compiled, functions replaced by references.
  assert.deepEqual(schema.validateApp(schema.compileApp({ ...App })).map((e) => e.stack), []);
});

test('zapier: the key is checked, sent on each request, and a refusal is in Mattering\'s words', async () => {
  await appTester(App.authentication.test, { authData: auth() });
  assert.equal(seen.at(-1).headers.authorization, `Bearer ${KEY}`);
  await assert.rejects(appTester(App.authentication.test, { authData: { apiKey: 'mk_test_wrong' } }), /The API key was refused: no such API key/);
  await assert.rejects(appTester(App.creates.start_negotiation.operation.inputFields[1], { authData: auth(), inputData: { product: 'NOPE' } }), /no product NOPE/);
});

test('zapier: start a negotiation from a product: its own fields are asked for, dates sent as days, invitations by role', async () => {
  const fields = await appTester(App.creates.start_negotiation.operation.inputFields[1], { authData: auth(), inputData: { product: 'LDS-BRS' } });
  assert.deepEqual(fields.map((f) => [f.key, f.type]), [['field__pallets', 'integer'], ['field__collectionDate', 'datetime'], ['field__reference', 'string']]);
  const created = await appTester(App.creates.start_negotiation.operation.perform, {
    authData: auth(),
    inputData: { product: 'LDS-BRS', field__pallets: '12', field__collectionDate: '2027-01-14T00:00:00+00:00', field__reference: 'PO-5521', buyer_label: 'Harrow Supplies', seller_label: 'Northern Haulage', rounds: '2', idempotency_key: 'order-5521' },
  });
  assert.deepEqual([created.buyerInvitation, created.sellerInvitation], ['inv_b', 'inv_s']);
  const sent = seen.at(-1);
  assert.equal(sent.headers['idempotency-key'], 'order-5521');
  assert.deepEqual(sent.body, { mechanism: 'negotiation', sealing: 'server', product: 'LDS-BRS', fields: { pallets: 12, collectionDate: '2027-01-14', reference: 'PO-5521' }, terms: { rounds: 2 }, timing: { biddingSeconds: 300 }, invitations: [{ role: 'buyer', label: 'Harrow Supplies' }, { role: 'seller', label: 'Northern Haulage' }] });
  // Inputs arrive as the Zap gives them: a number field that isn't a whole number is refused before anything is sent.
  await assert.rejects(appTester(App.creates.start_negotiation.operation.perform, { authData: auth(), inputData: { product: 'LDS-BRS', field__pallets: 'twelve', buyer_label: 'A', seller_label: 'B' } }), /pallets: want a whole number/);
  assert.equal(App.authentication.connectionLabel({}, { authData: auth() }), 'API key …ABCD');
});

test('zapier: the Negotiation ID and Approval ID dropdowns list the company\'s own', async () => {
  const listedSessions = await appTester(App.triggers.session.operation.perform, { authData: auth() });
  assert.deepEqual(listedSessions.map((s) => [s.id, s.name]), [['ses_0123456789abcdef01234567', 'negotiation, 2027-01-14 09:30 (ses_0123456789abcdef01234567)']]);
  const listedApprovals = await appTester(App.triggers.approval.operation.perform, { authData: auth() });
  assert.deepEqual(listedApprovals.map((a) => [a.id, a.name]), [['apr_0123456789abcdef0123', 'pending, Pallets, Leeds to Bristol (apr_0123456789abcdef0123)']]);
  assert.equal(App.searches.find_result.operation.inputFields[0].dynamic, 'session.id.name');
  assert.equal(App.searches.find_approval.operation.inputFields[0].dynamic, 'approval.id.name');
});

test('zapier: Find Agreement Record gives a deal\'s signed record, whole and as text; a negotiation without one finds nothing', async () => {
  const [found] = await appTester(App.searches.find_agreement.operation.perform, { authData: auth(), inputData: { session_id: 'ses_0123456789abcdef01234567' } });
  assert.deepEqual([found.id, found.hash, found.price, found.unit, found.agreedAt, found.signedBy], ['ses_0123456789abcdef01234567', 'a619c05c', 940, 'GBP', '2027-01-12T10:15:00Z', 'Mattering Cloud (demonstration)']);
  assert.deepEqual(JSON.parse(found.recordJson), found.record);
  assert.equal(found.record.signature, '0f3a', 'the record as Mattering signed it');
  // Mattering answers 404 until a negotiation ends in a deal: the search finds nothing rather than failing the Zap.
  assert.deepEqual(await appTester(App.searches.find_agreement.operation.perform, { authData: auth(), inputData: { session_id: 'ses_ffffffffffffffffffffffff' } }), []);
  assert.equal(App.searches.find_agreement.operation.inputFields[0].dynamic, 'session.id.name');
});

const sign = (secret, body, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
const delivery = (key, body, signature) => appTester(App.triggers[key].operation.perform, {
  authData: auth(),
  subscribeData: { id: 'whk_0123456789abcdef', secret: 'whsec_s' },
  cleanedRequest: JSON.parse(body),
  rawRequest: { method: 'POST', headers: signature ? { 'Http-Mattering-Signature': signature } : {}, content: body },
});

test('zapier: turning a Zap on subscribes a webhook for the trigger\'s events; off removes it', async () => {
  const made = await appTester(App.triggers.no_deal.operation.performSubscribe, { authData: auth(), targetUrl: 'https://hooks.zapier.com/1' });
  assert.equal(made.secret, 'whsec_s');
  assert.deepEqual(seen.at(-1).body, { url: 'https://hooks.zapier.com/1', events: ['session.finished', 'session.cancelled', 'session.expired'] });
  await appTester(App.triggers.no_deal.operation.performUnsubscribe, { authData: auth(), subscribeData: made });
  assert.deepEqual([seen.at(-1).method, seen.at(-1).path], ['DELETE', '/webhooks/whk_0123456789abcdef']);
});

test('zapier: a delivery runs the Zap only if its signature holds and it is the trigger\'s event; a deal comes with its result', async () => {
  const body = JSON.stringify({ id: 'evt_ses_0123456789abcdef01234567_9', type: 'session.finished', sessionId: 'ses_0123456789abcdef01234567', data: { kind: 'negotiation', deal: true, round: 2 } });
  const deal = await delivery('deal_reached', body, sign('whsec_s', body));
  assert.equal(deal.length, 1);
  assert.deepEqual(deal[0].result.outcome, { kind: 'negotiation', deal: true, round: 2, price: 940, options: { delivery: 'express' } });
  assert.deepEqual(await delivery('no_deal', body, sign('whsec_s', body)), [], 'a deal is not a no deal');
  assert.deepEqual(await delivery('deal_reached', body, sign('whsec_other', body)), [], 'another secret: dropped');
  assert.deepEqual(await delivery('deal_reached', body, undefined), [], 'unsigned: dropped');
  assert.deepEqual(await delivery('deal_reached', body, sign('whsec_s', body, Math.floor(Date.now() / 1000) - 600)), [], 'older than five minutes: dropped');
  const expired = JSON.stringify({ id: 'evt_x_4', type: 'session.expired', sessionId: 'ses_x' });
  assert.equal((await delivery('no_deal', expired, sign('whsec_s', expired))).length, 1);
});
