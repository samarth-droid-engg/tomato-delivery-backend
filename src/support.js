/**
 * Grounded support: facts come only from tools that read the database.
 * The LLM (if configured) only words the answer, and its wording is checked.
 */
import { query, one } from './db.js';
import { config } from './config.js';
import { etaSeconds } from './eta.js';
import { getOrder } from './orders.js';

const mins = (from, to = new Date()) => (from ? Math.round((to - from) / 60000) : 0);

export function classifyDelay(o, offers = 0) {
  if (o.status === 'CANCELLED') return 'CANCELLED';
  if (o.status === 'DELIVERED') return mins(o.created_at, o.delivered_at) > 45 ? 'DELIVERED_LATE' : 'NONE';
  if (o.status === 'PLACED') {
    if (mins(o.created_at) < 5) return 'NONE';
    return o.paid ? 'RESTAURANT_SLOW_TO_ACCEPT' : 'AWAITING_PAYMENT';
  }
  if (o.status === 'ACCEPTED') return mins(o.accepted_at) > 20 ? 'KITCHEN_DELAY' : 'NONE';
  if (o.status === 'READY' && !o.rider_id) return mins(o.ready_at) >= 2 || offers > 1 ? 'NO_RIDER_AVAILABLE' : 'NONE';
  if (o.status === 'READY') return mins(o.ready_at) > 10 ? 'RIDER_SLOW_PICKUP' : 'NONE';
  return mins(o.picked_up_at) > 30 ? 'TRANSIT_DELAY' : 'NONE';
}

async function orderFacts(user, orderId) {
  const o = await getOrder(orderId, user); // enforces ownership
  const { n } = await one('SELECT count(*)::int AS n FROM offers WHERE order_id = $1', [o.id]);
  return {
    order_id: o.id, status: o.status, paid: o.paid, rider_assigned: Boolean(o.rider_id),
    minutes_since_placed: mins(o.created_at, o.delivered_at ?? new Date()),
    eta_minutes: await etaSeconds(o).then((s) => (s === null ? null : Math.ceil(s / 60))),
    delay_reason: classifyDelay(o, n),
  };
}

const REASONS = {
  NONE: 'it is on schedule', CANCELLED: 'the order was cancelled', DELIVERED_LATE: 'it arrived later than usual',
  AWAITING_PAYMENT: 'payment has not been confirmed', RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant has not responded yet',
  KITCHEN_DELAY: 'the kitchen is taking longer than usual', NO_RIDER_AVAILABLE: 'no rider has accepted it yet',
  RIDER_SLOW_PICKUP: 'the rider has not picked it up yet', TRANSIT_DELAY: 'the trip is taking longer than usual',
};

export const template = (f) =>
  `Your order status is ${f.status}; ${REASONS[f.delay_reason]}.` +
  (f.eta_minutes ? ` Estimated arrival in about ${f.eta_minutes} minutes.` : '');

const CLAIMS = {
  PLACED: /\bplaced\b/i, ACCEPTED: /\baccepted\b/i, READY: /\bready\b/i,
  PICKED_UP: /\b(picked[ _]up|on (its|the) way|out for delivery)\b/i,
  DELIVERED: /\bdelivered\b/i, CANCELLED: /\bcancell?ed\b/i,
};
/** Strict on purpose: any doubt falls back to the template. */
export const isGrounded = (text, f) =>
  Object.entries(CLAIMS).every(([s, re]) => s === f.status || !re.test(text)) &&
  (text.match(/\d+/g) ?? []).every((n) => Number(n) === f.eta_minutes || Number(n) === f.minutes_since_placed);

const TOOL = {
  type: 'function',
  function: {
    name: 'get_order',
    description: 'Real status, ETA and delay reason of the customer\'s order',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
};

async function llm(messages, toolChoice) {
  const res = await fetch(`${config.llm.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.llm.apiKey}` },
    body: JSON.stringify({ model: config.llm.model, messages, tools: [TOOL], tool_choice: toolChoice, temperature: 0 }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}`);
  return (await res.json()).choices[0].message;
}

export async function ask(user, question, orderId, log) {
  const id = orderId ?? (await one(
    'SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [user.id],
  ))?.id;
  if (!id) return { answer: 'You have no orders yet.', status: null, source: 'template', tool_calls: [] };

  const facts = await orderFacts(user, id);
  const base = { order_id: id, status: facts.status, delay_reason: facts.delay_reason, eta_minutes: facts.eta_minutes,
    tool_calls: [{ name: 'get_order', arguments: { order_id: id }, result: facts }] };

  if (config.llm.apiKey && config.llm.baseUrl && config.llm.model) {
    try {
      const messages = [
        { role: 'system', content: 'You are food delivery support. Call get_order first. Answer in two sentences using only the tool result. Never state a status the tool did not return. Write the status exactly as given, and do not mention the order id.' },
        { role: 'user', content: `Order ${id}. ${question}` },
      ];
      const first = await llm(messages, { type: 'function', function: { name: 'get_order' } });
      const call = first.tool_calls?.[0];
      if (call) {
        // The model's arguments are ignored: we only ever return the authorised order.
        // Echo back only standard fields: reasoning models add extras a provider may reject on input.
        messages.push({ role: 'assistant', content: first.content ?? '', tool_calls: first.tool_calls }, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(facts) });
        const answer = (await llm(messages, 'none')).content;
        if (answer && isGrounded(answer, facts)) return { ...base, answer, source: 'llm' };
        log.warn({ answer }, 'LLM answer failed the grounding check, using template');
      }
    } catch (err) {
      log.warn({ err }, 'LLM failed, using template');
    }
  }
  return { ...base, answer: template(facts), source: 'template' };
}

export async function delayReport() {
  const { rows } = await query(
    `SELECT o.*, (SELECT count(*)::int FROM offers f WHERE f.order_id = o.id) AS offer_count
       FROM orders o WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 1000`,
  );
  const orders = rows.map((o) => ({ order_id: o.id, status: o.status, reason: classifyDelay(o, o.offer_count) }))
    .filter((o) => o.reason !== 'NONE');
  const summary = {};
  for (const o of orders) summary[o.reason] = (summary[o.reason] ?? 0) + 1;
  return { summary, orders };
}
