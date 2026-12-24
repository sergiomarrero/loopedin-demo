/// <reference types="vite/client" />
import '../styles/tokens.css';
import '../styles/landing.css';

// SMS-first entry: the member door advertises the number people can text to
// start without the app. It comes from VITE_SMS_NUMBER at build time (E.164,
// e.g. +18885551234); when unset the line stays hidden — a placeholder number
// must never ship live. The door is itself an <a>, so the number is a span
// with its own handler rather than a nested link (which is invalid HTML).
// Only the number itself is the sms: target — the rest of the sentence stays
// part of the door, so a click on it still enters /member (an sms: navigation
// is a dead end on desktop). role=link + tabindex keep it reachable by keyboard.
const SMS_NUMBER = String(import.meta.env.VITE_SMS_NUMBER || '').trim();

function smsDisplay(e164: string): string {
  const d = e164.replace(/\D/g, '');
  const n = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
  if (n.length !== 10) return e164;
  return `(${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}`;
}

const line = document.querySelector<HTMLElement>('[data-sms-line]');
const num = line?.querySelector<HTMLElement>('.sms-number');
if (SMS_NUMBER && line && num) {
  num.textContent = smsDisplay(SMS_NUMBER);
  num.setAttribute('aria-label', `Text JOIN to ${smsDisplay(SMS_NUMBER)}`);
  line.hidden = false;
  // `?&body=` is the one form both iOS and Android open prefilled in Messages.
  const openMessages = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    window.location.href = `sms:${SMS_NUMBER}?&body=${encodeURIComponent('JOIN')}`;
  };
  num.addEventListener('click', openMessages);
  num.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') openMessages(e);
  });
}
