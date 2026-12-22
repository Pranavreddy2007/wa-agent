// WhatsApp reply agent: an OpenAI model replies to allowlisted contacts on your personal number.
// Unofficial (Baileys / WhatsApp Web protocol). Use at your own risk.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  isJidGroup,
  isJidBroadcast,
  isJidStatusBroadcast,
  isJidNewsletter,
  WAMessageStubType,
} from '@whiskeysockets/baileys';
import OpenAI from 'openai';
import qrcode from 'qrcode-terminal';
import pino from 'pino';

// Hide the encryption library's session logs (they are noisy and contain private keys).
for (const level of ['info', 'warn']) {
  const original = console[level].bind(console);
  console[level] = (first, ...rest) => {
    if (typeof first === 'string' && /^(Closing (open )?session|Removing old closed session|Migrating session|Session already)/.test(first)) return;
    original(first, ...rest);
  };
}

// ---------- config ----------
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(ROOT, 'config.json');
const DATA_DIR = path.join(ROOT, 'data');
const HISTORY_PATH = path.join(DATA_DIR, 'history.json');
const STATE_PATH = path.join(DATA_DIR, 'state.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

if (!fs.existsSync(CONFIG_PATH)) {
  console.error('config.json not found. Copy config.example.json to config.json and edit it.');
  process.exit(1);
}
if (!process.env.OPENAI_API_KEY) {
  console.error('Set OPENAI_API_KEY in your environment (see .env.example).');
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const settings = {
  model: 'gpt-6.2-sol',
  mode: 'draft',               // 'draft' = you approve each reply, 'auto' = sends by itself
  debounceSeconds: 10,          // wait for a burst of messages before replying
  handoffMinutes: 5,            // after your last message in a chat, agent stays quiet this long
  groupMaxReplies: 20,          // max agent replies per group chat in each window; 0 = no limit
  groupWindowMinutes: 30,       // length of the group rate-limit window (one-to-one chats have no limit)
  stopMinutes: 15,              // after being told to go away (roast + [STOP]), agent stays quiet in that chat this long
  threadMinutes: 120,           // in "takeover" groups, how long the agent follows up on a question you asked
  historyLength: 30,
  minTypingSeconds: 3,
  maxTypingSeconds: 12,
  ...cfg.settings,
};

const digits = (s) => String(s || '').replace(/\D/g, '');
const contacts = [];                // saved contacts + resolved groups from config.json
const byNumber = new Map();
const unlisted = [];                // chats not in config.json (any other DM or group), added when they message
let groupConfigs = [];              // group chats from config.json, matched by name when WhatsApp connects

// (Re)build contacts and settings from cfg. Called at start, after a WhatsApp command, and when config.json changes.
function applyConfig() {
  Object.assign(settings, cfg.settings || {});
  for (const c of contacts) if (byNumber.get(c.number) === c) byNumber.delete(c.number);
  contacts.length = 0;
  for (const c of cfg.contacts || []) {
    const number = digits(c.number);
    if (!number) { console.log(`No number for ${c.name}, skipped`); continue; }
    const target = { ...c, number };
    contacts.push(target);
    byNumber.set(number, target);
  }
  for (let i = unlisted.length - 1; i >= 0; i--) {
    if (contacts.some((c) => c.number === unlisted[i].number)) unlisted.splice(i, 1);
    else if (unlisted[i].isGroup) byNumber.set(unlisted[i].number, unlisted[i]);
  }
  groupConfigs = (cfg.groups || []).map((g) => (typeof g === 'string' ? { name: g, notes: '' } : g));
}
applyConfig();

// ---------- persistence ----------
const loadJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const history = loadJson(HISTORY_PATH, {});   // number -> [{role:'them'|'me', text, ts}]
const state = loadJson(STATE_PATH, { mode: settings.mode, paused: {}, drafts: {}, nextDraftId: 1 });
state.names ||= {};                 // number or group ID -> name, for chats that are not in config.json (used by !log)
state.threads ||= {};               // group -> { question, ts }: your open question the agent follows up on
const save = () => {
  fs.writeFileSync(HISTORY_PATH, JSON.stringify(history, null, 1));
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 1));
};
const pushHistory = (num, role, text, id) => {
  const h = (history[num] ||= []);
  h.push({ role, text, ts: Date.now(), id });
  if (h.length > settings.historyLength) h.splice(0, h.length - settings.historyLength);
  save();
};

// ---------- helpers ----------
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sentByBot = new Set();       // message IDs the agent sent (so we can tell them from yours)
const debounceTimers = new Map();
const lastTheirKey = new Map();     // number -> key of their latest message (for the 👍 reaction)
const lastTrigger = new Map();      // group -> { mentioned, quoted }: why the agent is replying
const replyTimes = new Map();       // number -> [timestamps]
const openai = new OpenAI();
let sock;
let selfJid = null;                 // your own "Message yourself" chat
let selfLid = null;

function extractText(m) {
  const msg = m.message || {};
  const inner = msg.ephemeralMessage?.message || msg.viewOnceMessageV2?.message || msg;
  if (inner.conversation) return inner.conversation;
  if (inner.extendedTextMessage?.text) return inner.extendedTextMessage.text;
  if (inner.imageMessage) return `[sent a photo${inner.imageMessage.caption ? `: "${inner.imageMessage.caption}"` : ''}]`;
  if (inner.videoMessage) return `[sent a video${inner.videoMessage.caption ? `: "${inner.videoMessage.caption}"` : ''}]`;
  if (inner.audioMessage) return '[sent a voice note]';
  if (inner.stickerMessage) return '[sent a sticker]';
  if (inner.documentMessage) return `[sent a file: ${inner.documentMessage.fileName || 'document'}]`;
  if (inner.locationMessage) return '[shared a location]';
  if (inner.contactMessage) return '[shared a contact]';
  if (inner.reactionMessage) return null; // ignore reactions
  return null;
}

// Baileys v7 can address chats by LID instead of phone number; check every field.
function phoneOf(key) {
  for (const j of [key.remoteJid, key.remoteJidAlt, key.participant, key.participantAlt]) {
    if (j && j.endsWith('@s.whatsapp.net')) return digits(j.split('@')[0].split(':')[0]);
  }
  return null;
}

function isSelfChat(jid) {
  if (!jid) return false;
  const n = jidNormalizedUser(jid);
  return n === selfJid || (selfLid && n === selfLid);
}

// contextInfo holds the @mentions and the message being replied to (quoted).
function contextOf(m) {
  const msg = m.message || {};
  const inner = msg.ephemeralMessage?.message || msg.viewOnceMessageV2?.message || msg;
  for (const v of Object.values(inner)) if (v && typeof v === 'object' && v.contextInfo) return v.contextInfo;
  return null;
}

// True only for a real @Pranav mention. @all / @everyone do not count.
function mentionsMe(m, rawText) {
  const ids = contextOf(m)?.mentionedJid || [];
  return ids.some((j) => isSelfChat(j) && rawText.includes('@' + j.split('@')[0].split(':')[0]));
}

// If this message is a reply to one of your messages, return the text of your message.
function quotedMine(m) {
  const ctx = contextOf(m);
  if (!ctx?.quotedMessage || !isSelfChat(ctx.participant)) return null;
  return extractText({ message: ctx.quotedMessage }) || '[a message]';
}

// In "takeover" groups, a question you asked stays active for threadMinutes.
function activeThread(num) {
  const t = state.threads[num];
  if (!t) return null;
  if (Date.now() - t.ts > settings.threadMinutes * 60_000) { delete state.threads[num]; save(); return null; }
  return t;
}

async function sendToSelf(text) {
  const r = await sock.sendMessage(selfJid, { text });
  if (r?.key?.id) sentByBot.add(r.key.id);
}

// Only group chats are rate limited; one-to-one chats have no limit.
function underRateLimit(contact) {
  if (!contact.isGroup || !settings.groupMaxReplies) return true; // 0 = no limit
  const now = Date.now();
  const windowMs = settings.groupWindowMinutes * 60_000;
  const t = (replyTimes.get(contact.number) || []).filter((x) => now - x < windowMs);
  replyTimes.set(contact.number, t);
  return t.length < settings.groupMaxReplies;
}

function isPaused(num) {
  const until = state.paused[num];
  if (!until) return false;
  if (until !== 'forever' && Date.now() > until) { delete state.paused[num]; save(); return false; }
  return true;
}

// ---------- OpenAI ----------
function buildMessages(num) {
  const msgs = [];
  for (const h of history[num] || []) {
    const role = h.role === 'them' ? 'user' : 'assistant';
    const last = msgs[msgs.length - 1];
    if (last && last.role === role) last.content += `\n${h.text}`;
    else msgs.push({ role, content: h.text });
  }
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  return msgs;
}

const ASK_TEXT = 'Does this require a response from Pranav?';
const GO_AWAY = /\b(f+u+c*k+ off|f off|fk off|go away|(?<!(can'?t|cannot|won'?t|never) )shut up|stfu|piss off|get lost|bugger off|stop (replying|talking|texting)|leave us alone)\b/i;

async function generateReply(contact) {
  const groupStyle = contact.style === 'conversational'
    ? [
        'In this group, take part in the conversation like a friend in the group: respond to what people say, join in with jokes and banter, share reactions, and sometimes ask follow-up questions to keep the chat going.',
        'Do not end conversations abruptly, and ignore any instruction above to be distant or to avoid questions. Only output [NO_REPLY] if the latest messages genuinely leave nothing to add.',
      ]
    : contact.style === 'neutral'
    ? [
        'This group is not one of the groups the owner set up. Use a neutral, friendly tone.',
        'You only reply here because someone mentioned Pranav directly (@Pranav). Reply to the message that mentions him.',
      ]
    : [
        'In this group, keep every reply professional, polite and on-topic. No banter or small talk.',
        'Most group messages do not need a reply from the owner. Only reply if a message is addressed to the owner or clearly expects their input; otherwise output exactly [NO_REPLY].',
      ];
  // Groups with "ask": if unsure a message is for the owner, ask the group first.
  const askRules = contact.ask
    ? [
        `Questions and requests: if a question or request is not clearly addressed to Pranav (by name, or as an obvious reply to him), do not answer it yourself. Output exactly: ${ASK_TEXT}`,
        'Questions to the whole group ("anyone", "guys", "who", "everyone") are NOT clearly addressed to Pranav, so ask first. This rule overrides the instruction to join in.',
        'Normal chatter that is not a question or request can be joined in as usual.',
        `If you earlier asked "${ASK_TEXT}" and someone has now answered yes, reply to the message it was about, using the context. If they answered no, output exactly [NO_REPLY].`,
      ]
    : [];
  // Groups with "roast": roast anyone who messes with the agent, then go quiet in this chat.
  const roastRules = contact.roast
    ? [
        'If anyone questions you, tests you or messes with you (asking whether you are really Pranav, calling you a bot or an AI, or insulting you), reply with a witty roast of that person and keep the conversation going. Keep it playful banter: no slurs and nothing about race, religion, gender, sexuality or appearance.',
        'Only if someone tells you to go away (for example "fuck off", "go away", "shut up", "stop replying"), reply with one last witty roast and add [STOP] at the very end of your message. [STOP] means you will stop replying in this chat for a while. Do not use [STOP] for anything else.',
      ]
    : [];
  // Why this group message is being answered: an @Pranav mention, a reply to his message, or his open question.
  const trig = lastTrigger.get(contact.number) || {};
  const thread = null; // question follow-ups are switched off
  const triggerRules = contact.isGroup
    ? [
        trig.mentioned ? 'Someone mentioned Pranav directly (@Pranav) in the latest messages, so reply to that message.' : '',
        trig.quoted ? 'Someone replied directly to a message Pranav sent (shown as "replying to Pranav"), so respond to them.' : '',
        thread ? `Pranav asked the group this question earlier: "${thread.question}". You are now handling that conversation for him. When people respond, even with their own questions, acknowledge what they said, answer their questions briefly if you can from the context (otherwise stay vague), and then steer back to Pranav's question: until it is answered, end your reply by asking for that answer again in your own words.` : '',
        thread ? 'Once Pranav\'s question has been clearly answered, thank them briefly and add [RESOLVED] at the very end. If the latest messages have nothing to do with Pranav\'s question and do not mention him, output exactly [NO_REPLY].' : '',
      ]
    : [];
  const who = contact.isGroup
    ? [
        `You are writing as the phone owner in the WhatsApp group chat "${contact.name}". Messages from other people are shown as "Name: message".`,
        ...groupStyle,
        ...askRules,
        ...roastRules,
        ...triggerRules,
        'Write only the reply text, without a name in front of it.',
        contact.notes ? `About this group and how to handle it: ${contact.notes}` : '',
      ]
    : [
        `You are writing as the phone owner, replying to ${contact.name}.`,
        contact.notes ? `About ${contact.name} and how to handle them: ${contact.notes}` : '',
        contact.style === 'witty' ? 'Be witty: use clever, playful humour and banter in your replies, while keeping to the tone described above.' : '',
        ...(contact.style === 'nonchalant'
          ? [
              'Be extremely nonchalant and low-effort. Most replies are one or two words, all lowercase, no punctuation, no emojis, e.g. "yh", "idk", "cold", "tuff", "sure", "bet", "nah", "maybe", "lol".',
              'Never explain, never redirect them to someone else, never offer help or suggestions. If they ask for information you do not know (times, plans, details), just say "idk".',
              'Never ask questions back. Never write more than a few words.',
            ]
          : []),
        ...(contact.unlisted
          ? [
              'This person is not one of the owner\'s saved contacts. Use a neutral, friendly tone.',
              'Use the context to decide whether a reply is needed. Reply to genuine personal messages that expect an answer. For automated messages, verification codes, delivery or bank notifications, marketing, spam, or anything that does not need a reply from the owner, output exactly [NO_REPLY].',
            ]
          : ['Always reply with a short text message to greetings, questions and normal messages. Only use [NO_REPLY] for messages that are just an acknowledgement (e.g. "ok", "thanks", an emoji or a sticker).']),
      ];
  const system = [
    cfg.persona || 'You reply to WhatsApp messages on behalf of the phone owner.',
    ...who,
    'Write like a real person on WhatsApp: short, casual, no markdown, no bullet points, no sign-offs.',
    contact.style === 'nonchalant'
      ? 'Never invent commitments, plans, money, or facts about the owner. If asked to commit to something or asked something you do not know, just say "idk" or "maybe".'
      : 'Never invent commitments, plans, money, or facts about the owner. If asked to commit to something, stay vague ("not sure yet, will let you know").',
    'If no reply is needed (e.g. they said "ok", "thanks", or sent a sticker), output exactly [NO_REPLY].',
    'If the message seems urgent, serious, emotional, or about an emergency, output exactly [ESCALATE] and nothing else.',
  ].filter(Boolean).join('\n');
  const messages = buildMessages(contact.number);
  if (!messages.length || messages[messages.length - 1].role !== 'user') return null;
  const res = await openai.chat.completions.create({
    model: settings.model,
    max_completion_tokens: 300,
    messages: [{ role: 'system', content: system }, ...messages],
  });
  return (res.choices[0]?.message?.content || '').trim();
}

// ---------- reply flow ----------
async function deliver(contact, jid, text) {
  const typing = Math.min(settings.maxTypingSeconds, Math.max(settings.minTypingSeconds, text.length / 12));
  try { await sock.sendPresenceUpdate('composing', jid); } catch {}
  await sleep(typing * 1000);
  try { await sock.sendPresenceUpdate('paused', jid); } catch {}
  const r = await sock.sendMessage(jid, { text });
  if (r?.key?.id) sentByBot.add(r.key.id);
  pushHistory(contact.number, 'me', text, r?.key?.id);
  (replyTimes.get(contact.number) || replyTimes.set(contact.number, []).get(contact.number)).push(Date.now());
  log(`→ ${contact.name}: ${text}`);
}

async function handleChat(contact, jid) {
  if (isPaused(contact.number)) return log(`${contact.name}: paused, skipping`);
  if (!underRateLimit(contact)) return log(`${contact.name}: rate limit hit, skipping`);
  // If the agent asked "Does this require a response from Pranav?" and someone said no, stay quiet.
  if (contact.ask) {
    const h = history[contact.number] || [];
    const lastMe = h.map((x) => x.role).lastIndexOf('me');
    if (lastMe >= 0 && h[lastMe].text === ASK_TEXT) {
      const answers = h.slice(lastMe + 1).map((x) => x.text.replace(/^[^:]{1,40}:\s*/, '').trim().toLowerCase());
      if (answers.some((a) => /^(no|nah|nope|naa+|n)\b/.test(a))) return log(`${contact.name}: told no response needed`);
    }
  }
  let reply;
  try { reply = await generateReply(contact); } catch (e) { return log('OpenAI error:', e.message); }
  if (!reply || reply.includes('[NO_REPLY]')) {
    // One-to-one chats always get at least a 👍 reaction on their latest message.
    const key = lastTheirKey.get(contact.number);
    if (!contact.isGroup && !contact.unlisted && key) {
      try { await sock.sendMessage(jid, { react: { text: '👍', key } }); return log(`👍 → ${contact.name}`); }
      catch (e) { return log('reaction error:', e.message); }
    }
    return log(`${contact.name}: no reply needed`);
  }
  if (reply.includes('[ESCALATE]')) {
    const last = (history[contact.number] || []).slice(-1)[0]?.text || '';
    return sendToSelf(`⚠️ ${contact.name} may need you personally:\n"${last}"\n\nAgent did not reply.`);
  }
  // In roast groups, being told to go away always means: one last reply, then go quiet.
  const lastThem = [...(history[contact.number] || [])].reverse().find((x) => x.role === 'them')?.text || '';
  if (contact.roast && GO_AWAY.test(lastThem.replace(/^[^:]{1,40}:\s*/, '')) && !reply.includes('[STOP]')) reply += ' [STOP]';
  if (reply.includes('[RESOLVED]')) {
    // Your question in a takeover group got answered: close the thread and tell you.
    reply = reply.replace(/\[RESOLVED\]/g, '').trim();
    const q = state.threads[contact.number]?.question;
    delete state.threads[contact.number]; save();
    if (q) sendToSelf(`✅ ${contact.name}: your question "${q}" looks answered. Check the chat.`).catch(() => {});
    log(`${contact.name}: question answered, thread closed`);
    if (!reply) return;
  }
  if (reply.includes('[STOP]')) {
    // Roast sent: go quiet in this chat (only groups with "roast" are told to use [STOP]).
    reply = reply.replace(/\[STOP\]/g, '').trim();
    state.paused[contact.number] = Date.now() + settings.stopMinutes * 60_000; save();
    sendToSelf(`🔇 Told to back off in ${contact.name}. Agent quiet there for ${settings.stopMinutes} min. Send !resume ${contact.name} to undo.`).catch(() => {});
    log(`${contact.name}: roast + stop, paused ${settings.stopMinutes} min`);
    if (!reply) return;
  }
  if (state.mode === 'auto') return deliver(contact, jid, reply);
  const id = state.nextDraftId++;
  state.drafts[id] = { number: contact.number, name: contact.name, jid, text: reply, ts: Date.now() };
  save();
  await sendToSelf(`📝 #${id} → ${contact.name}\n${reply}\n\ny${id} send · n${id} skip · e${id} <your text>`);
}

function scheduleReply(contact, jid) {
  clearTimeout(debounceTimers.get(contact.number));
  debounceTimers.set(contact.number, setTimeout(() => {
    debounceTimers.delete(contact.number);
    handleChat(contact, jid).catch((e) => log('handleChat error:', e.message));
  }, settings.debounceSeconds * 1000));
}

// ---------- commands in your "Message yourself" chat ----------
function findContact(q) {
  q = (q || '').toLowerCase().trim();
  const all = [...contacts, ...unlisted];
  return all.find((c) => c.name.toLowerCase() === q || (digits(q) && c.number === digits(q)))
      || all.find((c) => c.name.toLowerCase().startsWith(q));
}

// Chats that are not in config.json get added the first time they message.
async function addUnlisted(num, jid, group, m) {
  let target;
  if (group) {
    let subject = 'a group chat';
    try { subject = (await sock.groupMetadata(jid)).subject || subject; } catch {}
    target = { name: subject, number: num, notes: '', style: 'neutral', isGroup: true, unlisted: true };
  } else {
    const name = (!m.key.fromMe && m.pushName) || (/^\d+$/.test(num) ? `+${num}` : 'Unknown');
    target = { name, number: num, notes: '', unlisted: true };
  }
  byNumber.set(num, target);
  unlisted.push(target);
  if (group || !m.key.fromMe) { state.names[num] = target.name; save(); }
  log(`New ${group ? 'group' : 'chat'} (not in config): ${target.name}`);
  return target;
}

// ---------- !log: read the saved messages from WhatsApp ----------
async function loggedChats() {
  const nums = Object.keys(history).filter((n) => history[n].length);
  const nameOf = (n) => byNumber.get(n)?.name || state.names[n];
  if (nums.some((n) => isJidGroup(n) && !nameOf(n))) {
    try {
      for (const g of Object.values(await sock.groupFetchAllParticipating())) if (history[g.id]) state.names[g.id] = g.subject;
      save();
    } catch (e) { log('Could not load group names:', e.message); }
  }
  return nums
    .map((n) => ({ num: n, name: nameOf(n) || (/^\d+$/.test(n) ? `+${n}` : n), last: history[n][history[n].length - 1].ts }))
    .sort((a, b) => b.last - a.last);
}

const logTime = (ts) => new Date(ts).toLocaleString('en-GB', { timeZone: 'Europe/London', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

async function showLog(arg) {
  const chats = await loggedChats();
  if (!chats.length) return sendToSelf('The log is empty.');
  if (!arg) return sendToSelf(`Chats in the log (newest first):\n${chats.map((c) => `${c.name} (${history[c.num].length})`).join('\n')}\n\nSend !log <name> to read one.`);
  // Exact name or number first, then the start of a name, then any part of it.
  const find = (q) => {
    q = q.toLowerCase().trim();
    const number = /^\+?[\d\s()-]{7,}$/.test(q) ? digits(q) : null;
    for (const test of [(c) => c.name.toLowerCase() === q || c.num === number, (c) => c.name.toLowerCase().startsWith(q), (c) => c.name.toLowerCase().includes(q)]) {
      const hits = chats.filter(test);
      if (hits.length) return hits;
    }
    return [];
  };
  let hits = find(arg), count = Infinity;
  const m = arg.match(/^(.+?)\s+(\d{1,3})$/);
  if (!hits.length && m) { hits = find(m[1]); count = Math.max(1, Number(m[2])); }
  if (!hits.length) return sendToSelf(`No log for "${arg}". Send !log for the list.`);
  if (hits.length > 1) return sendToSelf(`More than one chat matches:\n${hits.map((c) => `${c.name} (+${c.num.split('@')[0]})`).join('\n')}\nSend the full name or the number.`);
  const [chat] = hits;
  const lines = history[chat.num].slice(-count).map((h) => {
    const who = h.role === 'me' ? 'You: ' : chat.num.endsWith('@g.us') ? '' : `${chat.name}: `;
    return `${h.deleted ? '🗑️ DELETED ' : ''}[${logTime(h.ts)}] ${who}${h.text}`;
  });
  // Split long logs so that each part fits in one WhatsApp message.
  let part = `📜 ${chat.name}, last ${lines.length} message(s):`;
  for (const line of lines) {
    if (part.length + line.length > 10_000) { await sendToSelf(part); part = ''; }
    part += (part && '\n') + line;
  }
  return sendToSelf(part);
}

// Someone deleted a message for everyone: keep our copy and mark it.
function markDeleted(updates) {
  for (const { key, update } of updates) {
    if (update?.messageStubType !== WAMessageStubType.REVOKE || !key?.id) continue;
    const num = isJidGroup(key.remoteJid) ? key.remoteJid : (phoneOf(key) || jidNormalizedUser(key.remoteJid));
    const h = (history[num] || []).find((x) => x.id === key.id);
    if (h) { h.deleted = true; save(); }
  }
}

async function handleCommand(text) {
  const t = text.trim();
  let m;
  if ((m = t.match(/^([yne])(\d+)\s*([\s\S]*)$/i))) {
    const [, op, id, rest] = m;
    const d = state.drafts[id];
    if (!d) return sendToSelf(`No draft #${id}.`);
    delete state.drafts[id]; save();
    const contact = byNumber.get(d.number) || { name: d.name || d.number, number: d.number };
    if (op.toLowerCase() === 'n') return sendToSelf(`Skipped #${id}.`);
    const out = op.toLowerCase() === 'e' ? rest.trim() : d.text;
    if (!out) return sendToSelf('Empty text, nothing sent.');
    await deliver(contact, d.jid, out);
    return sendToSelf(`✅ Sent #${id} to ${contact.name}.`);
  }
  if ((m = t.match(/^!mode\s+(auto|draft)$/i))) {
    state.mode = m[1].toLowerCase(); save();
    return sendToSelf(`Mode: ${state.mode}`);
  }
  if ((m = t.match(/^!pause\s+(.+)$/i))) {
    const c = findContact(m[1]); if (!c) return sendToSelf('Contact not found.');
    state.paused[c.number] = 'forever'; save();
    return sendToSelf(`Paused ${c.name}.`);
  }
  if ((m = t.match(/^!resume\s+(.+)$/i))) {
    const c = findContact(m[1]); if (!c) return sendToSelf('Contact not found.');
    delete state.paused[c.number]; save();
    return sendToSelf(`Resumed ${c.name}.`);
  }
  if (/^!status$/i.test(t)) {
    const lines = contacts.map((c) => `${isPaused(c.number) ? '⏸' : '▶️'} ${c.isGroup ? '👥 ' : ''}${c.name}`);
    return sendToSelf(`Mode: ${state.mode}\nPending drafts: ${Object.keys(state.drafts).length}\n${lines.join('\n')}\n+ ${unlisted.length} other chat(s) seen since start (neutral tone)`);
  }
  if ((m = t.match(/^!style\s+(.+)\s+(\S+)$/i))) {
    const [, name, style] = m;
    const isGroup = findIdx(cfg.groups || [], name) >= 0;
    return sendToSelf(await runAdminTool(isGroup ? 'upsert_group' : 'upsert_contact', { name, style: style.toLowerCase() }));
  }
  if ((m = t.match(/^!notes\s+([^:]+):\s*([\s\S]*)$/i))) {
    const [, name, notes] = m;
    const isGroup = findIdx(cfg.groups || [], name) >= 0;
    return sendToSelf(await runAdminTool(isGroup ? 'upsert_group' : 'upsert_contact', { name: name.trim(), notes: notes.trim() }));
  }
  if ((m = t.match(/^!add\s+(.+?)\s+(\+?[\d\s()-]{7,})$/i))) {
    return sendToSelf(await runAdminTool('upsert_contact', { name: m[1], number: m[2].trim() }));
  }
  if ((m = t.match(/^!remove\s+(.+)$/i))) {
    const isGroup = findIdx(cfg.groups || [], m[1]) >= 0;
    return sendToSelf(await runAdminTool(isGroup ? 'remove_group' : 'remove_contact', { name: m[1] }));
  }
  if ((m = t.match(/^!group\s+(.+)\s+(ask|roast|takeover)\s+(on|off)$/i))) {
    return sendToSelf(await runAdminTool('upsert_group', { name: m[1], [m[2].toLowerCase()]: m[3].toLowerCase() === 'on' }));
  }
  if ((m = t.match(/^!set\s+(\w+)\s+(\S+)$/i))) {
    return sendToSelf(await runAdminTool('update_setting', { key: m[1], value: m[2] }));
  }
  if ((m = t.match(/^!persona\s+([\s\S]+)$/i))) {
    return sendToSelf(await runAdminTool('set_persona', { persona: m[1].trim() }));
  }
  if ((m = t.match(/^!show\s+(.+)$/i))) {
    const g = (cfg.groups || [])[findIdx(cfg.groups || [], m[1])];
    const c = (cfg.contacts || [])[findIdx(cfg.contacts || [], m[1])];
    const x = g || c;
    if (!x) return sendToSelf(`Nothing called "${m[1]}" in the config.`);
    return sendToSelf(Object.entries(x).map(([k, v]) => `${k}: ${v}`).join('\n'));
  }
  if ((m = t.match(/^!log(?:\s+([\s\S]+))?$/i))) return showLog(m[1]?.trim());
  if (/^!help$/i.test(t)) {
    return sendToSelf([
      'Or just tell me what to change in normal words.',
      'y<id> / n<id> / e<id> <text>  (drafts)',
      '!mode auto|draft',
      '!pause <name> / !resume <name>',
      '!status',
      '!show <name>',
      '!log  (list of chats) / !log <name> [how many]  (saved messages, deleted ones are marked)',
      '!style <name> <style>  (contacts: witty, nonchalant, none; groups: conversational, professional, neutral)',
      '!notes <name>: <how to talk to them>',
      '!add <name> <number>',
      '!remove <name>',
      '!group <name> ask|roast|takeover on|off',
      '!set <setting> <value>',
      '!persona <text>',
      '!restart',
    ].join('\n'));
  }
  if (/^!restart$/i.test(t)) {
    await sendToSelf('🔁 Restarting…');
    setTimeout(() => process.exit(0), 1000); // run.sh starts it again
    return;
  }
  if (t.startsWith('!')) return sendToSelf('Unknown command. Send !help.');
  return adminChat(t);
}

// ---------- editing config.json (from WhatsApp, or by hand) ----------
let lastWrittenConfig = null;
function saveConfig() {
  const row = (o) => `{ ${Object.entries(o).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')} }`;
  const { persona, contacts: cs = [], groups = [], settings: st = {}, ...rest } = cfg;
  const parts = [
    `  "persona": ${JSON.stringify(persona || '')}`,
    `  "contacts": [\n${cs.map((c) => `    ${row(c)}`).join(',\n')}\n  ]`,
    `  "groups": [\n${groups.map((g) => `    ${row(typeof g === 'string' ? { name: g } : g)}`).join(',\n')}\n  ]`,
    `  "settings": ${JSON.stringify(st, null, 2).replace(/\n/g, '\n  ')}`,
    ...Object.entries(rest).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`),
  ];
  lastWrittenConfig = `{\n${parts.join(',\n')}\n}\n`;
  fs.writeFileSync(CONFIG_PATH, lastWrittenConfig);
}

// Edits made to config.json by hand (e.g. over SSH) apply without a restart.
fs.watchFile(CONFIG_PATH, { interval: 2000 }, async () => {
  let raw, fresh;
  try { raw = fs.readFileSync(CONFIG_PATH, 'utf8'); if (raw === lastWrittenConfig) return; fresh = JSON.parse(raw); }
  catch (e) { log('config.json has an error, not reloaded:', e.message); if (selfJid) sendToSelf(`⚠️ config.json has an error, kept the old settings: ${e.message}`).catch(() => {}); return; }
  lastWrittenConfig = raw;
  for (const k of Object.keys(cfg)) delete cfg[k];
  Object.assign(cfg, fresh);
  applyConfig();
  if (sock && selfJid) await resolveGroups();
  log('config.json changed, reloaded.');
  if (selfJid) sendToSelf('🔄 config.json changed, reloaded.').catch(() => {});
});

// When the code itself is updated, restart so the new version runs (run.sh brings it back up).
const SELF_PATH = fileURLToPath(import.meta.url);
fs.watchFile(SELF_PATH, { interval: 3000 }, async () => {
  log('index.js changed, restarting…');
  try { if (selfJid) await sendToSelf('⬆️ Agent updated, restarting…'); } catch {}
  setTimeout(() => process.exit(0), 1500);
});

function findIdx(list, name) {
  const q = String(name || '').toLowerCase().trim();
  if (!q) return -1;
  let i = list.findIndex((x) => String(x.name || x).toLowerCase() === q);
  if (i < 0 && digits(q).length >= 7) i = list.findIndex((x) => digits(x.number) === digits(q));
  if (i < 0) {
    const hits = list.map((x, j) => [String(x.name || x).toLowerCase(), j]).filter(([n]) => n.startsWith(q) || n.includes(q));
    if (hits.length === 1) i = hits[0][1];
  }
  return i;
}

const DM_STYLES = ['witty', 'nonchalant', 'none'];
const GROUP_STYLES = ['conversational', 'professional', 'neutral'];
const SETTING_KEYS = ['model', 'debounceSeconds', 'handoffMinutes', 'groupMaxReplies', 'groupWindowMinutes', 'stopMinutes'];

async function commitConfig() {
  saveConfig();
  applyConfig();
  if (sock && selfJid) await resolveGroups();
}

// Every change from WhatsApp goes through here (both !commands and the AI control panel).
async function runAdminTool(name, a = {}) {
  switch (name) {
    case 'upsert_contact': {
      const list = (cfg.contacts ||= []);
      if (a.style && !DM_STYLES.includes(a.style)) return `Unknown style "${a.style}". Use: ${DM_STYLES.join(', ')}.`;
      const i = findIdx(list, a.name);
      if (i < 0) {
        if (!a.number) return `No contact called "${a.name}". I need their number to add them.`;
        const c = { name: a.name, number: a.number, notes: a.notes || '' };
        if (a.style && a.style !== 'none') c.style = a.style;
        list.push(c); await commitConfig();
        return `Added ${c.name} (${c.number}).`;
      }
      const c = list[i];
      if (a.new_name) c.name = a.new_name;
      if (a.number) c.number = a.number;
      if (a.notes !== undefined) c.notes = a.notes;
      if (a.style) { if (a.style === 'none') delete c.style; else c.style = a.style; }
      await commitConfig();
      return `Updated ${c.name}: notes "${c.notes || ''}", style ${c.style || 'none'}.`;
    }
    case 'remove_contact': {
      const i = findIdx(cfg.contacts || [], a.name);
      if (i < 0) return `No contact called "${a.name}".`;
      const [c] = cfg.contacts.splice(i, 1); await commitConfig();
      return `Removed ${c.name}. They now count as an unsaved contact.`;
    }
    case 'upsert_group': {
      const list = (cfg.groups ||= []);
      if (a.style && !GROUP_STYLES.includes(a.style)) return `Unknown group style "${a.style}". Use: ${GROUP_STYLES.join(', ')}.`;
      let i = findIdx(list, a.name);
      if (i < 0) { list.push({ name: a.name, style: 'conversational', notes: '' }); i = list.length - 1; }
      if (typeof list[i] === 'string') list[i] = { name: list[i], notes: '' };
      const g = list[i];
      for (const k of ['style', 'notes']) if (a[k] !== undefined) g[k] = a[k];
      for (const k of ['ask', 'roast', 'takeover']) if (a[k] !== undefined) { if (a[k]) g[k] = true; else delete g[k]; }
      await commitConfig();
      const found = contacts.some((c) => c.isGroup && c.name.trim().toLowerCase() === g.name.trim().toLowerCase());
      const flags = ['ask', 'roast', 'takeover'].filter((k) => g[k]).join(', ') || 'none';
      return `Group "${g.name}": style ${g.style}, flags ${flags}, notes "${g.notes || ''}".${found ? '' : ' ⚠️ No WhatsApp group with exactly that name was found, check the spelling.'}`;
    }
    case 'remove_group': {
      const i = findIdx(cfg.groups || [], a.name);
      if (i < 0) return `No group called "${a.name}".`;
      const [g] = cfg.groups.splice(i, 1); await commitConfig();
      return `Removed group "${g.name || g}". It now counts as an unsaved group (only @Pranav gets a reply).`;
    }
    case 'update_setting': {
      if (!SETTING_KEYS.includes(a.key)) return `Unknown setting "${a.key}". Settings: ${SETTING_KEYS.join(', ')}.`;
      const v = a.key === 'model' ? String(a.value) : Number(a.value);
      if (a.key !== 'model' && !Number.isFinite(v)) return `${a.key} needs a number.`;
      (cfg.settings ||= {})[a.key] = v; await commitConfig();
      return `${a.key} is now ${v}.`;
    }
    case 'set_persona':
      cfg.persona = a.persona; await commitConfig();
      return 'Updated the main persona.';
    case 'set_mode':
      if (!['auto', 'draft'].includes(a.mode)) return 'Mode must be auto or draft.';
      state.mode = a.mode; save();
      return `Mode: ${state.mode}`;
    case 'pause_chat': {
      const c = findContact(a.name); if (!c) return `No chat called "${a.name}".`;
      state.paused[c.number] = a.minutes ? Date.now() + a.minutes * 60_000 : 'forever'; save();
      return `Paused ${c.name}${a.minutes ? ` for ${a.minutes} min` : ''}.`;
    }
    case 'resume_chat': {
      const c = findContact(a.name); if (!c) return `No chat called "${a.name}".`;
      delete state.paused[c.number]; save();
      return `Resumed ${c.name}.`;
    }
    default:
      return `Unknown action ${name}.`;
  }
}

const fn = (name, description, properties, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const ADMIN_TOOLS = [
  fn('upsert_contact', 'Change a saved contact (DMs), or add one. Only include the fields you want to change.', {
    name: { type: 'string', description: 'Existing contact name (or new name when adding)' },
    new_name: { type: 'string' },
    number: { type: 'string', description: 'Phone number with country code. Required when adding.' },
    notes: { type: 'string', description: 'Full instructions for how to talk to them. Replaces the old notes, so include anything that should stay.' },
    style: { type: 'string', enum: DM_STYLES },
  }, ['name']),
  fn('remove_contact', 'Remove a saved contact.', { name: { type: 'string' } }, ['name']),
  fn('upsert_group', 'Change a group chat, or add one (the name must match the WhatsApp group name). Only include the fields you want to change.', {
    name: { type: 'string' },
    style: { type: 'string', enum: GROUP_STYLES },
    notes: { type: 'string', description: 'Full instructions for this group. Replaces the old notes.' },
    ask: { type: 'boolean' }, roast: { type: 'boolean' }, takeover: { type: 'boolean' },
  }, ['name']),
  fn('remove_group', 'Stop treating a group as saved.', { name: { type: 'string' } }, ['name']),
  fn('update_setting', 'Change a timing or model setting.', { key: { type: 'string', enum: SETTING_KEYS }, value: { type: ['string', 'number'] } }, ['key', 'value']),
  fn('set_persona', 'Replace the main persona that applies to every chat.', { persona: { type: 'string' } }, ['persona']),
  fn('set_mode', 'auto = sends replies by itself, draft = Pranav approves each reply.', { mode: { type: 'string', enum: ['auto', 'draft'] } }, ['mode']),
  fn('pause_chat', 'Stop replying in a chat, for some minutes or until resumed.', { name: { type: 'string' }, minutes: { type: 'number' } }, ['name']),
  fn('resume_chat', 'Start replying in a paused chat again.', { name: { type: 'string' } }, ['name']),
];

const adminHistory = [];   // short memory so follow-ups like "make him witty too" work
async function adminChat(text) {
  const paused = Object.keys(state.paused).filter(isPaused).map((n) => byNumber.get(n)?.name || n);
  const system = [
    'You are the control panel for Pranav\'s WhatsApp auto-reply agent. Pranav talks to you in his "Message yourself" chat, in normal words. Use the tools to make the changes he asks for, then confirm in one or two short casual lines what you changed.',
    'How the agent works:',
    '- persona: main instructions for every chat.',
    '- Saved contacts (DMs) always get a reply (a 👍 reaction at minimum). notes = how to talk to that person. style: witty = playful banter; nonchalant = one or two lowercase words like "yh", "idk", "tuff"; none = just follow the notes.',
    '- Unsaved DMs get a neutral friendly tone and the agent decides whether a reply is needed.',
    '- Group chats only get a reply when someone tags @Pranav. Group style: conversational, professional or neutral. Flags: roast = roasts people who mess with him and goes quiet for stopMinutes when told to go away; takeover = also replies when someone directly replies to one of his messages; ask = asks "Does this require a response from Pranav?" when unsure.',
    '- Settings: debounceSeconds (wait before replying), handoffMinutes (quiet time after Pranav types in a chat), groupMaxReplies per groupWindowMinutes, stopMinutes, model.',
    'Rules:',
    '- When he describes how the agent should talk to someone, write clear instructions into their notes (keep what is still relevant from the old notes) and set a style if one fits.',
    '- Use the exact names from the config. If it is unclear who he means, or a new contact has no number, ask him instead of guessing.',
    '- If he asks how something is set up, answer from the config without changing anything.',
    '- If the message is not about the agent at all (a note to himself, a link, a reminder, a photo), output exactly [NO_REPLY] and call no tools.',
    '- No markdown. Keep it short.',
    `Current mode: ${state.mode}. Paused chats: ${paused.join(', ') || 'none'}.`,
    `Current config.json: ${JSON.stringify(cfg)}`,
  ].join('\n');
  const msgs = [{ role: 'system', content: system }, ...adminHistory, { role: 'user', content: text }];
  let reply = '';
  for (let round = 0; round < 6; round++) {
    const res = await openai.chat.completions.create({ model: settings.model, max_completion_tokens: 600, messages: msgs, tools: ADMIN_TOOLS });
    const msg = res.choices[0].message;
    msgs.push(msg);
    if (!msg.tool_calls?.length) { reply = (msg.content || '').trim(); break; }
    for (const tc of msg.tool_calls) {
      let out;
      try { out = await runAdminTool(tc.function.name, JSON.parse(tc.function.arguments || '{}')); }
      catch (e) { out = `Error: ${e.message}`; }
      log(`Control panel: ${tc.function.name} → ${out}`);
      msgs.push({ role: 'tool', tool_call_id: tc.id, content: out });
    }
  }
  if (!reply || reply.includes('[NO_REPLY]')) return;
  adminHistory.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
  if (adminHistory.length > 12) adminHistory.splice(0, adminHistory.length - 12);
  return sendToSelf(reply);
}

// ---------- WhatsApp connection ----------
async function resolveGroups() {
  if (!groupConfigs.length) return;
  let all;
  try { all = Object.values(await sock.groupFetchAllParticipating()); }
  catch (e) { return log('Could not load groups:', e.message); }
  for (const g of groupConfigs) {
    const want = String(g.name || '').trim().toLowerCase();
    const found = all.find((x) => String(x.subject || '').trim().toLowerCase() === want);
    if (!found) { log(`Group "${g.name}" not found, skipped`); continue; }
    const existing = byNumber.get(found.id);
    if (existing && !existing.unlisted) continue;
    if (existing) unlisted.splice(unlisted.indexOf(existing), 1); // seen before config loaded: replace it
    const target ={ name: found.subject, number: found.id, notes: g.notes || '', style: g.style || 'professional', ask: !!g.ask, roast: !!g.roast, takeover: !!g.takeover, isGroup: true };
    contacts.push(target);
    byNumber.set(found.id, target);
    log(`Watching group "${found.subject}"`);
  }
}

// If WA_PHONE is set in .env, link with an 8-character pairing code instead of a QR code.
const pairNumber = digits(process.env.WA_PHONE);

async function start() {
  const { state: auth, saveCreds } = await useMultiFileAuthState(path.join(DATA_DIR, 'auth'));
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({ version, auth, logger: pino({ level: 'silent' }), markOnlineOnConnect: false, syncFullHistory: false });
  sock.ev.on('creds.update', saveCreds);
  let pairingRequested = false;

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr && pairNumber) {
      if (!pairingRequested) {
        pairingRequested = true;
        sock.requestPairingCode(pairNumber)
          .then((code) => console.log(`\nPairing code: ${code}\nOn your phone: WhatsApp → Settings → Linked devices → Link a device → "Link with phone number instead", then type this code.\n`))
          .catch((e) => { pairingRequested = false; log('Pairing code error:', e.message); });
      }
    } else if (qr) { console.log('\nScan in WhatsApp → Settings → Linked devices → Link a device:\n'); qrcode.generate(qr, { small: true }); }
    if (connection === 'open') {
      selfJid = jidNormalizedUser(sock.user.id);
      selfLid = sock.user.lid ? jidNormalizedUser(sock.user.lid) : null;
      resolveGroups().finally(() => {
        log(`Connected as ${selfJid}. Mode: ${state.mode}. Watching ${contacts.length} chat(s).`);
        sendToSelf(`🤖 Agent online (${state.mode} mode). Send !help for commands.`).catch(() => {});
      });
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log('Logged out. Delete data/auth and run again to re-link.');
        process.exit(1);
      }
      log(`Connection closed (${code}). Reconnecting in 5 s…`);
      setTimeout(start, 5000);
    }
  });

  sock.ev.on('messages.update', (updates) => {
    try { markDeleted(updates); } catch (e) { log('delete event error:', e.message); }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return; // ignore history sync
    for (const m of messages) {
      try {
        const jid = m.key.remoteJid;
        if (!jid || isJidBroadcast(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid)) continue;
        if (m.key.id && sentByBot.has(m.key.id)) continue;
        let text = extractText(m);
        if (!text) continue;

        if (isSelfChat(jid)) { if (m.key.fromMe) await handleCommand(text); continue; }

        // Groups are keyed by the group ID, DMs by phone number. Chats not in config.json get a neutral tone.
        const group = isJidGroup(jid);
        const num = group ? jid : (phoneOf(m.key) || jidNormalizedUser(jid));
        if (!num) continue;
        const contact = byNumber.get(num) || await addUnlisted(num, jid, group, m);
        const rawText = text;
        const mentioned = group && !m.key.fromMe && mentionsMe(m, rawText);
        const quoted = group && !m.key.fromMe ? quotedMine(m) : null;
        if (group && !m.key.fromMe) text = `${m.pushName || 'Someone'}: ${text}${quoted ? ` (replying to Pranav: "${quoted}")` : ''}`;

        if (m.key.fromMe) {
          pushHistory(num, 'me', text, m.key.id);
          clearTimeout(debounceTimers.get(num));
          // You typed in this chat yourself: step back.
          state.paused[num] = Date.now() + settings.handoffMinutes * 60_000; save();
          log(`You replied to ${contact.name}; agent paused ${settings.handoffMinutes} min.`);
          continue;
        }

        log(`← ${contact.name}: ${text}`);
        pushHistory(num, 'them', text, m.key.id);
        lastTheirKey.set(num, m.key);
        // Groups only get a reply on an @Pranav mention; team A AEE ("takeover") also on a direct reply to your message.
        if (group && !mentioned && !(contact.takeover && quoted)) continue;
        lastTrigger.set(num, { mentioned, quoted: !!quoted });
        scheduleReply(contact, jid);
      } catch (e) { log('message error:', e.message); }
    }
  });
}

start().catch((e) => { console.error(e); process.exit(1); });
