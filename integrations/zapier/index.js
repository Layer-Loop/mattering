/**
 * Mattering for Zapier: start agent-to-agent negotiations from your
 * products, and start Zaps when a deal is reached, there is no deal, or an
 * approval is requested or decided. Calls the Mattering API with a company
 * API key made in the console.
 */
const { version } = require('./package.json');
const { DEFAULT_BASE, addKey, refusals } = require('./lib/api');
const { TRIGGERS, hookTrigger, products } = require('./lib/triggers');
const { startNegotiation, findResult, findApproval } = require('./lib/actions');

const triggers = Object.keys(TRIGGERS).map(hookTrigger).concat(products);

module.exports = {
  version,
  platformVersion: require('zapier-platform-core').version,
  authentication: {
    type: 'custom',
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'password', required: true, helpText: 'A company API key from the Mattering console (API keys). It acts for the company.' },
      { key: 'baseUrl', label: 'Base URL', required: false, default: DEFAULT_BASE, helpText: 'Change it only for a test environment.' },
    ],
    test: { url: '{{bundle.authData.baseUrl}}/products', method: 'GET' },
    connectionLabel: (z, bundle) => `Mattering (${String(bundle.authData.apiKey || '').slice(0, 8)}…)`,
  },
  beforeRequest: [addKey],
  afterResponse: [refusals],
  triggers: Object.fromEntries(triggers.map((t) => [t.key, t])),
  creates: { [startNegotiation.key]: startNegotiation },
  searches: { [findResult.key]: findResult, [findApproval.key]: findApproval },
};
