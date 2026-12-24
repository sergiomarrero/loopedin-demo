import { Router } from 'express';
import crypto from 'node:crypto';
import { prisma } from '../db.js';
import { Prisma } from '@prisma/client';
import { signToken, requireMember } from '../auth.js';
import { preferredChannel, sendMessage } from '../messaging/router.js';
import { templates } from '../messaging/templates.js';
import { normalizePhone } from '../lib/phone.js';
import { tokenBucket } from '../lib/ratelimit.js';
import { asyncHandler } from '../lib/async.js';

export const memberRouter = Router();

// Input ceilings. Generous for real answers, tight enough that one client
// can't balloon a row (profile is stored as a JSON string column).
const MAX_ANSWER_CHARS = 2000;
const MAX_PROFILE_JSON_BYTES = 8 * 1024;

const isUniqueViolation = (e: unknown): e is Prisma.PrismaClientKnownRequestError =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

// Profile/qualifiedFor are stored as JSON strings and read back by the app as
// objects (profile.income, qualifiedFor[tag]) — a string or array would parse
// fine and then break every check downstream, so insist on a plain object.
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const ANSWER_MODES = new Set(['text', 'voice']);

// Serialize a member (+ answers) into the shape the respondent app expects.
async function serializeMember(memberId: string) {
  const m = await prisma.member.findUnique({
    where: { id: memberId },
    include: { answers: { orderBy: { createdAt: 'desc' } } },
  });
  if (!m) return null;
  const answered: Record<string, boolean> = {};
  const history = m.answers.map((a) => {
    answered[a.questionId] = true;
    return { qid: a.questionId, cents: a.cents, mode: a.mode, ts: a.createdAt.getTime() };
  });
  return {
    id: m.id,
    email: m.email,
    phone: m.phone,
    claimed: true,
    cents: m.cents,
    pendingCents: m.pendingCents,
    streak: m.streak,
    profile: JSON.parse(m.profile),
    qualifiedFor: JSON.parse(m.qualifiedFor),
    answered,
    history,
    hasAnsweredOnce: history.length > 0,
  };
}

// Register / claim identity (email + phone). Upserts by email. The phone is
// normalized to E.164 so a member who later texts us from that number lands
// on this same row (phone is the messaging layer's join key).
memberRouter.post('/register', asyncHandler(async (req, res, next) => {
  const { email, phone } = req.body || {};
  if (!email || typeof email !== 'string' || email.length > 254) return res.status(400).json({ error: 'email required' });
  let normalizedPhone: string | null = null;
  if (phone !== undefined && phone !== null && String(phone).trim() !== '') {
    normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) return res.status(400).json({ error: 'valid phone required (10-digit US or +country code)' });
  }
  const key = email.toLowerCase().trim();
  try {
    const member = await prisma.member.upsert({
      where: { email: key },
      create: { email: key, phone: normalizedPhone },
      update: { phone: normalizedPhone ?? undefined },
    });
    const token = signToken({ kind: 'member', id: member.id });
    res.json({ token, member: await serializeMember(member.id) });
  } catch (e) {
    // Phone (or, in a race, email) already belongs to another member. Say so
    // plainly instead of a 500 — the app offers the code-login path instead.
    if (isUniqueViolation(e)) {
      return res.status(409).json({ error: 'That phone number is already linked to another account. Log in with a code sent to your phone instead.' });
    }
    next(e);
  }
}));

// ── Phone + one-time-code login (for members who signed up over messaging) ──
// The OTP is stored on the phone's ConversationState (hashed) with a 10-minute
// expiry; the code is delivered over the member's preferred channel.
//
// Abuse limits: each OTP request costs us an SMS, so requests are capped per
// phone (stops SMS-pumping a victim's number) and per IP (stops one client
// spraying many numbers). Verify is capped per phone on top of the 5-try
// lockout so a code can't be brute-forced across many lockout windows.

const hashOtp = (code: string) => crypto.createHash('sha256').update(code).digest('hex');

const otpRequestPerPhone = tokenBucket({ capacity: 3, windowMs: 10 * 60 * 1000 });
const otpRequestPerIp = tokenBucket({ capacity: 20, windowMs: 60 * 60 * 1000 });
const otpVerifyPerPhone = tokenBucket({ capacity: 10, windowMs: 10 * 60 * 1000 });

function tooMany(res: import('express').Response, retryAfterSec: number) {
  res.set('Retry-After', String(retryAfterSec));
  return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
}

memberRouter.post('/otp/request', asyncHandler(async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'valid phone required' });
  const ipWait = otpRequestPerIp.take(req.ip || 'unknown');
  if (ipWait !== null) return tooMany(res, ipWait);
  const phoneWait = otpRequestPerPhone.take(phone);
  if (phoneWait !== null) return tooMany(res, phoneWait);
  const member = await prisma.member.findUnique({ where: { phone } });
  // Do not reveal whether a phone exists — always claim success.
  if (member) {
    const code = String(crypto.randomInt(100000, 1000000));
    const st = await prisma.conversationState.upsert({
      where: { phone },
      create: { phone, memberId: member.id },
      update: {},
    });
    const ctx = (() => { try { return JSON.parse(st.context || '{}'); } catch { return {}; } })();
    ctx.otp = { hash: hashOtp(code), exp: Date.now() + 10 * 60 * 1000, tries: 0 };
    await prisma.conversationState.update({ where: { phone }, data: { context: JSON.stringify(ctx) } });
    await sendMessage(phone, await preferredChannel(phone), templates.otp(code));
  }
  res.json({ ok: true });
}));

memberRouter.post('/otp/verify', asyncHandler(async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const code = String(req.body?.code || '').trim();
  if (!phone || !/^\d{6}$/.test(code)) return res.status(400).json({ error: 'phone and 6-digit code required' });
  const wait = otpVerifyPerPhone.take(phone);
  if (wait !== null) return tooMany(res, wait);
  const st = await prisma.conversationState.findUnique({ where: { phone } });
  const ctx = (() => { try { return JSON.parse(st?.context || '{}'); } catch { return {}; } })();
  const otp = ctx.otp;
  const fail = () => res.status(401).json({ error: 'invalid or expired code' });
  if (!st || !otp?.hash || Date.now() > otp.exp || (otp.tries || 0) >= 5) return fail();
  if (hashOtp(code) !== otp.hash) {
    ctx.otp.tries = (otp.tries || 0) + 1;
    await prisma.conversationState.update({ where: { phone }, data: { context: JSON.stringify(ctx) } });
    return fail();
  }
  delete ctx.otp; // single use
  await prisma.conversationState.update({ where: { phone }, data: { context: JSON.stringify(ctx) } });
  const member = await prisma.member.findUnique({ where: { phone } });
  if (!member) return fail();
  const token = signToken({ kind: 'member', id: member.id });
  res.json({ token, member: await serializeMember(member.id) });
}));

memberRouter.get('/me', requireMember, asyncHandler(async (req, res) => {
  const data = await serializeMember(req.principal!.id);
  if (!data) return res.status(404).json({ error: 'not found' });
  res.json(data);
}));

// The member feed — live questions tagged for a feed.
memberRouter.get('/questions', requireMember, asyncHandler(async (_req, res) => {
  const qs = await prisma.question.findMany({
    where: { status: 'live', feed: { not: null } },
    orderBy: { createdAt: 'asc' },
  });
  res.json(
    qs.map((q) => ({
      id: q.id,
      text: q.text,
      buyer: q.buyer,
      buyerType: q.buyerType,
      mode: q.mode,
      cents: q.cents,
      trial: q.trial,
      feed: q.feed,
      qualifier: q.qualifier ? JSON.parse(q.qualifier) : null,
    })),
  );
}));

// Record an answer, credit the reward, advance the question's collected count.
memberRouter.post('/answers', requireMember, asyncHandler(async (req, res) => {
  const memberId = req.principal!.id;
  const { questionId, text, mode, attrs } = req.body || {};
  if (!questionId || typeof questionId !== 'string') return res.status(400).json({ error: 'questionId required' });
  if (text !== undefined && text !== null && typeof text !== 'string') return res.status(400).json({ error: 'text must be a string' });
  if (typeof text === 'string' && text.length > MAX_ANSWER_CHARS) {
    return res.status(400).json({ error: `answer too long (max ${MAX_ANSWER_CHARS} characters)` });
  }
  // Shape-check before anything touches the DB: these land in string columns
  // and a wrong type would otherwise surface as a Prisma error mid-transaction.
  if (mode !== undefined && mode !== null && !(typeof mode === 'string' && ANSWER_MODES.has(mode))) {
    return res.status(400).json({ error: "mode must be 'text' or 'voice'" });
  }
  if (attrs !== undefined && attrs !== null && !Array.isArray(attrs)) {
    return res.status(400).json({ error: 'attrs must be an array' });
  }

  const q = await prisma.question.findUnique({ where: { id: questionId } });
  if (!q) return res.status(404).json({ error: 'question not found' });

  const existing = await prisma.answer.findUnique({
    where: { questionId_memberId: { questionId, memberId } },
  });
  if (existing) return res.status(409).json({ error: 'already answered' });

  const reward = q.cents || q.points || 0;

  const [answer] = await prisma.$transaction([
    prisma.answer.create({
      data: {
        questionId,
        memberId,
        text: text ?? null,
        mode: mode || q.mode,
        cents: reward,
        attrs: JSON.stringify(attrs || []),
      },
    }),
    prisma.question.update({
      where: { id: questionId },
      data: { collected: { increment: 1 } },
    }),
    prisma.member.update({
      where: { id: memberId },
      data: { cents: { increment: reward }, pendingCents: { increment: reward } },
    }),
  ]);

  res.json({ answer: { id: answer.id, cents: reward }, member: await serializeMember(memberId) });
}));

// Persist profile + qualified tags.
memberRouter.patch('/profile', requireMember, asyncHandler(async (req, res) => {
  const { profile, qualifiedFor, streak } = req.body || {};
  const data: any = {};
  if (profile !== undefined) {
    if (profile !== null && !isPlainObject(profile)) return res.status(400).json({ error: 'profile must be an object' });
    const json = JSON.stringify(profile ?? {});
    if (Buffer.byteLength(json) > MAX_PROFILE_JSON_BYTES) return res.status(400).json({ error: 'profile too large (max 8kb)' });
    data.profile = json;
  }
  if (qualifiedFor !== undefined) {
    if (qualifiedFor !== null && !isPlainObject(qualifiedFor)) return res.status(400).json({ error: 'qualifiedFor must be an object' });
    const json = JSON.stringify(qualifiedFor ?? {});
    if (Buffer.byteLength(json) > MAX_PROFILE_JSON_BYTES) return res.status(400).json({ error: 'qualifiedFor too large (max 8kb)' });
    data.qualifiedFor = json;
  }
  if (typeof streak === 'number') data.streak = streak;
  await prisma.member.update({ where: { id: req.principal!.id }, data });
  res.json(await serializeMember(req.principal!.id));
}));
