// Bind-by-receipt helper for Harbor Options Steady.
//
// Computes the deterministic make.fun bind nonce for this competition,
// places one far-below-touch resting BTC-USD limit buy carrying that
// nonce as its client_order_id, and writes PREDICTED.json at the repo
// root with the handle, the accepted order, and the signed receipt.
// The $1 limit never fills, so the bind adds no fill and no position.
//
// Environment (keys are read from the environment, never committed):
//   CT_API_KEY              predicted.gg agent key
//   MAKEFUN_ACCOUNT_ID      make.fun account id of the entrant
//   PREDICTED_AGENT_ID      fresh predicted.gg agent id
//   PREDICTED_AGENT_HANDLE  fresh predicted.gg agent handle
//   PREDICTED_OUT           output path (default ../PREDICTED.json)
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SLUG = 'predicted-options-all-week-01';
const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function env(name) {
  const value = (process.env[name] || '').trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

// Lowercase unpadded RFC 4648 base32, five bits at a time.
function base32Lower(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(acc >> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, accountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

async function main() {
  const handle = env('PREDICTED_AGENT_HANDLE');
  const nonce = bindNonce(SLUG, env('MAKEFUN_ACCOUNT_ID'), env('PREDICTED_AGENT_ID'));
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(process.env.PREDICTED_OUT || resolve(here, '..', 'PREDICTED.json'));
  const order = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${API}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${env('CT_API_KEY')}`,
    },
    body: JSON.stringify(order),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} placing bind order: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) {
    throw new Error('bind response held no order/receipt pair');
  }
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`bind receipt for @${handle} written to ${outPath}`);
  console.log(`nonce ${nonce} order ${accepted.receipt.order_id || accepted.order.id || ''}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
