// Server-only adapter. Official API: https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send
// X-Message-ID: https://www.twilio.com/docs/sendgrid/glossary/x-message-id
// custom_args is correlation metadata, NOT a provider idempotency mechanism.
export async function sendWithSendGrid({ message, sender, replyTo, apiKey, idempotencyKey, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST', signal: AbortSignal.timeout(12000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: message.to }] }],
        from: sender, reply_to: { email: replyTo }, subject: message.subject,
        content: [{ type: 'text/plain', value: message.text }, { type: 'text/html', value: message.html }],
        custom_args: { urban_iron_attempt: idempotencyKey },
      }),
    });
  } catch {
    return { status: 'unknown', reason: 'Provider outcome unknown; review before any resend' };
  }
  if (response.status === 202) {
    const messageId = response.headers?.get?.('x-message-id');
    // 202 itself confirms acceptance. A missing tracking header must not make
    // the accepted recipient eligible for a second send.
    return typeof messageId === 'string' && messageId.trim()
      ? { status: 'accepted', providerId: messageId.trim() }
      : { status: 'accepted', reason: 'Accepted by provider; message ID was not returned' };
  }
  if ([400, 401, 403, 404, 405, 413, 422, 429].includes(response.status)) {
    return { status: 'failed', reason: response.status === 429 ? 'Provider rate limit; explicit retry required' : `Provider rejected request (${response.status})` };
  }
  return { status: 'unknown', reason: 'Provider acceptance could not be confirmed; review required' };
}
