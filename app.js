'use strict';

// Datamuse reports how often a word appears as "f:<n>", a per-million figure on
// its own scale ("people" is ~555, "strategy" ~50, "synergy" ~0.9). A word is
// flagged when its figure is below the threshold for the chosen level.
const LEVELS = {
  uncommon: 10,
  rare: 3,
  obscure: 0.5,
};

const MIN_WORD_LENGTH = 4;
const PLAINER_LIMIT = 3;
const CAPTION_LINES = 2;
const METER_BARS = 29;

// Shown in the hero until the user starts listening.
const DEMO = [
  {
    sentence: 'We should disintermediate the vendors before the next quarter.',
    term: 'disintermediate',
    pos: 'verb',
    definition: 'To cut out the middleman between a supplier and its customers.',
    plainer: ['cut out', 'bypass'],
  },
  {
    sentence: 'Let’s not obfuscate the onboarding process for new hires.',
    term: 'obfuscate',
    pos: 'verb',
    definition: 'To deliberately make more confusing in order to conceal the truth.',
    plainer: ['muddy', 'cloud', 'blur'],
  },
  {
    sentence: 'The merger only works if there’s real synergy between the teams.',
    term: 'synergy',
    pos: 'noun',
    definition: 'Benefits resulting from combining different groups, people, objects or processes.',
    plainer: ['teamwork', 'cooperation'],
  },
];

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const $ = (id) => document.getElementById(id);

const els = {
  listenButtons: document.querySelectorAll('[data-listen]'),
  mic: $('micButton'),
  micLabel: document.querySelector('#micButton .mic-label'),
  micHint: $('micHint'),
  stage: $('stage'),
  meter: $('meter'),
  caption: $('caption'),
  heroCard: $('heroCard'),
  heroCardTag: $('heroCardTag'),
  heroWord: $('heroWord'),
  heroPos: $('heroPos'),
  heroDefinition: $('heroDefinition'),
  heroPlainer: $('heroPlainer'),
  status: $('status'),
  level: $('levelControl'),
  notify: $('notifyToggle'),
  clear: $('clearButton'),
  transcript: $('transcript'),
  transcriptEmpty: $('transcriptEmpty'),
  pasteForm: $('pasteForm'),
  pasteInput: $('pasteInput'),
  glossary: $('glossary'),
  glossaryEmpty: $('glossaryEmpty'),
  glossaryCount: $('glossaryCount'),
  copy: $('copyButton'),
  entryTemplate: $('entryTemplate'),
};

const state = {
  threshold: LEVELS.rare,
  notify: false,
  listening: false,
  recognition: null,
  interimLine: null,
  demoTimer: null,
  demoRunning: false,
  audio: null, // { stream, context, analyser, frame }
  // word -> Promise<{ word, freq, pos, definition } | null>
  lookups: new Map(),
  // word -> { info, count, node, plainer }
  heard: new Map(),
};

/* ---------- Word lookups ---------- */

// Splits "(deliverables)." into ["(", "deliverables", ")."] so only the word is highlighted.
function splitToken(token) {
  const match = token.match(/^([^\p{L}]*)(.*?)([^\p{L}]*)$/u);
  return match ? [match[1], match[2], match[3]] : ['', token, ''];
}

function normalize(word) {
  return word.toLowerCase().replace(/['’]s$/, '');
}

function isCandidate(word) {
  return word.length >= MIN_WORD_LENGTH && /^[a-z]+(-[a-z]+)*$/.test(word);
}

function lookup(word) {
  if (!state.lookups.has(word)) {
    state.lookups.set(word, fetchWordInfo(word).catch((error) => {
      console.warn(`Lookup failed for "${word}"`, error);
      state.lookups.delete(word); // let a later mention retry
      return null;
    }));
  }
  return state.lookups.get(word);
}

async function fetchWordInfo(word) {
  const url = `https://api.datamuse.com/words?sp=${encodeURIComponent(word)}&md=dfp&max=1`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Datamuse responded ${response.status}`);

  const [hit] = await response.json();
  // Datamuse returns the nearest spelling; anything else is a name, a typo or noise.
  if (!hit || hit.word !== word) return null;

  const freqTag = (hit.tags || []).find((tag) => tag.startsWith('f:'));
  const freq = freqTag ? Number(freqTag.slice(2)) : 0;

  let pos = '';
  let definition = '';
  if (hit.defs && hit.defs.length) {
    [pos, definition] = hit.defs[0].split('\t');
  }

  return { word, freq, pos: expandPos(pos), definition: definition ? definition.trim() : '' };
}

// Wiktionary covers newer business and tech words that Datamuse has no definition for.
async function fetchFallbackDefinition(word) {
  const response = await fetch(`https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(word)}`);
  if (!response.ok) return null;
  const data = await response.json();
  for (const sense of data.en || []) {
    for (const { definition: html } of sense.definitions || []) {
      const text = new DOMParser().parseFromString(html, 'text/html').body.textContent.trim();
      if (text) return { pos: (sense.partOfSpeech || '').toLowerCase(), definition: text };
    }
  }
  return null;
}

// Words that mean roughly the same thing and are used more often than the original.
async function fetchPlainer(word, freq) {
  const url = `https://api.datamuse.com/words?ml=${encodeURIComponent(word)}&md=f&max=20`;
  const response = await fetch(url);
  if (!response.ok) return [];
  const results = await response.json();

  return results
    .filter((r) => !r.word.includes(' ') && r.word !== word)
    .map((r) => {
      const tag = (r.tags || []).find((t) => t.startsWith('f:'));
      return { word: r.word, freq: tag ? Number(tag.slice(2)) : 0 };
    })
    .filter((r) => r.freq > freq)
    .sort((a, b) => b.freq - a.freq)
    .slice(0, PLAINER_LIMIT)
    .map((r) => r.word);
}

function expandPos(code) {
  return { n: 'noun', v: 'verb', adj: 'adjective', adv: 'adverb' }[code] || code || '';
}

function isFlagged(info) {
  return Boolean(info) && info.freq < state.threshold;
}

/* ---------- Lines of text ---------- */

// Builds a line of word spans. When `record` is set, flagged words go into the glossary.
function buildLine(text, { record }) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;

  const line = document.createElement('p');
  line.className = 'line';

  tokens.forEach((token, i) => {
    const [before, core, after] = splitToken(token);
    const span = document.createElement('span');
    span.textContent = core;
    const word = normalize(core);
    line.append(before);
    if (isCandidate(word)) {
      span.dataset.word = word;
      lookup(word).then((info) => {
        if (!info) return;
        span.classList.toggle('term', isFlagged(info));
        if (record && isFlagged(info)) recordTerm(info);
      });
    }
    line.append(span, after);
    if (i < tokens.length - 1) line.append(' ');
  });

  return line;
}

function addHeard(text) {
  const line = buildLine(text, { record: true });
  if (!line) return;
  els.transcriptEmpty.hidden = true;
  els.transcript.append(line);
  scrollToEnd(els.transcript);

  if (state.listening) {
    const captionLine = buildLine(text, { record: false });
    clearInterim();
    els.caption.append(captionLine);
    while (els.caption.children.length > CAPTION_LINES) els.caption.firstElementChild.remove();
  }
}

function showInterim(text) {
  if (!state.interimLine) {
    state.interimLine = document.createElement('p');
    state.interimLine.className = 'line interim';
    els.caption.append(state.interimLine);
  }
  state.interimLine.textContent = text;
  while (els.caption.children.length > CAPTION_LINES) els.caption.firstElementChild.remove();
}

function clearInterim() {
  state.interimLine?.remove();
  state.interimLine = null;
}

function scrollToEnd(container) {
  const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
  if (nearBottom) container.scrollTop = container.scrollHeight;
}

/* ---------- Glossary ---------- */

async function recordTerm(info) {
  const existing = state.heard.get(info.word);
  if (existing) {
    existing.count += 1;
    renderHeardCount(existing);
    return;
  }

  const entry = { info, count: 1, node: null, plainer: [] };
  state.heard.set(info.word, entry);

  if (!info.definition) {
    const fallback = await fetchFallbackDefinition(info.word).catch(() => null);
    if (fallback) {
      info.definition = fallback.definition;
      info.pos = info.pos || fallback.pos;
    }
  }

  entry.node = buildEntry(info);
  renderHeardCount(entry);
  els.glossary.prepend(entry.node);
  refreshGlossary();
  if (state.listening) showHeroCard({ ...info, plainer: [] }, 'Just heard');

  if (state.notify && document.hidden && info.definition) {
    new Notification(info.word, { body: info.definition, tag: `jargonaut-${info.word}` });
  }

  fetchPlainer(info.word, info.freq)
    .then((words) => {
      entry.plainer = words;
      fillPlainer(entry.node.querySelector('.plainer'), words);
      if (els.heroWord.textContent === info.word) fillPlainer(els.heroPlainer, words);
    })
    .catch(() => {});
}

function buildEntry(info) {
  const node = els.entryTemplate.content.firstElementChild.cloneNode(true);
  node.id = `entry-${info.word}`;
  node.querySelector('.headword').textContent = info.word;
  node.querySelector('.pos').textContent = info.pos;
  node.querySelector('.definition').textContent = info.definition || 'No definition found.';
  return node;
}

function fillPlainer(el, words) {
  el.textContent = '';
  if (!words.length) return;
  const label = document.createElement('span');
  label.className = 'plainer-label';
  label.textContent = 'Plainer ';
  el.append(label, words.join(', '));
}

function renderHeardCount(entry) {
  if (!entry.node) return;
  entry.node.querySelector('.heard').textContent = entry.count > 1 ? `×${entry.count}` : '';
}

// Show or hide highlights and glossary entries after the level changes.
function applyLevel() {
  for (const span of document.querySelectorAll('.line [data-word]')) {
    state.lookups.get(span.dataset.word)?.then((info) => {
      span.classList.toggle('term', isFlagged(info));
    });
  }

  for (const [word, promise] of state.lookups) {
    promise.then((info) => {
      const entry = state.heard.get(word);
      if (!isFlagged(info)) {
        if (entry?.node) entry.node.hidden = true;
        return;
      }
      if (entry?.node) {
        entry.node.hidden = false;
        return;
      }
      if (entry) return;
      const mentions = els.transcript.querySelectorAll(`[data-word="${CSS.escape(word)}"]`).length;
      if (!mentions) return;
      recordTerm(info).then(() => {
        const added = state.heard.get(word);
        if (added) {
          added.count = mentions;
          renderHeardCount(added);
        }
      });
    });
  }

  Promise.all(state.lookups.values()).then(refreshGlossary);
}

function refreshGlossary() {
  const visible = [...state.heard.values()].filter((e) => e.node && !e.node.hidden).length;
  els.glossaryEmpty.hidden = visible > 0;
  els.glossaryCount.textContent = visible || '';
  els.copy.hidden = visible === 0;
}

function glossaryAsText() {
  return [...state.heard.values()]
    .filter((e) => e.node && !e.node.hidden)
    .map(({ info, plainer }) => {
      const pos = info.pos ? ` (${info.pos})` : '';
      const alt = plainer.length ? ` Plainer: ${plainer.join(', ')}.` : '';
      return `${info.word}${pos}: ${info.definition}${alt}`;
    })
    .join('\n');
}

/* ---------- Hero card and demo ---------- */

function showHeroCard({ word, pos, definition, plainer }, tag) {
  els.heroCardTag.textContent = tag;
  els.heroWord.textContent = word;
  els.heroPos.textContent = pos;
  els.heroDefinition.textContent = definition || 'No definition found.';
  fillPlainer(els.heroPlainer, plainer || []);
  els.heroCard.hidden = false;
  els.heroCard.classList.remove('enter', 'faded');
  void els.heroCard.offsetWidth; // restart the entrance
  els.heroCard.classList.add('enter');
}

function demoLine(text, term) {
  const line = document.createElement('p');
  line.className = 'line demo';
  text.split(' ').forEach((token, i, all) => {
    const [before, core, after] = splitToken(token);
    const word = document.createElement('span');
    word.className = 'w';
    const inner = document.createElement('span');
    inner.textContent = core;
    if (normalize(core) === term) inner.dataset.term = '';
    word.append(before, inner, after);
    line.append(word, i < all.length - 1 ? ' ' : '');
  });
  return line;
}

function runDemo(index = 0) {
  if (!state.demoRunning) return;
  const item = DEMO[index % DEMO.length];
  const line = demoLine(item.sentence, item.term);
  const words = [...line.querySelectorAll('.w')];
  els.caption.replaceChildren(line);
  els.heroCard.classList.add('faded');

  if (reduceMotion) {
    words.forEach((w) => w.classList.add('shown'));
    line.querySelector('[data-term]').classList.add('term');
    showHeroCard({ word: item.term, ...item }, 'Example');
    return;
  }

  let i = 0;
  const step = () => {
    if (!state.demoRunning) return;
    if (i < words.length) {
      words[i].classList.add('shown');
      if (words[i].querySelector('[data-term]')) {
        setTimeout(() => {
          if (!state.demoRunning) return;
          line.querySelector('[data-term]').classList.add('term');
          showHeroCard({ word: item.term, ...item }, 'Example');
        }, 360);
      }
      i += 1;
      state.demoTimer = setTimeout(step, 170);
    } else {
      state.demoTimer = setTimeout(() => runDemo(index + 1), 3600);
    }
  };
  state.demoTimer = setTimeout(step, 400);
}

function startDemo() {
  state.demoRunning = true;
  runDemo();
}

function stopDemo() {
  state.demoRunning = false;
  clearTimeout(state.demoTimer);
  els.caption.replaceChildren();
  els.heroCard.hidden = true;
}

/* ---------- Microphone level meter ---------- */

function buildMeter() {
  const bars = Array.from({ length: METER_BARS }, () => document.createElement('span'));
  els.meter.replaceChildren(...bars);
}

async function startMeter() {
  if (!navigator.mediaDevices?.getUserMedia) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.75;
    context.createMediaStreamSource(stream).connect(analyser);
    state.audio = { stream, context, analyser, frame: 0 };

    const bins = new Uint8Array(analyser.frequencyBinCount);
    const bars = [...els.meter.children];
    const mid = (bars.length - 1) / 2;
    const draw = () => {
      analyser.getByteFrequencyData(bins);
      let sum = 0;
      for (let i = 2; i < 48; i++) sum += bins[i];
      els.stage.style.setProperty('--level', Math.min(1, sum / (46 * 160)).toFixed(3));
      bars.forEach((bar, i) => {
        // Speech sits in the lower bins; mirror them from the centre outwards.
        const distance = Math.abs(i - mid) / mid;
        const value = bins[Math.floor(2 + distance * 40)] / 255;
        bar.style.transform = `scaleY(${Math.max(0.12, value * (1.15 - distance * 0.5))})`;
      });
      state.audio.frame = requestAnimationFrame(draw);
    };
    draw();
  } catch (error) {
    console.warn('Level meter unavailable', error);
  }
}

function stopMeter() {
  if (!state.audio) return;
  cancelAnimationFrame(state.audio.frame);
  state.audio.stream.getTracks().forEach((t) => t.stop());
  state.audio.context.close();
  state.audio = null;
  for (const bar of els.meter.children) bar.style.transform = '';
  els.stage.style.setProperty('--level', 0);
}

/* ---------- Speech recognition ---------- */

function startListening() {
  if (!SpeechRecognition) return;
  stopDemo();

  const recognition = new SpeechRecognition();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = navigator.language || 'en-US';

  recognition.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      if (result.isFinal) addHeard(result[0].transcript);
      else interim += result[0].transcript;
    }
    if (interim) showInterim(interim);
  };

  recognition.onerror = (event) => {
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      setStatus('Microphone access is blocked. Allow it in your browser’s site settings to listen.');
      stopListening();
    } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
      setStatus(`Speech recognition stopped: ${event.error}`);
    }
  };

  // Browsers end a session after a pause; keep going until the user stops.
  recognition.onend = () => {
    clearInterim();
    if (state.listening) {
      try { recognition.start(); } catch { stopListening(); }
    }
  };

  state.recognition = recognition;
  recognition.start();
  setListening(true);
  setStatus('');
  startMeter();
}

function stopListening() {
  setListening(false);
  state.recognition?.stop();
  stopMeter();
}

function setListening(on) {
  state.listening = on;
  document.body.classList.toggle('is-listening', on);
  els.mic.setAttribute('aria-pressed', String(on));
  els.micLabel.textContent = on ? 'Stop listening' : 'Start listening';
  els.micHint.textContent = on ? 'Listening. Tap to stop' : 'Tap to start listening';
  for (const button of els.listenButtons) {
    if (button !== els.mic) button.textContent = on ? 'Stop' : button.dataset.label;
  }
}

function setStatus(message) {
  els.status.textContent = message;
  els.status.hidden = !message;
}

/* ---------- Wiring ---------- */

for (const button of els.listenButtons) {
  button.dataset.label = button.textContent.trim();
  button.addEventListener('click', () => {
    if (state.listening) {
      stopListening();
      return;
    }
    if (button !== els.mic) els.mic.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
    startListening();
  });
}

els.level.addEventListener('change', (event) => {
  state.threshold = LEVELS[event.target.value];
  applyLevel();
});

els.notify.addEventListener('change', async () => {
  if (!els.notify.checked) {
    state.notify = false;
    return;
  }
  if (!('Notification' in window)) {
    setStatus('This browser can’t show notifications.');
    els.notify.checked = false;
    return;
  }
  const permission = await Notification.requestPermission();
  state.notify = permission === 'granted';
  els.notify.checked = state.notify;
  if (!state.notify) setStatus('Notifications are blocked for this site.');
});

els.clear.addEventListener('click', () => {
  els.transcript.querySelectorAll('.line').forEach((line) => line.remove());
  els.glossary.replaceChildren();
  state.heard.clear();
  els.transcriptEmpty.hidden = false;
  if (state.listening) {
    els.caption.replaceChildren();
    state.interimLine = null;
    els.heroCard.hidden = true;
  }
  refreshGlossary();
});

els.pasteForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = els.pasteInput.value.trim();
  if (!text) return;
  text.split(/\n+/).forEach(addHeard);
  els.pasteInput.value = '';
});

els.pasteInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    els.pasteForm.requestSubmit();
  }
});

els.transcript.addEventListener('click', (event) => {
  const term = event.target.closest('.term');
  if (!term) return;
  const entry = document.getElementById(`entry-${term.dataset.word}`);
  if (!entry) return;
  entry.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'nearest' });
  entry.classList.remove('flash');
  void entry.offsetWidth; // restart the animation
  entry.classList.add('flash');
});

els.copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(glossaryAsText());
    els.copy.textContent = 'Copied';
  } catch {
    els.copy.textContent = 'Copy failed';
  }
  setTimeout(() => { els.copy.textContent = 'Copy'; }, 1600);
});

// Sections fade in once as they scroll into view.
if (!reduceMotion && 'IntersectionObserver' in window) {
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        entry.target.classList.add('in');
        observer.unobserve(entry.target);
      }
    }
  }, { rootMargin: '0px 0px -10% 0px' });
  document.querySelectorAll('.reveal').forEach((el) => observer.observe(el));
} else {
  document.querySelectorAll('.reveal').forEach((el) => el.classList.add('in'));
}

buildMeter();
refreshGlossary();
startDemo();

if (!SpeechRecognition) {
  for (const button of els.listenButtons) button.disabled = true;
  els.micHint.textContent = 'Listening needs Chrome, Edge or Safari';
  setStatus('This browser doesn’t support speech recognition. You can still paste text into your session below.');
}
