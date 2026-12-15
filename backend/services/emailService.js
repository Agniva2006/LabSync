const RESEND_ENDPOINT = 'https://api.resend.com/emails';

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

async function sendOtpEmail(email, code, purpose) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.OTP_FROM_EMAIL;
  if (!apiKey || !from) {
    throw new Error('OTP email delivery is not configured. Set RESEND_API_KEY and OTP_FROM_EMAIL.');
  }

  const action = purpose === 'register' ? 'verify your email and finish creating your LabSync account' : 'sign in to LabSync';
  const safeEmail = escapeHtml(email);
  const safeAction = escapeHtml(action);
  const response = await fetch(RESEND_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(12000),
    body: JSON.stringify({
      from,
      to: [email],
      subject: 'Your LabSync verification code',
      text: `Your LabSync code is ${code}. Use it to ${action}. It expires in 5 minutes. If you did not request this, ignore this email.`,
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:28px;color:#172033"><h2>LabSync verification</h2><p>Use this code to ${safeAction}:</p><p style="font-size:32px;letter-spacing:8px;font-weight:700">${code}</p><p>This code expires in 5 minutes and can only be used once.</p><p>If you did not request this code, ignore this email.</p><small>Sent to ${safeEmail}</small></div>`,
    }),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    console.error(`[EMAIL] Resend rejected OTP email (${response.status}): ${detail}`);
    throw new Error('Could not deliver the verification email. Please try again later.');
  }
}

module.exports = { sendOtpEmail };
