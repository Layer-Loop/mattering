/**
 * Calls to the Mattering API with the company's key, its errors in its own
 * words, and the check of a webhook delivery's signature (the scheme of
 * Mattering Cloud's verifyDelivery).
 */
const crypto = require('crypto');

const DEFAULT_BASE = 'https://mattering.ai/api/v1';
/** Mattering's API; a test environment is set for the app version with `zapier-platform env:set <version> MATTERING_API_BASE=…`, never by the people connecting. */
const base = () => String(process.env.MATTERING_API_BASE || DEFAULT_BASE).replace(/\/+$/, '');
const url = (bundle, path) => `${base()}${path}`;

/** Every request carries the key. */
const addKey = (request, z, bundle) => {
  request.headers = request.headers || {};
  if (bundle.authData && bundle.authData.apiKey) request.headers.Authorization = `Bearer ${bundle.authData.apiKey}`;
  return request;
};

/** A refusal, in Mattering's words: "products: …", "missing-fields: …". */
const refusals = (response, z) => {
  if (response.status < 400) return response;
  let error = {};
  try {
    error = (JSON.parse(response.content || '{}').error) || {};
  } catch (e) {
    // Not JSON: the status says it.
  }
  const message = typeof error === 'string' ? error : error.message || `Mattering answered ${response.status}`;
  if (response.status === 401) throw new z.errors.Error(`The API key was refused: ${message}`, 'AuthenticationError', 401);
  const refused = new z.errors.Error(message, (error && error.code) || 'MatteringError', response.status);
  // Zapier keeps the status only inside the message; a step that expects a 404 reads it here.
  refused.status = response.status;
  throw refused;
};

async function call(z, bundle, method, path, options = {}) {
  const response = await z.request({ method, url: url(bundle, path), ...options });
  return response.data !== undefined ? response.data : response.json;
}

/** `t=<unix seconds>,v1=<hex>`: the HMAC-SHA256 of `<t>.<body>` under the webhook's secret, no older than five minutes. */
function signatureHolds(secret, header, body, now = Date.now(), toleranceSeconds = 300) {
  if (!secret || !header || typeof body !== 'string') return false;
  const t = Number((/(?:^|,)t=(\d+)/.exec(header) || [])[1]);
  const v1 = (/(?:^|,)v1=([0-9a-f]+)/.exec(header) || [])[1];
  if (!Number.isFinite(t) || !v1 || Math.abs(now / 1000 - t) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return expected.length === v1.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
}

/** A header from Zapier's raw request: Zapier prefixes them with "Http-", and capitalises them. */
function header(rawRequest, name) {
  const headers = (rawRequest && rawRequest.headers) || {};
  const wanted = [name, `http-${name}`];
  const key = Object.keys(headers).find((k) => wanted.includes(k.toLowerCase()));
  return key ? headers[key] : undefined;
}

module.exports = { DEFAULT_BASE, url, addKey, refusals, call, signatureHolds, header };
