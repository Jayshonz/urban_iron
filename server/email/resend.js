// Server-only transport. Resend retains provider idempotency keys for 24 hours;
// permanent duplicate suppression belongs to the application attempt ledger.
export async function sendWithResend({ message, from, replyTo, apiKey, idempotencyKey, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(12000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ from, reply_to: replyTo, to: [message.to], subject: message.subject, html: message.html, text: message.text }),
    });
  } catch {
    return { status: 'unknown', reason: 'Provider outcome unknown; review before any resend' };
  }
  let data;
  try { data = await response.json(); } catch { data = {}; }
  if (response.ok && typeof data.id === 'string') return { status: 'accepted', providerId: data.id };
  if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
    return { status: 'failed', reason: response.status === 429 ? 'Provider rate limit; explicit retry required' : `Provider rejected request (${response.status})` };
  }
  return { status: 'unknown', reason: 'Provider acceptance could not be confirmed; review required' };
}
