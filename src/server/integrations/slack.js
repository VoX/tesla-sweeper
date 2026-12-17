// Slack Web API helpers — `chat.postMessage` for confirmation + cron DMs.

import { fetchWithTimeout } from '../util/fetch.js';
import { installedBotToken } from '../store/slack-install.js';

// FILE-FIRST token resolution: the install-callback's captured token
// (data/slack-install.json) wins over the SLACK_BOT_TOKEN env fallback.
// Resolved per call so a reinstall is live on the next DM, no restart.
function botToken() {
  return installedBotToken() || process.env.SLACK_BOT_TOKEN || '';
}

// Escape Slack mrkdwn control characters in UNTRUSTED interpolations
// (vehicle names, OSM/Recollect address strings) per Slack's escaping
// rules. Only & < > are special; * _ ~ ` are NOT escapable in Slack and
// at worst toggle formatting inside the substring — acceptable.
export function escapeSlack(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Post a Slack DM via chat.postMessage. Messages render as mrkdwn (the
// planner's *bold action lines* and <links> depend on it — a 2026-05
// mrkdwn:false hardening silently broke every styled DM into literal
// asterisks). Untrusted substrings must be escaped by the CALLER via
// escapeSlack() before interpolation.
export async function postSlackDM(slack_user_id, text) {
  const token = botToken();
  if (!token) return { ok: false, error: 'no Slack bot token (slack-install.json or SLACK_BOT_TOKEN)' };
  // Total function: a network throw (timeout, DNS, Slack outage) must come back
  // as { ok:false } like every other failure — the cron's DM loops sit outside
  // any per-sub try/catch, so an escaped throw aborts every remaining sub's DM.
  let data;
  try {
    const res = await fetchWithTimeout('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ channel: slack_user_id, text }),
    });
    data = await res.json().catch(() => ({}));
  } catch (e) {
    data = { ok: false, error: e?.message || String(e) };
  }
  if (!data.ok) console.error('[slack-dm] postMessage failed:', data.error);
  return { ok: !!data.ok, error: data.error };
}

// Post a Slack DM with a PNG attached (the move map, 2026-12-17): the file and the text arrive as ONE message
// (files.completeUploadExternal's initial_comment, which renders mrkdwn like a postMessage text). Needs the
// files:write scope (added to the install 12-17) and im:write for conversations.open: an upload is shared into a
// conversation id, not a user id. Total like postSlackDM: never throws. On any failure the caller sends the text
// alone (a lost answer to the last call can then mean the DM twice, which beats a missed move-your-car).
export async function postSlackDMWithImage(slack_user_id, text, png, { filename = 'map.png', title = 'map', fetcher = fetchWithTimeout } = {}) {
  const token = botToken();
  if (!token) return { ok: false, error: 'no Slack bot token (slack-install.json or SLACK_BOT_TOKEN)' };
  const auth = { Authorization: `Bearer ${token}` };
  const form = () => ({ ...auth, 'Content-Type': 'application/x-www-form-urlencoded' });
  const call = async (method, params) => {
    const res = await fetcher(`https://slack.com/api/${method}`, { method: 'POST', headers: form(), body: new URLSearchParams(params) });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(`${method}: ${data.error || `HTTP ${res.status}`}`);
    return data;
  };
  try {
    const dm = await call('conversations.open', { users: slack_user_id });
    const channel = dm.channel?.id;
    if (!channel) throw new Error('conversations.open: no channel id');
    const up = await call('files.getUploadURLExternal', { filename, length: String(png.length) });
    const put = await fetcher(up.upload_url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: png });
    if (!put.ok) throw new Error(`upload: HTTP ${put.status}`);
    await call('files.completeUploadExternal', {
      files: JSON.stringify([{ id: up.file_id, title }]), channel_id: channel, initial_comment: text,
    });
    return { ok: true };
  } catch (e) {
    console.error('[slack-dm] image DM failed:', e?.message || e);
    return { ok: false, error: e?.message || String(e) };
  }
}
