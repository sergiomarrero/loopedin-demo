// Scheduler — unsolicited outbound: question fan-out on admin approval and the
// daily profile drip. Hard rules (brief §5.2, §8):
//   • max MESSAGING_DAILY_CAP unsolicited outbound per member per day (default 1)
//   • never message an opted-out number
//   • respect targeting, answered state, and qualifier requirements
//
// "Unsolicited" sends are tagged with a ':push' templateKey suffix so the cap
// query can tell them apart from replies inside an active conversation.
//
// Shape, for scale: reachable numbers are walked in pages of PAGE_SIZE; each
// page costs a fixed handful of queries (states, today's push counts via ONE
// groupBy, members via ONE findMany) instead of 2–3 per member, then sends run
// with bounded concurrency and a pacing delay so a 5,000-member fan-out
// neither serializes into hours nor bursts past Twilio toll-free throughput.

import { prisma } from '../db.js';
import { templates } from './templates.js';
import { adapterFor, preferredChannel, sendMessage } from './router.js';
import { isProfileQualified, loadLiveQuestions, loadMemberForEligibility, nextDripField, nextQuestionFor } from './engine.js';
import { mapPooled } from '../lib/pool.js';
import type { OutboundMessage } from './types.js';

const DAILY_CAP = () => Math.max(1, Number(process.env.MESSAGING_DAILY_CAP || 1));
// Twilio toll-free numbers sustain ~3 msg/s; 5 workers × 100ms pacing lands
// under that with headroom for the REST round-trip. Tune per sender type.
const SEND_CONCURRENCY = () => Math.max(1, Number(process.env.MESSAGING_SEND_CONCURRENCY || 5));
const SEND_DELAY_MS = () => Math.max(0, Number(process.env.MESSAGING_SEND_DELAY_MS || 100));
const PAGE_SIZE = 500;

function startOfToday(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

// Today's unsolicited-send count for a whole page of members in one query.
// Members with zero sends are simply absent from the map.
async function unsolicitedCountsToday(memberIds: string[]): Promise<Map<string, number>> {
  if (!memberIds.length) return new Map();
  const rows = await prisma.messageLog.groupBy({
    by: ['memberId'],
    where: {
      memberId: { in: memberIds },
      direction: 'outbound',
      createdAt: { gte: startOfToday() },
      templateKey: { endsWith: ':push' },
    },
    _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.memberId as string, r._count._all]));
}

function asPush(msg: OutboundMessage): OutboundMessage {
  return { ...msg, templateKey: `${msg.templateKey}:push` };
}

type ReachableState = Awaited<ReturnType<typeof reachablePage>>[number];

// One page of members reachable over messaging: phone-verified, not opted
// out, idle (never interrupt an active flow with a push). Keyset-paged on id
// so a run over thousands of rows never holds them all in memory. Paged with
// an explicit `id > last` rather than Prisma's cursor+skip: processing flips a
// row's flow away from 'idle', and cursor+skip would then skip a live row at
// every page boundary.
async function reachablePage(afterId: string | null) {
  return prisma.conversationState.findMany({
    where: { optedOut: false, memberId: { not: null }, flow: 'idle', ...(afterId ? { id: { gt: afterId } } : {}) },
    orderBy: { id: 'asc' },
    take: PAGE_SIZE,
  });
}

// Walk every reachable member page by page. `perPage` receives only the
// members still under today's cap, plus their preloaded Member rows, and
// returns how many it sent. Cap semantics are unchanged: a member who has
// already had DAILY_CAP pushes today is skipped.
async function forEachUnderCap(
  perPage: (states: ReachableState[], members: Map<string, Awaited<ReturnType<typeof loadMemberForEligibility>>[number]>) => Promise<number>,
): Promise<number> {
  let sent = 0;
  let afterId: string | null = null;
  for (;;) {
    const page: ReachableState[] = await reachablePage(afterId);
    if (!page.length) break;
    afterId = page[page.length - 1].id;

    const ids = page.map((s) => s.memberId!);
    const counts = await unsolicitedCountsToday(ids);
    const underCap = page.filter((s) => (counts.get(s.memberId!) ?? 0) < DAILY_CAP());
    if (!underCap.length) continue;

    const members = new Map(
      (await loadMemberForEligibility({ id: { in: underCap.map((s) => s.memberId!) } })).map((m) => [m.id, m]),
    );
    sent += await perPage(underCap, members);
    if (page.length < PAGE_SIZE) break;
  }
  return sent;
}

// One run at a time, process-wide. Both runners read "today's push count" per
// page and then send, so a fan-out landing mid-drip could hand one member two
// unsolicited pushes inside the same minute. Chaining every run onto the
// previous one's promise keeps the cap check serialized; the queue also means
// a tick that arrives mid-run is skipped rather than stacked (see the ticker).
// Per process only — before scaling to multiple instances this needs a
// cross-instance lock (pg_advisory_lock), documented in docs/supabase-backend.md.
let runChain: Promise<unknown> = Promise.resolve();
let runsInFlight = 0;
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  runsInFlight++;
  const run = runChain.then(async () => {
    try { return await fn(); } finally { runsInFlight--; } // settle the counter before callers see the result
  });
  runChain = run.catch(() => undefined); // a failed run must not poison the chain for the next one
  return run;
}
export const schedulerBusy = () => runsInFlight > 0;

// Fan an approved question out to eligible members. Called fire-and-forget
// from the admin approve route.
export function fanOutQuestion(questionId: string): Promise<{ sent: number }> {
  return serialized(() => fanOutQuestionNow(questionId));
}
async function fanOutQuestionNow(questionId: string): Promise<{ sent: number }> {
  const q = await prisma.question.findUnique({ where: { id: questionId } });
  if (!q || q.status !== 'live' || !q.feed) return { sent: 0 };
  const questions = await loadLiveQuestions(); // once per run, shared by every member's eligibility walk
  const review = q.review ? JSON.parse(q.review) : null;

  const sent = await forEachUnderCap(async (states, members) => {
    let n = 0;
    await mapPooled(states, async (st) => {
      const member = members.get(st.memberId!);
      if (!member) return;

      // Reuse the engine's eligibility walk, but only push THIS question — if
      // the member's next-best question is a different one, the drip/inbound
      // path will get to it.
      const next = await nextQuestionFor(member.id, {}, { member, questions });
      if (!next || next.q.id !== q.id) return;

      const channel = await preferredChannel(st.phone);
      const caps = adapterFor(channel).capabilities;

      if (next.needsQualifier) {
        await prisma.conversationState.update({
          where: { phone: st.phone },
          data: { flow: 'qualifier', step: null, context: JSON.stringify({ qid: q.id, tag: next.qualifier.tag, label: next.qualifier.label }) },
        });
        await sendMessage(st.phone, channel, asPush(templates.qualifier(next.qualifier.label)));
      } else if (review?.media?.length && !caps.media) {
        await sendMessage(st.phone, channel, asPush({ ...templates.reviewDeepLink(q), questionId: q.id }));
      } else if (review?.reactions?.length) {
        await prisma.conversationState.update({
          where: { phone: st.phone },
          data: { flow: 'answering', step: 'reaction', context: JSON.stringify({ qid: q.id, reactions: review.reactions }) },
        });
        await sendMessage(st.phone, channel, asPush({ ...templates.reviewQuestion(q, review.reactions), questionId: q.id }));
      } else {
        await prisma.conversationState.update({
          where: { phone: st.phone },
          data: { flow: 'answering', step: null, context: JSON.stringify({ qid: q.id }) },
        });
        await sendMessage(st.phone, channel, asPush({ ...templates.question(q), questionId: q.id }));
      }
      n++;
    }, { concurrency: SEND_CONCURRENCY(), delayMs: SEND_DELAY_MS() });
    return n;
  });
  return { sent };
}

// Daily profile drip: one profile question per idle member under the cap.
export function runProfileDrip(): Promise<{ sent: number }> {
  return serialized(runProfileDripNow);
}
async function runProfileDripNow(): Promise<{ sent: number }> {
  const sent = await forEachUnderCap(async (states, members) => {
    let n = 0;
    await mapPooled(states, async (st) => {
      const member = members.get(st.memberId!);
      if (!member) return;
      const profile = JSON.parse(member.profile || '{}');
      if (isProfileQualified(profile)) {
        // Core fields done — keep dripping the long tail at most once/day too.
      }
      let skipped: Record<string, boolean> = {};
      try { skipped = JSON.parse(st.context || '{}').dripSkipped || {}; } catch { /* ignore */ }
      const field = nextDripField(profile, skipped);
      if (!field) return;

      const channel = await preferredChannel(st.phone);
      await prisma.conversationState.update({
        where: { phone: st.phone },
        data: { flow: 'profile_drip', step: null, context: JSON.stringify({ dripSkipped: skipped, profileField: field.key }) },
      });
      await sendMessage(st.phone, channel, asPush(templates.profileQuestion(field.prompt, field.options, field.multi)));
      n++;
    }, { concurrency: SEND_CONCURRENCY(), delayMs: SEND_DELAY_MS() });
    return n;
  });
  return { sent };
}

// Hourly tick — cheap: the daily cap makes repeat runs no-ops. A tick is
// skipped while any run (drip or fan-out) is still going — a large drip can
// outlast an hour on a slow day — so ticks never pile up behind each other.
export function startScheduler(): () => void {
  const everyMs = 60 * 60 * 1000;
  const timer = setInterval(() => {
    if (schedulerBusy()) {
      console.warn('profile drip tick skipped: previous run still in flight');
      return;
    }
    runProfileDrip().catch((e) => console.error('profile drip failed', e));
  }, everyMs);
  timer.unref?.();
  console.log('messaging scheduler started (hourly drip tick)');
  return () => clearInterval(timer);
}
