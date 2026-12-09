/**
 * Mattering for Zapier: start agent-to-agent negotiations from your
 * products, and start Zaps when a deal is reached, there is no deal, or an
 * approval is requested or decided. Calls the Mattering API with a company
 * API key made in the console.
 */
const { version } = require('./package.json');
const { addKey, refusals, call } = require('./lib/api');
const { TRIGGERS, hookTrigger, products, sessions, approvals } = require('./lib/triggers');
const { startNegotiation, findResult, findAgreement, findApproval } = require('./lib/actions');

const triggers = Object.keys(TRIGGERS).map(hookTrigger).concat(products, sessions, approvals);

module.exports = {
  version,
  platformVersion: require('zapier-platform-core').version,
  authentication: {
    type: 'custom',
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', required: true, helpText: 'A company API key, made in the Mattering console under API keys. It acts for the company. [How API keys work](https://github.com/Layer-Loop/mattering/blob/main/docs/api.md#who-is-calling)' },
    ],
    // The key works if it can read the company's products.
    test: async (z, bundle) => call(z, bundle, 'GET', '/products'),
    // Only the key's last four characters, to tell connections apart.
    connectionLabel: (z, bundle) => `API key …${String(bundle.authData.apiKey || '').slice(-4)}`,
  },
  // Inputs reach the app as the Zap gives them; the app converts what it needs.
  flags: { cleanInputData: false },
  beforeRequest: [addKey],
  afterResponse: [refusals],
  triggers: Object.fromEntries(triggers.map((t) => [t.key, t])),
  creates: { [startNegotiation.key]: startNegotiation },
  searches: { [findResult.key]: findResult, [findAgreement.key]: findAgreement, [findApproval.key]: findApproval },
};
