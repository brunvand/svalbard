/*
 * chat.js
 *
 * The engine. No model, no API, no GPU. Just a loop that pretends to think,
 * then types out something Alex wrote earlier. You're welcome to keep reading.
 */

import {
  OWNER, LOOK_ORDER, LOOKS, MODELS, greetings, FUN_PROMPTS, FIRST_SUGGESTION, NEXT_QUESTIONS, TOUR, SOURCES, THINKING_VERBS,
  OPENERS, SYCOPHANT_OPENERS, ATTACH_JOKES, FORM_PLACEHOLDERS, MINI_ANSWERS, SEARCHED_INTENTS, TOPICS, REASONING,
  ANSWERS, MISS_LEADS, REPEAT_LEADS, DID_YOU_MEAN, FLOW, LIMIT_NOTICE, NETWORK_ERROR, MODEL_QUIRKS
} from './content.js';
import { understand, remember, newMemory } from './brain.js';
import { startSky } from './sky.js';

/* ---------- Settings ---------- */

const QUESTION_LIMIT = 10;        // Free plan. Generous, by industry standards.
const SPAM_WINDOW_MS = 15000;     // Four messages in this window counts as spam.
const SPAM_BURST = 4;
const LONG_CHAT = 20;             // Messages sent before the "context window" gives up.
const NETWORK_ERROR_RATE = 0.08;  // Reliability: 92%. Better than some real ones.
const PROMPT_ROTATION_MS = 6000;
const IDLE_MS = 60000;            // Orbit keeps a straight face for a minute. Then the fake prompts drift in.

/* ---------- Elements ---------- */

const $ = id => document.getElementById(id);

const root = document.documentElement;
const app = $('app');
const thread = $('thread');
const messages = $('messages');
const prompt = $('prompt');
const sendButton = $('send');
const useButton = $('use');
const menu = $('model-menu');

/* ---------- Small helpers ---------- */

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

const pick = list => list[Math.floor(Math.random() * list.length)];
const between = ([min, max]) => min + Math.random() * (max - min);
const shuffle = list => list.map(v => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
const sleep = ms => new Promise(resolve => setTimeout(resolve, reducedMotion ? 0 : ms));
const currentLook = () => root.dataset.look;
const clockTime = date => date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const formatSeconds = s => (s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);
const scrollToEnd = () => { thread.scrollTop = thread.scrollHeight; };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function copyToClipboard(text, onCopied) {
  try {
    navigator.clipboard.writeText(text).then(onCopied, () => {});
  } catch {
    // Clipboard unavailable. The visitor still has Ctrl+C, and opposable thumbs.
  }
}

/* ---------- Reading the visitor's message ---------- */

let memory = newMemory();
const read = text => understand(text, memory);
const isQuestion = text => /\?\s*$/.test(text);
const isCancel = text => /^(cancel|stop|never ?mind|forget it)\b/i.test(text.trim());
const stripMarkup = text => text.replace(/[*`]/g, '').trim();

function findContact(text) {
  const email = text.match(/[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/i);
  if (email) return email[0];
  const phone = text.match(/\+?\d[\d\s().-]{5,}\d/);
  return phone && phone[0].replace(/\D/g, '').length >= 7 ? phone[0].trim() : null;
}

function findName(text) {
  const name = text
    .replace(/^(hi|hello|hey)[,!.\s]*/i, '')
    .replace(/^(my name is|my name's|i am|i'm|im|it's|this is|call me)\s+/i, '')
    .replace(/[.!]+$/, '');
  return stripMarkup(name).slice(0, 60) || 'A visitor';
}

/* ---------- A very small markdown ----------
 * Supports ### headings, - lists, **bold**, *italic* and ```fenced``` blocks.
 * Just enough to look like a chatbot that loves formatting. */

const parseInline = line => line
  .split(/(\*\*[^*]+\*\*|\*[^*]+\*)/)
  .filter(Boolean)
  .map(part => {
    if (part.startsWith('**')) return { tag: 'strong', text: part.slice(2, -2) };
    if (part.startsWith('*')) return { tag: 'em', text: part.slice(1, -1) };
    return { tag: 'span', text: part };
  });

function parseProse(markdown) {
  return markdown.split(/\n\n+/).filter(chunk => chunk.trim()).flatMap(chunk => {
    const blocks = [];
    const add = (tag, row) => {
      const last = blocks[blocks.length - 1];
      if (tag !== 'h3' && last && last.tag === tag) last.rows.push(row);
      else blocks.push({ tag, rows: [row] });
    };
    for (const line of chunk.split('\n')) {
      if (line.startsWith('### ')) add('h3', parseInline(line.slice(4)));
      else if (line.startsWith('- ')) add('ul', parseInline(line.slice(2)));
      else add('p', parseInline(line));
    }
    return blocks;
  });
}

function parseMarkdown(markdown) {
  const parts = markdown.split(/```(\w*)\n([\s\S]*?)\n```/);
  const blocks = [];
  for (let i = 0; i < parts.length; i += 3) {
    blocks.push(...parseProse(parts[i]));
    if (i + 2 < parts.length) blocks.push({ tag: 'code', label: parts[i + 1] || 'text', text: parts[i + 2] });
  }
  return blocks;
}

/* ---------- Rendering a reply, word by word ---------- */

function codeBlock(label, text) {
  const wrapper = element('div', 'code');
  const head = element('div', 'code-head');
  const copy = element('button', null, 'Copy');
  const pre = element('pre');
  const code = element('code');

  copy.type = 'button';
  copy.addEventListener('click', () => copyToClipboard(text, () => {
    copy.textContent = 'Copied';
    setTimeout(() => { copy.textContent = 'Copy'; }, 1400);
  }));

  head.append(element('span', null, label), copy);
  pre.append(code);
  wrapper.append(head, pre);
  return { wrapper, code };
}

// The "streaming". Each word waits a few milliseconds so it feels expensive.
async function typeOut(container, markdown, delay) {
  for (const block of parseMarkdown(markdown)) {
    if (block.tag === 'code') {
      const { wrapper, code } = codeBlock(block.label, block.text);
      container.append(wrapper);
      for (const [i, line] of block.text.split('\n').entries()) {
        code.textContent += (i ? '\n' : '') + line;
        scrollToEnd();
        await sleep(40);
      }
      continue;
    }

    const blockNode = element(block.tag);
    container.append(blockNode);
    for (const [i, row] of block.rows.entries()) {
      let host = blockNode;
      if (block.tag === 'ul') host = blockNode.appendChild(element('li'));
      else if (i > 0) blockNode.append(element('br'));

      for (const part of row) {
        const node = host.appendChild(element(part.tag));
        for (const word of part.text.split(/(\s+)/)) {
          node.textContent += word;
          if (word.trim()) {
            scrollToEnd();
            await sleep(between(delay));
          }
        }
      }
    }
  }
}

const ICONS = {
  copy: '<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="9.5" height="9.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M13 7V5.5a2 2 0 0 0-2-2H5.5a2 2 0 0 0-2 2V11a2 2 0 0 0 2 2H7" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
  check: '<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><path d="m4.5 10.5 3.5 3.5 7.5-8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  thumbUp: '<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><path d="M6.5 9v7.5H4a.5.5 0 0 1-.5-.5V9.5A.5.5 0 0 1 4 9zm0 0 3-5.5c1.3 0 2 .9 1.7 2.2L10.8 8h4.4a1.6 1.6 0 0 1 1.6 1.9l-1 5.3a1.6 1.6 0 0 1-1.6 1.3H6.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  thumbDown: '<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" style="transform:rotate(180deg)"><path d="M6.5 9v7.5H4a.5.5 0 0 1-.5-.5V9.5A.5.5 0 0 1 4 9zm0 0 3-5.5c1.3 0 2 .9 1.7 2.2L10.8 8h4.4a1.6 1.6 0 0 1 1.6 1.9l-1 5.3a1.6 1.6 0 0 1-1.6 1.3H6.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  regenerate: '<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><path d="M16 10a6 6 0 1 1-1.8-4.3M16 3.5v3.3h-3.3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  memory: '<svg width="14" height="14" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 16.5h3.2L16 7.7a2.3 2.3 0 0 0-3.2-3.2L4 13.3z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>'
};

// Thumbs up and down go nowhere. Your feedback has been noted, by you.
function actionBar(message) {
  const bar = element('div', 'actions');
  const button = (icon, label, onClick) => {
    const b = element('button', 'icon-button');
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = ICONS[icon];
    b.addEventListener('click', () => onClick(b));
    bar.append(b);
    return b;
  };
  const toggle = (b, other) => {
    b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
    other.setAttribute('aria-pressed', 'false');
  };

  button('copy', 'Copy', b => copyToClipboard(message.querySelector('.body').innerText, () => {
    b.innerHTML = ICONS.check;
    setTimeout(() => { b.innerHTML = ICONS.copy; }, 1400);
  }));
  const up = button('thumbUp', 'Good response', b => toggle(b, down));
  const down = button('thumbDown', 'Bad response', b => toggle(b, up));
  button('regenerate', 'Regenerate', () => { if (!busy) respond(message.produce, message); });
  return bar;
}

function thinkingIndicator(look, label) {
  const indicator = element('div', 'thinking');
  if (look === 'orbit') {
    indicator.append(element('span', 'plotting', label || 'Plotting a course'));
  } else if (look === 'crab') {
    indicator.append(element('span', 'crab', '🦀'), element('span', 'verb', label || pick(THINKING_VERBS)));
  } else {
    indicator.append(element('span', 'dot'));
    if (label) indicator.append(element('span', 'shimmer', label));
  }
  return indicator;
}

/* ---------- Replying ----------
 * A reply is a "produce" function of the current look, so Regenerate can simply run it again.
 * It returns markdown, or { markdown, note, reasoning, sources, button, error }. */

let busy = false;
let messageCount = 0;   // Messages the visitor has sent in this chat.
let botAsked = false;   // The last reply ended with a question, so the jokes step aside.

// A reply "asks" when its last paragraph has a question in it:
// "Want to leave Alex a message? I can help you write it! ✍️" counts.
const endsWithQuestion = markdown => markdown.trim().split(/\n\n+/).pop().includes('?');

async function respond(produce, existing = null) {
  busy = true;
  botAsked = false;
  syncComposer();

  const look = currentLook();
  const settings = LOOKS[look];
  const message = existing || messages.appendChild(element('div'));
  message.className = 'bot-message';
  message.dataset.look = look;
  message.produce = produce;
  message.textContent = '';

  const indicator = message.appendChild(thinkingIndicator(look, produce.thinkingLabel?.(look)));
  scrollToEnd();

  const custom = typeof produce.thinkingTime === 'function' ? produce.thinkingTime(look) : produce.thinkingTime;
  const thinkingTime = custom
    || (look === 'knot' && selectedModel.knot === 'Aldebaran 5 Thinking' ? [1800, 3000] : settings.thinkingTime);
  const [output] = await Promise.all([produce(look, message), sleep(between(thinkingTime))]);
  const reply = typeof output === 'string' ? { markdown: output } : output;
  indicator.remove();

  if (reply.error) {
    const { text, action } = NETWORK_ERROR[look];
    const box = message.appendChild(element('div', 'error'));
    const retry = element('button', null, action);
    retry.type = 'button';
    retry.addEventListener('click', () => {
      if (busy) return;
      message.retried = true;
      respond(message.produce, message);
    });
    box.append(element('span', null, text), retry);
  } else {
    renderReply(message, reply, settings);
    await typeOut(message.querySelector('.body'), reply.markdown, settings.typingDelay);
    renderAfterwords(message, reply);
    botAsked = endsWithQuestion(reply.markdown);
  }

  scrollToEnd();
  busy = false;
  syncComposer();
}

function renderReply(message, { note, reasoning }) {
  if (note) {
    const line = message.appendChild(element('div', 'memory-note'));
    line.innerHTML = ICONS.memory;
    line.append(note);
  }

  if (reasoning) {
    const duration = formatSeconds(reasoning.seconds);
    const toggle = message.appendChild(element('button', 'reasoning-toggle', `Thought for ${duration} ›`));
    const text = message.appendChild(element('p', 'reasoning', reasoning.text));
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    text.hidden = true;
    toggle.addEventListener('click', () => {
      text.hidden = !text.hidden;
      toggle.setAttribute('aria-expanded', String(!text.hidden));
      toggle.textContent = `Thought for ${duration} ${text.hidden ? '›' : '⌄'}`;
    });
  }

  message.append(element('div', 'body'));
}

function renderAfterwords(message, { sources, button, buttons = button ? [button] : [] }) {
  if (sources) {
    const row = message.appendChild(element('div', 'sources'));
    row.append(element('span', 'sources-label', 'Sources'), ...sources.map(s => element('span', null, s)));
  }
  for (const { label, onClick } of buttons) {
    const b = message.appendChild(element('button', 'pill-button', label));
    b.type = 'button';
    b.addEventListener('click', onClick);
  }
  message.append(actionBar(message));
  message.classList.add('is-done');
}

/* ---------- Choosing what to say ---------- */

function answer(ids, question, withOpener = true, lead = '') {
  const [first] = ids;
  const searched = ids.some(id => SEARCHED_INTENTS.includes(id));

  const produce = async (look, message) => {
    const wording = () => lead + ids.map(id => variant(ANSWERS[id][look] || ANSWERS[id].orbit, message, `${look}:${id}`)).join('\n\n');

    // Orbit just answers. No network drama, no free plan, no "great question".
    if (look === 'orbit') return first === 'contact' ? FLOW.askName.orbit() : wording();
    if (ANSWERS[first].plain) return wording();

    const model = selectedModel[look];
    const repliesSoFar = messages.querySelectorAll('.bot-message.is-done').length;
    if (!message.retried && repliesSoFar > 1 && Math.random() < NETWORK_ERROR_RATE) return { error: true };

    // Contact always works. Even the cheap models know where the money is.
    const dumbedDown = (look === 'knot' && limited.knot) || model === 'Lame 5';
    if (first !== 'contact' && dumbedDown) return pick(MINI_ANSWERS[look]);

    let markdown = first === 'contact' ? FLOW.askName[look]() : wording();
    const separator = /^[#-]/.test(markdown) ? '\n\n' : ' ';
    if (look === 'knot' && model === 'Aldebaran 4o') {
      markdown = pick(SYCOPHANT_OPENERS) + separator + markdown;
    } else if (withOpener && ANSWERS[first].opener) {
      markdown = pick(OPENERS[look][question ? 'question' : 'statement']) + separator + markdown;
    }

    const quirk = MODEL_QUIRKS[model];
    if (quirk) markdown = (quirk.prefix || '') + markdown + (quirk.suffix || '');

    const deepThinker = look === 'knot' && model === 'Aldebaran 5 Thinking';
    const reasoning = TOPICS[first] && (deepThinker || Math.random() < 0.5)
      ? { seconds: Math.round(deepThinker ? 60 + Math.random() * 340 : 12 + Math.random() * 85), text: REASONING[look](TOPICS[first]) }
      : null;
    const sources = searched ? shuffle(SOURCES).slice(0, 3) : null;

    return { markdown, reasoning, sources };
  };

  if (searched) {
    produce.thinkingLabel = look => ({ knot: 'Searching 3 sources…', crab: 'Searching the web…' })[look];
    produce.thinkingTime = look => (look === 'orbit' ? null : [1400, 2200]);
  }
  return respond(produce);
}

// Another version of the same answer, never the same one twice in a row.
// Answers with several wordings use each one before repeating any, even across messages:
// ask again and you get it said differently, like a person would. "Surprise me" works through
// every fun fact before the first one comes back.
const unusedWordings = new Map();
const lastWording = new Map();

function variant(options, message, key = null) {
  if (!key) {
    let index = Math.floor(Math.random() * options.length);
    if (options.length > 1 && index === message.lastIndex) index = (index + 1) % options.length;
    message.lastIndex = index;
    return options[index];
  }
  let unused = unusedWordings.get(key);
  // A fresh round never opens with the wording that closed the last one.
  if (!unused?.length) unused = options.map((_, i) => i).filter(i => options.length < 2 || i !== lastWording.get(key));
  const index = unused.splice(Math.floor(Math.random() * unused.length), 1)[0];
  unusedWordings.set(key, unused);
  lastWording.set(key, index);
  message.lastIndex = index;
  return options[index];
}

function say(step, extras) {
  const snapshot = { ...form };
  return respond(async look => {
    const markdown = FLOW[step][look](snapshot);
    return extras ? { markdown, ...extras(look) } : markdown;
  });
}

/* ---------- Usage limits ----------
 * Ten questions, or four in a row too fast, and you're on the free tier's free tier.
 * "Upgrade now" resets everything. If you read this far, you've earned it anyway. */

const questionsAsked = { knot: 0, crab: 0 };
const limited = { knot: false, crab: false };
const resetsAt = { knot: '', crab: '' };
let recentSends = [];
let lastMessage = '';
let repeats = 0;
let spamming = false;
let chatIsFull = false;

function hitLimit(look) {
  limited[look] = true;
  recentSends = [];
  repeats = 0;

  const reset = new Date();
  if (look === 'knot') reset.setMinutes(reset.getMinutes() + 197);
  else reset.setHours(reset.getHours() + 5, 0, 0, 0);
  resetsAt[look] = clockTime(reset);

  syncLimits();
}

function syncLimits() {
  const look = currentLook();
  $('limit-banner').hidden = !limited[look];
  $('limit-text').textContent = LIMIT_NOTICE[look]?.(resetsAt[look]) ?? '';
  $('model-name').textContent = limited.knot ? 'Aldebaran 5 mini' : selectedModel.knot;
  $('model-inline-name').textContent = selectedModel.crab;
  syncComposer();
}

let funPrompt = pick(FUN_PROMPTS);

/* ---------- Orbit's suggestion ----------
 * One question always waits in the input. Send it as it is, press Tab, or tap Use.
 * After a minute without typing, the fake prompts take over the placeholder. */

let suggestion = FIRST_SUGGESTION;
let drifting = false;
let lastActivity = Date.now();
const asked = new Set();

const offered = () => (drifting ? funPrompt : suggestion);
const canUseSuggestion = () => currentLook() === 'orbit' && !form.step && !busy && !prompt.value && !prompt.disabled;

function nextSuggestion(intent) {
  const preferred = NEXT_QUESTIONS[intent] || (ANSWERS[intent]?.fact && NEXT_QUESTIONS.fact);
  // Small talk and shrugs change nothing: the question that was waiting keeps waiting.
  if (!preferred) return asked.has(suggestion) ? nextOnTour() : suggestion;
  if (preferred === 'Surprise me' || !asked.has(preferred)) return preferred;
  return nextOnTour();
}

function nextOnTour() {
  const stop = TOUR.find(([question, answer]) => !asked.has(question) && !memory.told[answer]);
  return stop ? stop[0] : 'Surprise me';
}

// Whatever is on display goes in, fake prompt included. What you see is what you get.
function useSuggestion() {
  if (!canUseSuggestion()) return;
  prompt.value = offered();
  drifting = false;
  autoGrow();
  syncComposer();
  prompt.focus();
  prompt.setSelectionRange(prompt.value.length, prompt.value.length);
}

// Any sign of life restarts the one-minute countdown. A fake prompt already on display stays put
// until the visitor types, sends or takes it: it would be rude to swap it mid-click.
const markActive = () => { lastActivity = Date.now(); };

function syncComposer() {
  const look = currentLook();
  const outOfMessages = look === 'crab' && limited.crab;
  const locked = outOfMessages || chatIsFull;
  const orbit = look === 'orbit';

  prompt.disabled = locked;
  if (chatIsFull) prompt.placeholder = 'Start a new chat to continue';
  else if (outOfMessages) prompt.placeholder = `Out of free messages until ${resetsAt.crab}`;
  else if (form.step) prompt.placeholder = FORM_PLACEHOLDERS[form.step];
  else if (orbit) prompt.placeholder = offered();
  else if (botAsked) prompt.placeholder = LOOKS[look].replyPlaceholder;
  else prompt.placeholder = funPrompt;

  document.querySelectorAll('#suggestions button').forEach(b => { b.disabled = locked; });
  useButton.hidden = !canUseSuggestion();
  // In orbit an empty input still has something to send: the suggestion.
  const hasText = Boolean(prompt.value.trim()) || (orbit && !form.step);
  sendButton.disabled = locked || busy || !hasText;
}

// Fake prompts step aside while the assistant is waiting for a real answer.
const funPromptsPaused = () => Boolean(form.step) || botAsked;

// Clicking the empty input adopts the fake prompt on display, ready to send or edit.
// Nobody wants to type "Draw me a cat" when it's already right there.
function adoptFunPrompt() {
  if (currentLook() === 'orbit' || prompt.value || prompt.disabled || funPromptsPaused()) return;
  prompt.value = funPrompt;
  autoGrow();
  syncComposer();
  prompt.setSelectionRange(prompt.value.length, prompt.value.length);
}

let toastTimer = null;
let lastJoke = '';

function showAttachJoke() {
  const toast = $('toast');
  const joke = pick(ATTACH_JOKES[currentLook()].filter(j => j !== lastJoke));
  lastJoke = joke;
  toast.textContent = joke;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 2800);
}

function rotateFunPrompt() {
  if (currentLook() === 'orbit') {
    const idle = Date.now() - lastActivity >= IDLE_MS;
    if (!idle || prompt.value || form.step || busy) return;
    drifting = true;
  } else if (prompt.value || prompt.disabled || funPromptsPaused()) {
    return;
  }
  funPrompt = pick(FUN_PROMPTS.filter(p => p !== funPrompt));
  syncComposer();
}

function upgrade() {
  if (busy) return;
  const look = currentLook();
  limited[look] = false;
  questionsAsked[look] = 0;
  recentSends = [];
  repeats = 0;
  syncLimits();
  app.classList.remove('is-empty');
  respond(async l => FLOW.upgrade[l]());
}

async function compressChat() {
  chatIsFull = true;
  messages.append(element('div', 'system-note', 'This chat is getting long'));
  scrollToEnd();

  const produce = async look => ({
    markdown: FLOW.compressionFailed[look](),
    button: { label: 'Start new chat', onClick: newChat }
  });
  produce.thinkingLabel = look => (look === 'knot' ? 'Compressing chat…' : 'Compacting our conversation so we can keep chatting…');
  produce.thinkingTime = [2600, 3400];
  await respond(produce);
}

/* ---------- Conversation ---------- */

const suggestionTexts = [...document.querySelectorAll('#suggestions button')].map(b => b.textContent);
const emptyForm = () => ({ step: null, name: '', message: '', contact: '', followUps: 0 });
let form = emptyForm();
let offer = null;
let unanswered = '';

async function finishForm() {
  form.step = null;
  form.followUps = 0;
  // Orbit doesn't do the follow-up bit. It has some dignity.
  offer = currentLook() === 'orbit' ? null : 'followUp';
  await say('recap');
  suggestion = nextSuggestion('recap');
  syncComposer();
}

function route(text) {
  const question = isQuestion(text);

  if (form.step && isCancel(text)) {
    form.step = null;
    return say('cancel');
  }
  // Clicking a suggestion (or asking a real question) mid-form abandons the form.
  if (form.step && (suggestionTexts.includes(text) || (form.step === 'name' && question && read(text).known))) {
    form.step = null;
  }

  switch (form.step) {
    case 'name':
      form.name = findName(text);
      if (form.message) {
        form.step = 'contact';
        return say('askContactForQuestion');
      }
      form.step = 'message';
      return say('askMessage', look => (look === 'knot' ? { note: 'Memory updated' } : {}));

    case 'message':
      form.message = stripMarkup(text.replace(/```/g, '')) || '(no message)';
      if (form.contact) return finishForm();
      form.step = 'contact';
      return say('askContact');

    case 'contact': {
      const contact = findContact(text);
      if (contact) {
        form.contact = stripMarkup(contact);
        return finishForm();
      }
      const understood = read(text);
      if (understood.known && understood.ids[0] !== 'contact') {
        form.step = null;
        return reply(understood, question);
      }
      return say('invalidContact');
    }
  }

  const contact = findContact(text);
  if (contact) {
    form = { ...emptyForm(), step: 'name', contact: stripMarkup(contact) };
    return say('askNameSpotted');
  }

  if (/^\/misses\b/i.test(text)) return showMisses(/clear/i.test(text));

  const understood = read(text);
  const [intent] = understood.ids;
  if ((!understood.known && intent !== 'nomore') || understood.guessed) noteMiss(text);
  if (understood.options) return didYouMean(understood.options);
  if (intent === 'yes' && offer === 'followUp' && currentLook() !== 'orbit') {
    form.followUps++;
    if (form.followUps >= 3) {
      offer = null;
      return say('lastFollowUp', look => ({ button: { label: look === 'knot' ? 'Reset chat' : 'Start over', onClick: newChat } }));
    }
    return say('followUp');
  }
  if (intent === 'yes' && offer) return reply({ ids: [offer], message: unanswered }, question, false);

  // A question we couldn't answer can still reach Alex: say yes, and it becomes the message.
  unanswered = intent === 'fallback' ? `Your website couldn't answer this one: ${stripMarkup(text)}` : '';
  return reply(understood, question);
}

/* ---------- The notebook ----------
 * Questions the assistant couldn't answer, kept in this browser only. Type /misses to read them,
 * /misses clear to empty it. That's how it gets smarter: Alex reads the list, then writes the answers. */

const MISSES_KEY = 'svalbard-misses';

function readMisses() {
  try {
    return JSON.parse(localStorage.getItem(MISSES_KEY)) || [];
  } catch {
    return [];
  }
}

function noteMiss(text) {
  try {
    const misses = readMisses().filter(miss => miss !== text);
    localStorage.setItem(MISSES_KEY, JSON.stringify([...misses, text.slice(0, 200)].slice(-200)));
  } catch {
    // No storage, no notebook. The assistant will simply stay this smart.
  }
}

function showMisses(clear) {
  const misses = readMisses();
  if (clear) {
    try { localStorage.removeItem(MISSES_KEY); } catch { /* Nothing to forget. */ }
    return respond(async () => 'Notebook emptied.');
  }
  return respond(async () => (misses.length
    ? `Questions I couldn't answer in this browser:\n\n\`\`\`misses\n${misses.join('\n')}\n\`\`\``
    : "Nothing in the notebook. Either I'm very good, or nobody asked anything hard."));
}

// Two readings of one message, or one shaky one: ask instead of assuming. Each button asks the tidy version.
async function didYouMean(options) {
  await respond(async () => ({
    markdown: pick(DID_YOU_MEAN),
    buttons: options.map(({ question }) => ({ label: question, onClick: () => ask(question) }))
  }));
  if (currentLook() === 'orbit') {
    suggestion = options[0].question;
    syncComposer();
  }
}

async function reply({ ids, lead = '', miss = false, message = '' }, question, withOpener = true) {
  const look = currentLook();
  const intent = ids[0];
  const latest = ids[ids.length - 1];
  offer = ANSWERS[intent].offer?.[look] || null;
  if (intent === 'contact') form = { ...emptyForm(), step: 'name', message };

  // Orbit owns up when it has nothing new to say. The parodies repeat themselves with a straight face.
  // With a second wording available it just says it differently, no "as I said".
  const repeated = look === 'orbit' && ids.length === 1 && memory.told[intent] && ANSWERS[intent].orbit.length < 2
    && (SEARCHED_INTENTS.includes(intent) || ANSWERS[intent].plain);
  if (miss) lead = pick(MISS_LEADS);
  else if (repeated && !lead) lead = pick(REPEAT_LEADS);

  await answer(ids, question, withOpener, lead);
  remember(memory, ids);
  if (look === 'orbit' && intent !== 'contact' && latest !== 'nomore') {
    suggestion = nextSuggestion(latest);
    syncComposer();
  }

  // Orbit has no free plan to run out of.
  const counts = look !== 'orbit' && intent !== 'contact' && !limited[look];
  if (counts && (++questionsAsked[look] >= QUESTION_LIMIT || spamming)) hitLimit(look);
}

function trackSpam(text) {
  const now = Date.now();
  recentSends = recentSends.filter(time => now - time < SPAM_WINDOW_MS);
  recentSends.push(now);
  repeats = text.toLowerCase() === lastMessage ? repeats + 1 : 0;
  lastMessage = text.toLowerCase();
  spamming = recentSends.length >= SPAM_BURST || repeats >= 2;
}

async function ask(text) {
  text = text.trim();
  if (!text || busy || prompt.disabled) return;

  trackSpam(text);
  markActive();
  drifting = false;
  asked.add(text);
  prompt.value = '';
  autoGrow();
  app.classList.remove('is-empty');
  $('chat-title').textContent = `Getting to know ${OWNER}`;
  $('chat-title').classList.toggle('is-visible', currentLook() === 'crab');

  messages.append(element('div', 'user-message', text));
  messageCount++;

  await route(text);
  if (currentLook() !== 'orbit' && !form.step && !chatIsFull && messageCount >= LONG_CHAT) await compressChat();
}

// Enter or the send button. An empty input in orbit sends whatever is on offer.
function submit() {
  const typed = prompt.value.trim();
  if (typed) return ask(typed);
  if (canUseSuggestion()) return ask(offered());
}

function newChat() {
  if (busy) return;
  messages.textContent = '';
  app.classList.add('is-empty');
  $('chat-title').classList.remove('is-visible');
  form = emptyForm();
  offer = null;
  messageCount = 0;
  botAsked = false;
  chatIsFull = false;
  suggestion = FIRST_SUGGESTION;
  drifting = false;
  memory = newMemory();
  unanswered = '';
  asked.clear();
  markActive();
  syncComposer();
  if (!prompt.disabled) prompt.focus();
}

/* ---------- Model pickers ---------- */

const selectedModel = { knot: 'Aldebaran 5', crab: 'Epic 7' };
let menuAnchor = null;

function closeMenu() {
  menu.hidden = true;
  menuAnchor?.setAttribute('aria-expanded', 'false');
  menuAnchor = null;
}

function openMenu(anchor, look) {
  if (menuAnchor === anchor) return closeMenu();
  closeMenu();

  menu.textContent = '';
  for (const [name, blurb] of MODELS[look]) {
    const selected = selectedModel[look] === name;
    const item = element('button');
    item.type = 'button';
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', String(selected));
    item.append(element('span', 'name', name), element('span', 'check', selected ? '✓' : ''), element('span', 'blurb', blurb));
    item.addEventListener('click', () => {
      selectedModel[look] = name;
      closeMenu();
      syncLimits();
    });
    menu.append(item);
  }

  const box = anchor.getBoundingClientRect();
  const position = look === 'knot'
    ? { left: `${Math.max(8, box.left)}px`, top: `${box.bottom + 6}px`, right: 'auto', bottom: 'auto' }
    : { right: `${Math.max(8, innerWidth - box.right)}px`, bottom: `${innerHeight - box.top + 8}px`, left: 'auto', top: 'auto' };
  Object.assign(menu.style, position);

  menu.hidden = false;
  menuAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  menu.querySelector('[aria-checked="true"]').focus();
}

/* ---------- Switching looks ----------
 * Orbit is night by default, day if the visitor asks, and keeps that choice for the visit.
 * The parodies ignore it and follow the visitor's system setting, as the real ones do. */

let orbitTheme = 'dark';

const THEME_ICONS = {
  sun: '<svg width="15" height="15" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="3.6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10 1.8v2.4M10 15.8v2.4M1.8 10h2.4M15.8 10h2.4M4.2 4.2l1.7 1.7M14.1 14.1l1.7 1.7M4.2 15.8l1.7-1.7M14.1 5.9l1.7-1.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  moon: '<svg width="15" height="15" viewBox="0 0 20 20" aria-hidden="true"><path d="M16.5 12.3A7 7 0 0 1 7.7 3.5a7 7 0 1 0 8.8 8.8Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>'
};

function syncTheme() {
  if (currentLook() !== 'orbit') {
    delete root.dataset.theme;
    return;
  }
  const day = orbitTheme === 'light';
  const label = day ? 'Switch to night' : 'Switch to day';
  root.dataset.theme = orbitTheme;
  $('theme-toggle').innerHTML = day ? THEME_ICONS.moon : THEME_ICONS.sun;
  $('theme-toggle').title = label;
  $('theme-toggle').setAttribute('aria-label', label);
}

function setLook(look) {
  const previous = currentLook();
  const settings = LOOKS[look];

  root.dataset.look = look;
  closeMenu();
  syncTheme();
  $('greeting').textContent = pick(greetings(look));
  $('disclaimer').textContent = settings.disclaimer || '';
  $('model-picker').style.visibility = look === 'knot' ? 'visible' : 'hidden';
  $('chat-title').classList.toggle('is-visible', look === 'crab' && !app.classList.contains('is-empty'));

  if (settings.other) {
    const other = LOOKS[settings.other];
    $('look-switch-emoji').textContent = other.emoji;
    $('look-switch').setAttribute('aria-label', `Switch to ${other.label}`);
    $('look-switch').title = `Switch to ${other.label} ${other.emoji}`;
  }

  // The footer always offers the two looks you're not in.
  LOOK_ORDER.filter(l => l !== look).forEach((l, i) => {
    const option = $(`look-option-${i + 1}`);
    option.dataset.look = l;
    option.textContent = LOOKS[l].switchLabel;
  });

  if (previous !== look) {
    offer = null;
    drifting = false;
    if (!app.classList.contains('is-empty')) {
      messages.append(element('div', 'system-note', settings.switchedNote));
      scrollToEnd();
    }
  }
  syncLimits();

  try {
    history.replaceState(null, '', look === 'orbit' ? location.pathname + location.search : `#${look}`);
  } catch {
    // Some hosts won't let us touch the URL. The crab doesn't mind.
  }
}

/* ---------- Wiring ---------- */

function autoGrow() {
  prompt.style.height = 'auto';
  prompt.style.height = `${prompt.scrollHeight}px`;
}

prompt.addEventListener('click', adoptFunPrompt);
$('attach').addEventListener('click', showAttachJoke);
useButton.addEventListener('click', useSuggestion);

prompt.addEventListener('input', () => {
  markActive();
  drifting = false;
  autoGrow();
  syncComposer();
});

prompt.addEventListener('keydown', event => {
  markActive();
  if (event.key === 'Tab' && !event.shiftKey && canUseSuggestion()) {
    event.preventDefault();
    useSuggestion();
  } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    submit();
  }
});
document.addEventListener('pointerdown', markActive);

$('composer').addEventListener('submit', event => {
  event.preventDefault();
  submit();
});

document.querySelectorAll('#suggestions button').forEach(b => b.addEventListener('click', () => ask(b.textContent)));
$('look-switch').addEventListener('click', () => {
  const other = LOOKS[currentLook()].other;
  if (other) setLook(other);
});
document.querySelectorAll('.look-option').forEach(b => b.addEventListener('click', () => setLook(b.dataset.look)));
$('new-chat').addEventListener('click', newChat);
$('wordmark').addEventListener('click', () => { if (!app.classList.contains('is-empty')) newChat(); });
$('upgrade').addEventListener('click', upgrade);

$('theme-toggle').addEventListener('click', () => {
  orbitTheme = orbitTheme === 'light' ? 'dark' : 'light';
  syncTheme();
});

// Tax number, one click away. The most useful button on this site, and the least fun.
$('vat').addEventListener('click', () => {
  const vat = $('vat');
  copyToClipboard('IT08886490963', () => {
    vat.textContent = 'VAT No. copied';
    setTimeout(() => { vat.textContent = 'VAT No. IT08886490963'; }, 1600);
  });
});
// The whole privacy policy is one answer long, so the link just asks for it.
$('privacy-link').addEventListener('click', () => ask('What happens to what I type here?'));
$('year').textContent = new Date().getFullYear();

$('model-picker').addEventListener('click', event => {
  event.stopPropagation();
  openMenu($('model-picker'), 'knot');
});
$('model-inline').addEventListener('click', event => {
  event.stopPropagation();
  openMenu($('model-inline'), 'crab');
});
document.addEventListener('click', event => {
  if (!menu.hidden && !menu.contains(event.target)) closeMenu();
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || menu.hidden) return;
  const anchor = menuAnchor;
  closeMenu();
  anchor?.focus();
});
addEventListener('resize', closeMenu);

setInterval(rotateFunPrompt, PROMPT_ROTATION_MS);
setLook(LOOKS[location.hash.slice(1)] ? location.hash.slice(1) : 'orbit');
startSky({ stars: $('stars'), meteors: $('meteors'), isVisible: () => currentLook() === 'orbit' && orbitTheme === 'dark' });

console.log(
  '%c👀 Looking under the hood?%c\nThere is no model. There never was. Just regex and good intentions.\nIf you want to talk to Alex, ask the chat: "How do I reach Alex?"',
  'font-size:16px;font-weight:600',
  'font-size:13px'
);

// That's it. No AI was harmed in the making of this website.
// No AI was involved either. (Okay, a crab helped.)
