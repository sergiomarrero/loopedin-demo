// Messaging router — glue between webhook, engine, and adapters. Owns
// MessageLog writes (the compliance/consent record) and outbound delivery.

import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { handleInbound } from './engine.js';
import { normalizePhone } from '../lib/phone.js';
import { smsAdapter } from './adapters/sms.js';
import { whatsappAdapter } from './adapters/whatsapp.js';
import type { Channel, ChannelAdapter, InboundMessage, OutboundMessage } from './types.js';

const ADAPTERS: ChannelAdapter[] = [whatsappAdapter, smsAdapter]; // whatsapp first: prefix disambiguates

export function adapterFor(channel: Channel): ChannelAdapter {
  return channel === 'whatsapp' ? whatsappAdapter : smsAdapter;
}

// Normalize a raw Twilio webhook body into an InboundMessage via whichever
// adapter recognizes it.
export function parseInbound(params: Record<string, string>): InboundMessage | null {
  for (const a of ADAPTERS) {
    const m = a.parseInbound(params);
    if (m) return m;
  }
  return null;
}

// Twilio's inbound body ceiling (10 concatenated SMS segments). Anything past
// it is noise or abuse; truncating keeps MessageLog rows and engine parsing
// bounded without rejecting the webhook.
const MAX_INBOUND_BODY = 1600;

// Resolve the member a phone belongs to so every MessageLog row carries a
// memberId — the export/delete-on-request runbook keys on it. The state row is
// the usual answer; the Member.phone fallback covers an app-registered member's
// FIRST text, which is logged before the engine links their state (both are
// unique, indexed lookups).
async function memberIdForPhone(phone: string): Promise<string | null> {
  const st = await prisma.conversationState.findUnique({ where: { phone }, select: { memberId: true } });
  if (st?.memberId) return st.memberId;
  const m = await prisma.member.findUnique({ where: { phone }, select: { id: true } });
  return m?.id ?? null;
}

// For logs: never the number itself (Render logs live outside the DB's RLS and
// retention story), just enough shape to debug a bad adapter.
const describeSender = (raw: unknown) => {
  const s = String(raw ?? '');
  return `len=${s.length} plus=${s.startsWith('+') || s.startsWith('whatsapp:+')} tail=${s.slice(-2).replace(/\D/g, '*')}`;
};

type LogEntry = {
  phone: string; channel: Channel; direction: 'inbound' | 'outbound'; body: string;
  mediaUrl?: string | null; questionId?: string | null; templateKey?: string | null;
  twilioSid?: string | null; status?: string | null;
};

// Write one MessageLog row. Returns 'duplicate' when the provider SID was
// already logged (MessageLog.twilioSid is unique) — Twilio retries webhooks
// on timeout, and that unique constraint is the idempotency key. Any other
// failure is logged but never blocks the conversation.
async function log(entry: LogEntry): Promise<'created' | 'duplicate' | 'failed'> {
  try {
    await prisma.messageLog.create({
      data: {
        memberId: await memberIdForPhone(entry.phone),
        channel: entry.channel,
        direction: entry.direction,
        body: entry.body,
        mediaUrl: entry.mediaUrl ?? null,
        questionId: entry.questionId ?? null,
        templateKey: entry.templateKey ?? null,
        twilioSid: entry.twilioSid ?? null,
        status: entry.status ?? null,
      },
    });
    return 'created';
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return 'duplicate';
    console.error('messagelog write failed', e);
    return 'failed';
  }
}

// Send one outbound message to a phone over a channel, logging it. When the
// adapter isn't configured (local dev / simulator), the message is logged with
// status 'skipped' and still returned to the caller.
export async function sendMessage(phone: string, channel: Channel, msg: OutboundMessage): Promise<void> {
  const adapter = adapterFor(channel);
  if (!adapter.enabled()) {
    await log({ phone, channel, direction: 'outbound', body: msg.body, mediaUrl: msg.mediaUrl, questionId: msg.questionId, templateKey: msg.templateKey, status: 'skipped' });
    return;
  }
  const result = await adapter.send(phone, msg);
  await log({
    phone, channel, direction: 'outbound', body: msg.body,
    mediaUrl: msg.mediaUrl, questionId: msg.questionId, templateKey: msg.templateKey,
    twilioSid: result.providerSid ?? null,
    status: result.ok ? 'queued' : 'failed',
  });
  if (!result.ok) console.error(`outbound ${channel} to ${phone} failed:`, result.error);
}

// Preferred channel for a phone: whatever they last messaged us on, upgraded
// to WhatsApp when known + enabled (brief §9.6).
export async function preferredChannel(phone: string): Promise<Channel> {
  const st = await prisma.conversationState.findUnique({ where: { phone } });
  if (st?.channel === 'whatsapp' && whatsappAdapter.enabled()) return 'whatsapp';
  return 'sms';
}

// Full inbound pipeline: log → engine → send replies. Returns the replies so
// the dev simulator can display them. The inbound log write happens FIRST so
// a retried webhook (same MessageSid) is detected before the engine runs —
// otherwise a retry would double-record an answer or double-advance a flow.
export async function processInbound(raw: InboundMessage): Promise<OutboundMessage[]> {
  // Defensive: Twilio always sends E.164, but the simulator and any future
  // adapter might not. An un-normalizable sender can't be a member — drop it.
  const from = normalizePhone(raw.from);
  if (!from) {
    console.error('inbound dropped: un-normalizable sender', describeSender(raw.from));
    return [];
  }
  const inbound: InboundMessage = { ...raw, from, body: (raw.body || '').slice(0, MAX_INBOUND_BODY) };

  const logged = await log({
    phone: inbound.from, channel: inbound.channel, direction: 'inbound',
    body: inbound.body, mediaUrl: inbound.mediaUrl, twilioSid: inbound.providerSid, status: 'received',
  });
  if (logged === 'duplicate') return []; // webhook retry — already handled

  const caps = adapterFor(inbound.channel).capabilities;
  let replies: OutboundMessage[] = [];
  try {
    replies = await handleInbound(inbound, caps);
  } catch (e) {
    console.error('engine error', e);
    return [];
  }
  for (const msg of replies) {
    await sendMessage(inbound.from, inbound.channel, msg);
  }
  return replies;
}
