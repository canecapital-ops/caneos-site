import crypto from 'node:crypto';
import { setJSON, listKeys, getJSON } from './store.mjs';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getProvider() {
  return (process.env.EMAIL_PROVIDER || 'test').toLowerCase();
}

export async function sendEmail({ to, subject, text, html, kind = 'transactional', meta = {}, idempotencyKey = null }) {
  const postalAddress = 'Cane Capital LLC, 605 West 9th Street #1317, Austin, TX 78701';
  if (!String(text ?? '').includes(postalAddress)) {
    text = String(text ?? '') + '\n\n' + postalAddress;
  }
  if (html && !String(html).includes('data-business-address')) {
    const postalHtml = '<p data-business-address style="margin:16px 0 0;font-size:12px;line-height:20px;color:#475569;">' + escapeHtml(postalAddress) + '</p>';
    html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, () => postalHtml + '</body>') : html + postalHtml;
  }
  const provider = getProvider();
  const from = process.env.EMAIL_FROM || 'CaneOS <support@cane.capital>';
  const id = 'email_' + Date.now() + '_' + crypto.randomBytes(6).toString('hex');

  if (provider === 'resend') {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) throw new Error('RESEND_API_KEY is required when EMAIL_PROVIDER=resend');
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify({ from, to: [to], subject, text, html, ...(process.env.EMAIL_REPLY_TO ? { reply_to: process.env.EMAIL_REPLY_TO } : {}) }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error('Resend error ' + res.status + ': ' + body.slice(0, 200));
    }
    const data = await res.json();
    if (!data.id) throw new Error('Resend response did not include an email id');
    try {
      await setJSON('email-deliveries', id, {
        provider: 'resend', provider_id: data.id, kind,
        to_sha256: crypto.createHash('sha256').update(String(to).toLowerCase()).digest('hex'),
        sent_at: new Date().toISOString(),
      });
    } catch {
      // The email was accepted; do not fail and risk sending it again.
      console.error('Could not store email delivery receipt');
    }
    return { delivered: true, provider: 'resend', id: data.id };
  }

  if (provider === 'gmail') {
    const token = process.env.GMAIL_ACCESS_TOKEN;
    if (!token) throw new Error('GMAIL_ACCESS_TOKEN is required when EMAIL_PROVIDER=gmail');
    const rawMime = [
      'From: ' + from,
      'To: ' + to,
      'Subject: ' + subject,
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      html || escapeHtml(text).replace(/\n/g, '<br>'),
    ].join('\r\n');
    const raw = Buffer.from(rawMime, 'utf8').toString('base64url');
    const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error('Gmail API error ' + res.status + ': ' + body.slice(0, 200));
    }
    const data = await res.json();
    return { delivered: true, provider: 'gmail', id: data.id || id };
  }

  // Default: test adapter — stores email in Netlify Blobs / local store for E2E verification
  const record = {
    id,
    provider: 'test',
    kind,
    from,
    to,
    subject,
    text,
    html,
    meta,
    sent_at: new Date().toISOString(),
  };
  await setJSON('emails', id, record);
  return { delivered: true, provider: 'test', id };
}

export async function listTestEmails(toFilter = null) {
  const keys = (await listKeys('emails')).sort();
  const out = [];
  for (const k of keys) {
    const item = await getJSON('emails', k);
    if (!item) continue;
    if (!toFilter || item.to?.toLowerCase() === toFilter.toLowerCase()) {
      out.push(item);
    }
  }
  return out;
}

const INSTALL_COPY = [
  { label: 'Environment-secret name:', value: 'CANEOS_KEY' },
  { label: 'To save your key, copy and paste (or type) this message and send it. Copy your subscriber key from this welcome email or My Account and paste it only into the secure secret card:', value: 'Save my CaneOS key as an environment secret named CANEOS_KEY.' },
  { label: 'To install the starter skills, copy and paste (or type) this message and send it:', value: 'Install the CaneOS Starter skills from https://github.com/canecapital-ops/caneos-starter and save them as my skills.' },
  { label: 'To set up your Chief of Staff, copy and paste (or type) this message and send it:', value: "Use the CaneOS skills to load this month's release and set up my Chief of Staff bot." },
];

function assertCopySafe(value) {
  if (/cos_(live|test)_/.test(value)) throw new Error('Subscriber keys must not be placed in a copy box.');
}

function copyBoxText(value) {
  assertCopySafe(value);
  const border = '----------------------------------------';
  return [border, value, border];
}

function copyBoxHtml(item) {
  assertCopySafe(item.value);
  return '<p style="margin:16px 0 8px;font-size:14px;line-height:1.6;color:#334155;">' + escapeHtml(item.label) + '</p>' +
    '<div style="margin:0 0 12px;padding:12px;background:#F8FAFC;border:1px solid #CBD5E1;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px;line-height:1.6;color:#0F172A;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;-webkit-user-select:all;user-select:all;">' + escapeHtml(item.value) + '</div>';
}

export async function sendSetupEmail({ to, tier, access, subscriberKey, accountUrl = 'https://www.os.cane.capital/account/' }) {
  const tierLabel = tier ? tier.charAt(0).toUpperCase() + tier.slice(1) : 'CaneOS';
  const accessNote = access === 'full'
    ? 'Your full CaneOS library is unlocked.'
    : 'Your 14-day free trial includes the core version. The full library unlocks automatically with your first paid charge.';

  const subject = 'Your CaneOS subscriber key and install steps';
  const text = [
    'Welcome to CaneOS (' + tierLabel + ').',
    '',
    accessNote,
    '',
    'Your subscriber key (save this now — it is shown once here and once on your account page):',
    subscriberKey,
    '',
    'Already have Grok Bot?',
    'Start your trial on the Pricing Page (https://www.os.cane.capital/pricing/), then use these steps to install CaneOS in Grok Bot with your subscriber key:',
    '',
    "1. Save your subscriber key into your Grok Bot Vault as an environment secret. Never paste your key directly into a skill file.",
    "2. Install the CaneOS stub skills once. Your local safety guardrails stay permanently locked on your side for full protection.",
    "3. Talk to your Chief of Staff in plain words, as it manages everything across all your bots. Monthly updates arrive automatically from there with new skills and capabilities added all the time.",
    '',
    'New to Grok Bot?',
    'Step 1: Download Grok Bot and sign in.',
    'Get Grok Bot: https://grok.com/refer/bot?code=TEPPBZZ7KFBX',
    'We earn a credit if you sign up through this link.',
    'Step 2: Start your CaneOS free trial from the Pricing Page (https://www.os.cane.capital/pricing/).',
    "Step 3: Install CaneOS with your key using the install steps under \"Already have Grok Bot?\" https://www.os.cane.capital/account/#already-have-grok-bot",
    '',
    'How to install CaneOS in Grok Bot:',
    '1. Open Grok Bot and add your subscriber key to your Vault as an environment secret (never paste it into a skill file).',
    '2. Install the CaneOS stub skills once. Your local safety guardrails stay locked on your side.',
    '3. Whenever a skill runs, it loads the latest signed CaneOS instructions automatically using your subscriber key and keeps a cached last-good copy.',
    '4. Talk to your Chief of Staff in plain words. Monthly updates arrive automatically.',
    '',
    'Messages to copy and paste (or type) in Grok Bot:',
    '',
    ...INSTALL_COPY.flatMap(item => [item.label, '', ...copyBoxText(item.value), '']),
    'Install Grok Bot on your phone:',
    'iPhone (iOS 18 or later): Grok Bot on the App Store: https://apps.apple.com/app/id6794501026',
    'Android (Android 9 or later): Grok Bot on Google Play: https://play.google.com/store/apps/details?id=ai.x.grok.bot',
    'Phone setup steps for both iPhone and Android: https://www.os.cane.capital/help/directions/#path-a',
    '',
    'Full Directions: https://www.os.cane.capital/help/directions/',
    'Need extra help? Full Directions, menu by menu, also arrive by email when you sign up.',
    '',
    'Manage your account, billing, or rotate your key anytime:',
    accountUrl,
    '',
    'Questions? Reply or email support@cane.capital (most answers arrive within one business day).',
    '',
    'Cane Capital LLC — www.os.cane.capital',
  ].join('\n');

  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#F4F8FC;font-family:Inter,system-ui,-apple-system,sans-serif;color:#0F172A;">
  <div style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-top:3px solid #0066CC;border-radius:4px;padding:28px;">
    <p style="margin:0 0 8px;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#0066CC;font-weight:700;">CaneOS &middot; ${escapeHtml(tierLabel)}</p>
    <h1 style="margin:0 0 12px;font-size:22px;line-height:1.25;color:#0F172A;">Your subscriber key and install steps</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#334155;">${escapeHtml(accessNote)}</p>
    <div style="background:#F8FAFC;border:1px solid #CBD5E1;border-radius:4px;padding:16px;margin:0 0 20px;">
      <p style="margin:0 0 6px;font-size:12px;font-weight:600;color:#334155;">Subscriber key (shown once &mdash; save in your Grok Bot Vault):</p>
      <code style="display:block;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px;color:#0F172A;word-break:break-all;">${escapeHtml(subscriberKey)}</code>
    </div>
    <div id="already-have-grok-bot" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:4px;padding:16px;margin:0 0 12px;">
      <h2 style="margin:0 0 8px;font-size:16px;color:#0F172A;">Already have Grok Bot?</h2>
      <p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#334155;">Start your trial on the <a href="https://www.os.cane.capital/pricing/">Pricing Page</a>, then use these steps to install CaneOS in Grok Bot with your subscriber key:</p>
      <ol style="margin:0;padding-left:20px;font-size:14px;line-height:1.6;color:#334155;">
        <li>Save your subscriber key into your Grok Bot Vault as an environment secret. Never paste your key directly into a skill file.</li>
        <li>Install the CaneOS stub skills once. Your local safety guardrails stay permanently locked on your side for full protection.</li>
        <li>Talk to your Chief of Staff in plain words, as it manages everything across all your bots. Monthly updates arrive automatically from there with new skills and capabilities added all the time.</li>
      </ol>
    </div>
    <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:4px;padding:16px;margin:0 0 20px;">
      <h2 style="margin:0 0 8px;font-size:16px;color:#0F172A;">New to Grok Bot?</h2>
      <p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#334155;"><strong>Step 1:</strong> Download Grok Bot and sign in.</p>
      <p style="margin:0 0 4px;"><a href="https://grok.com/refer/bot?code=TEPPBZZ7KFBX" target="_blank" rel="sponsored nofollow noopener" style="display:inline-block;background:#FFFFFF;color:#004C99;border:1px solid #0066CC;text-decoration:none;font-weight:600;font-size:14px;line-height:20px;padding:12px 20px;border-radius:4px;">Get Grok Bot</a></p>
      <p style="margin:0 0 12px;font-size:12px;line-height:1.6;color:#334155;">We earn a credit if you sign up through this link.</p>
      <p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#334155;"><strong>Step 2:</strong> Start your CaneOS free trial from the <a href="https://www.os.cane.capital/pricing/">Pricing Page</a>.</p>
      <p style="margin:0;font-size:14px;line-height:1.6;color:#334155;"><strong>Step 3:</strong> Install CaneOS with your key using the install steps under <a href="https://www.os.cane.capital/account/#already-have-grok-bot">"Already have Grok Bot?"</a></p>
    </div>
    <h2 style="margin:0 0 8px;font-size:16px;color:#0F172A;">Install in Grok Bot</h2>
    <ol style="margin:0 0 20px;padding-left:20px;font-size:14px;line-height:1.6;color:#334155;">
      <li>Save your subscriber key in your Grok Bot Vault as an environment secret (never paste it into a skill file).</li>
      <li>Install the CaneOS stub skills once. Your local safety guardrails stay locked on your side.</li>
      <li>Each skill automatically fetches the current signed content using your key and keeps a cached last-good copy.</li>
      <li>Talk to your Chief of Staff in plain words. Monthly updates arrive automatically.</li>
    </ol>
    <div style="margin:0 0 20px;">
      <h2 style="margin:0 0 8px;font-size:16px;color:#0F172A;">Messages to copy and paste (or type) in Grok Bot</h2>
      ${INSTALL_COPY.map(copyBoxHtml).join('')}
    </div>
    <div style="margin:0 0 20px;">
      <h2 style="margin:0 0 8px;font-size:16px;color:#0F172A;">Install Grok Bot on your phone</h2>
      <p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#334155;"><strong>iPhone (iOS 18 or later):</strong> <a href="https://apps.apple.com/app/id6794501026" style="color:#0066CC;">Grok Bot on the App Store</a></p>
      <p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#334155;"><strong>Android (Android 9 or later):</strong> <a href="https://play.google.com/store/apps/details?id=ai.x.grok.bot" style="color:#0066CC;">Grok Bot on Google Play</a></p>
      <p style="margin:0;font-size:14px;line-height:1.6;color:#334155;">Setup steps for both iPhone and Android: <a href="https://www.os.cane.capital/help/directions/#path-a" style="color:#0066CC;">Phone Setup Directions</a></p>
    </div>
    <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:4px;padding:16px;margin:0 0 20px;">
      <h2 style="margin:0 0 8px;font-size:16px;color:#0F172A;">Full Directions</h2>
      <p style="margin:0;font-size:14px;line-height:1.6;color:#334155;">Need extra help? <a href="https://www.os.cane.capital/help/directions/" style="color:#0066CC;">Full Directions</a>, menu by menu, also arrive by email when you sign up.</p>
    </div>
    <p style="margin:0 0 20px;">
      <a href="${escapeHtml(accountUrl)}" style="display:inline-block;background:#0066CC;color:#FFFFFF;text-decoration:none;font-weight:600;font-size:14px;padding:12px 20px;border-radius:4px;">Open My Account</a>
    </p>
    <p style="margin:0;font-size:12px;color:#64748B;">Support: support@cane.capital &middot; Cane Capital LLC &middot; www.os.cane.capital</p>
  </div>
</body></html>`;

  return sendEmail({ to, subject, text, html, kind: 'setup_install', meta: { tier, access } });
}

export async function sendMagicLinkEmail({ to, magicUrl, expiresMinutes = 15 }) {
  const subject = 'Your CaneOS sign-in link';
  const text = [
    'Use this one-time link to sign in to your CaneOS account:',
    magicUrl,
    '',
    'This link expires in ' + expiresMinutes + ' minutes and can only be used once.',
    'If you did not request this link, you can safely ignore this email.',
    '',
    'Support: support@cane.capital',
    'Cane Capital LLC — www.os.cane.capital',
  ].join('\n');

  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#F4F8FC;font-family:Inter,system-ui,-apple-system,sans-serif;color:#0F172A;">
  <div style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-top:3px solid #0066CC;border-radius:4px;padding:28px;">
    <p style="margin:0 0 8px;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#0066CC;font-weight:700;">CaneOS Account Sign-In</p>
    <h1 style="margin:0 0 12px;font-size:22px;line-height:1.25;color:#0F172A;">Sign in to CaneOS</h1>
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#334155;">Click the button below to open your CaneOS account. This link expires in ${expiresMinutes} minutes and works once.</p>
    <p style="margin:0 0 20px;">
      <a href="${escapeHtml(magicUrl)}" style="display:inline-block;background:#0066CC;color:#FFFFFF;text-decoration:none;font-weight:600;font-size:14px;padding:12px 20px;border-radius:4px;">Sign in to My Account</a>
    </p>
    <p style="margin:0 0 12px;font-size:12px;color:#64748B;word-break:break-all;">Or copy this link: ${escapeHtml(magicUrl)}</p>
    <p style="margin:0;font-size:12px;color:#64748B;">If you did not request this email, you can ignore it. Support: support@cane.capital</p>
  </div>
</body></html>`;

  return sendEmail({ to, subject, text, html, kind: 'magic_link', meta: { expiresMinutes } });
}
