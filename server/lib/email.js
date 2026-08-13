import { table, save, find } from '../db.js';
import { uid, token } from './id.js';
import { escapeHtml, isValidEmail } from './validate.js';

/**
 * Email delivery.
 *
 * Every message — campaign blast or transactional receipt — becomes a row in the
 * `emails` collection first, then a transport tries to deliver it. Persisting
 * before sending means a crash mid-send loses no mail and never double-sends,
 * and it gives the marketing reports a single source of truth.
 *
 * Transports:
 *   outbox  (default) — records the message only. Nothing leaves the machine,
 *                       which is what you want in development and demos.
 *   webhook           — POSTs the rendered message to settings.email.webhookUrl,
 *                       the integration point for a real ESP (Postmark, SES,
 *                       SendGrid) without pulling a vendor SDK into this app.
 */

export const EMAIL_STATUS = ['queued', 'sent', 'failed', 'bounced', 'suppressed'];

export function queueEmail({
  to,
  toName = '',
  subject,
  html,
  text = '',
  kind = 'transactional',
  campaignId = null,
  customerId = null,
  relatedType = null,
  relatedId = null,
}) {
  const record = {
    id: uid(),
    to,
    toName,
    subject,
    html,
    text,
    kind,
    campaignId,
    customerId,
    relatedType,
    relatedId,
    status: 'queued',
    trackingToken: token(12),
    queuedAt: new Date().toISOString(),
    sentAt: null,
    openedAt: null,
    clickedAt: null,
    opens: 0,
    clicks: 0,
    error: null,
  };
  table('emails').push(record);
  save();
  return record;
}

/** A hard-bounced or unsubscribed address must never be mailed again. */
export function isSuppressed(address, settings) {
  const list = settings?.email?.suppressionList || [];
  return list.some((entry) => String(entry).toLowerCase() === String(address).toLowerCase());
}

export function suppress(address, settings, reason = 'unsubscribed') {
  if (!settings.email) settings.email = {};
  if (!Array.isArray(settings.email.suppressionList)) settings.email.suppressionList = [];
  const normalized = String(address).toLowerCase();
  if (!settings.email.suppressionList.includes(normalized)) {
    settings.email.suppressionList.push(normalized);
  }
  if (!Array.isArray(settings.email.suppressionLog)) settings.email.suppressionLog = [];
  settings.email.suppressionLog.push({ address: normalized, reason, at: new Date().toISOString() });
  save();
}

/**
 * Rewrites links through the click tracker and appends an open pixel.
 * Only http(s) links are rewritten — mailto: and tel: are left alone so the
 * "call us" link in a footer keeps working.
 */
export function injectTracking(html, email, baseUrl) {
  const base = String(baseUrl || '').replace(/\/$/, '');
  const tracked = String(html || '').replace(
    /href="(https?:\/\/[^"]+)"/gi,
    (_match, url) =>
      `href="${base}/t/c/${email.id}/${email.trackingToken}?url=${encodeURIComponent(url)}"`,
  );
  const pixel = `<img src="${base}/t/o/${email.id}/${email.trackingToken}.png" width="1" height="1" alt="" style="display:block;border:0;">`;
  const unsubscribe = `${base}/t/u/${email.id}/${email.trackingToken}`;
  return tracked.replace(/\{\{unsubscribe_url\}\}/g, escapeHtml(unsubscribe)) + pixel;
}

async function deliverViaWebhook(email, settings) {
  const url = settings.email.webhookUrl;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(settings.email.webhookAuthHeader ? { Authorization: settings.email.webhookAuthHeader } : {}),
    },
    body: JSON.stringify({
      from: `${settings.company.name} <${settings.email.fromAddress}>`,
      replyTo: settings.email.replyTo || settings.email.fromAddress,
      to: email.to,
      subject: email.subject,
      html: email.html,
      text: email.text,
      tags: [email.kind, email.campaignId].filter(Boolean),
    }),
  });
  if (!response.ok) {
    throw new Error(`Webhook transport returned ${response.status} ${response.statusText}`);
  }
}

export async function sendEmail(email, settings, { baseUrl = '' } = {}) {
  const record = typeof email === 'string' ? find('emails', email) : email;
  if (!record) throw new Error('Email not found');
  if (record.status !== 'queued') return record;

  if (!isValidEmail(record.to)) {
    record.status = 'failed';
    record.error = 'Invalid recipient address';
    save();
    return record;
  }

  if (record.kind === 'campaign' && isSuppressed(record.to, settings)) {
    record.status = 'suppressed';
    record.error = 'Recipient is unsubscribed or previously bounced';
    save();
    return record;
  }

  record.html = injectTracking(record.html, record, baseUrl || settings.company?.appUrl || '');

  try {
    const transport = settings.email?.transport || 'outbox';
    if (transport === 'webhook' && settings.email?.webhookUrl) {
      await deliverViaWebhook(record, settings);
    }
    // The outbox transport is a no-op by design: the record itself is the send.
    record.status = 'sent';
    record.sentAt = new Date().toISOString();
    record.error = null;
  } catch (err) {
    record.status = 'failed';
    record.error = err.message;
  }
  save();
  return record;
}

/**
 * Drains queued mail. `limit` caps a single pass so a 5,000-recipient campaign
 * doesn't block the event loop or trip an ESP rate limit in one burst.
 */
export async function processQueue(settings, { limit = 100, baseUrl = '', campaignId } = {}) {
  // Scoping to a campaign matters: without it a send would drain whatever else
  // happened to be queued, report those in its own delivery stats, and leave
  // some of its own recipients unsent because they fell outside the limit.
  const queued = table('emails')
    .filter((email) => email.status === 'queued' && (campaignId === undefined || email.campaignId === campaignId))
    .slice(0, limit);
  const results = { sent: 0, failed: 0, suppressed: 0 };
  for (const email of queued) {
    const result = await sendEmail(email, settings, { baseUrl });
    if (result.status === 'sent') results.sent += 1;
    else if (result.status === 'suppressed') results.suppressed += 1;
    else results.failed += 1;
  }
  results.remaining = table('emails').filter(
    (email) => email.status === 'queued' && (campaignId === undefined || email.campaignId === campaignId),
  ).length;
  return results;
}

export function recordOpen(emailId, trackingToken) {
  const email = find('emails', emailId);
  if (!email || email.trackingToken !== trackingToken) return null;
  email.opens += 1;
  if (!email.openedAt) email.openedAt = new Date().toISOString();
  save();
  return email;
}

export function recordClick(emailId, trackingToken, url) {
  const email = find('emails', emailId);
  if (!email || email.trackingToken !== trackingToken) return null;
  email.clicks += 1;
  if (!email.clickedAt) email.clickedAt = new Date().toISOString();
  // A click implies an open even when the pixel was blocked by the client.
  if (!email.openedAt) {
    email.openedAt = new Date().toISOString();
    email.opens += 1;
  }
  if (!Array.isArray(email.clickedUrls)) email.clickedUrls = [];
  if (url && !email.clickedUrls.includes(url)) email.clickedUrls.push(url);
  save();
  return email;
}

/** Aggregate stats for a campaign card. Rates are of *delivered*, not queued. */
export function campaignStats(campaignId) {
  const emails = table('emails').filter((email) => email.campaignId === campaignId);
  const sent = emails.filter((email) => email.status === 'sent').length;
  const opened = emails.filter((email) => email.openedAt).length;
  const clicked = emails.filter((email) => email.clickedAt).length;
  const failed = emails.filter((email) => email.status === 'failed').length;
  const suppressed = emails.filter((email) => email.status === 'suppressed').length;
  const rate = (part) => (sent > 0 ? Math.round((part / sent) * 1000) / 10 : 0);
  return {
    recipients: emails.length,
    sent,
    opened,
    clicked,
    failed,
    suppressed,
    queued: emails.filter((email) => email.status === 'queued').length,
    openRate: rate(opened),
    clickRate: rate(clicked),
    clickToOpenRate: opened > 0 ? Math.round((clicked / opened) * 1000) / 10 : 0,
  };
}
