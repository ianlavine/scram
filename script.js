(function () {
  'use strict';

  // --- Config ---
  const NUM_TILES = 6;
  const COLUMNS = 3; // 2 rows of 3
  const TIMER_SECTIONS = 10;
  const MAX_SLOTS = 10; // number of hangman-style slots to render

  // Consonant frequency (English, approximate) for weighted random consonant tiles
  // Y is treated as a consonant in this game. Vowels (A,E,I,O,U) are always available and not shown as tiles.
  const CONSONANT_LETTERS = [
    ['T', 9.06], ['N', 6.75], ['S', 6.33], ['H', 6.09], ['R', 5.99], ['D', 4.25], 
    ['L', 4.03], ['C', 2.78], ['M', 2.41], ['W', 2.36], ['F', 2.23], ['G', 2.02], 
    ['Y', 1.97], ['P', 1.93], ['B', 1.49], ['V', 0.98], ['K', 0.77], ['J', 0.15], 
    ['X', 0.15], ['Q', 0.10], ['Z', 0.07]
  ];

  /** @type {{ letter: string, cum: number }[]} */
  let consonantCdf = [];
  /** @type {Map<string, number>} */
  let consonantAdjustedWeightMap = new Map();
  const VOWELS = new Set(['A','E','I','O','U']); // Y is NOT a vowel in this game

  function rebuildConsonantCdf() {
    // Even out distribution by blending with uniform and applying a mild compression
    // 1) Normalize original weights
    const totalOrig = CONSONANT_LETTERS.reduce((s, [, w]) => s + w, 0);
    const norm = CONSONANT_LETTERS.map(([ch, w]) => [ch, w / totalOrig]);
    // 2) Blend with uniform distribution to reduce extremes
    const UNIFORM_BLEND = 0.35; // 0..1 more => flatter
    const uniform = 1 / CONSONANT_LETTERS.length;
    // 3) Optional power compression (alpha<1 flattens)
    const ALPHA = 0.8;
    const adjusted = norm.map(([ch, p]) => {
      const blended = UNIFORM_BLEND * uniform + (1 - UNIFORM_BLEND) * p;
      const compressed = Math.pow(blended, ALPHA);
      return [ch, compressed];
    });
    const totalAdj = adjusted.reduce((s, [, w]) => s + w, 0);
    consonantAdjustedWeightMap.clear();
    adjusted.forEach(([ch, w]) => consonantAdjustedWeightMap.set(ch, w / totalAdj));
    // Build CDF from adjusted weights
    let running = 0;
    consonantCdf = CONSONANT_LETTERS.map(([letter]) => {
      const w = consonantAdjustedWeightMap.get(letter) || 0;
      running += w;
      return { letter, cum: running };
    });
  }

  // --- State ---
  /** @type {HTMLElement} */
  const gridEl = document.getElementById('grid');
  /** @type {HTMLElement} */
  const wordEl = document.getElementById('word');
  /** @type {HTMLElement} */
  const wordRowEl = document.getElementById('wordRow');
  /** @type {HTMLButtonElement} */
  const clearBtn = document.getElementById('clearBtn');
  /** @type {HTMLButtonElement} */
  const submitBtn = document.getElementById('submitBtn');
  /** @type {HTMLButtonElement} */
  const restartBtn = /** @type {any} */ (document.getElementById('restartBtn'));
  /** @type {SVGSVGElement} */
  const timerSvg = /** @type {any} */ (document.getElementById('timer'));
  /** @type {SVGTextElement|null} */
  let timerLabelEl = null;
  /** @type {SVGTextElement|null} */
  let timerLevelEl = null;
  /** @type {HTMLElement} */
  const startOverlay = document.getElementById('start-overlay');
  /** @type {HTMLElement} */
  const controlsEl = document.getElementById('controls');

  /** @typedef {{ id: string, letter: string, selected: boolean, el: HTMLElement, heat: number, removed: boolean }} Tile */

  /** @type {Tile[]} */
  const tiles = [];
  /** @type {string[]} */
  const selectionStack = []; // stack of tile ids in selection order

  let timerIndex = 0;
  let timerHandle = 0;
  let isStarted = false;
  let isEnding = false; // prevent multiple expiry animations
  /** @type {SVGPathElement[]} */
  let wedges = [];

  // --- Sound ---
  const Sound = (() => {
    let audioCtx = null;
    function ensure() {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        audioCtx = new AC();
      }
      if (audioCtx.state === 'suspended') audioCtx.resume();
      return audioCtx;
    }
    function now() { const c = ensure(); return c ? c.currentTime : 0; }
    function playTone(freq, duration, type, gain, attack, release) {
      const c = ensure(); if (!c) return;
      const t0 = c.currentTime;
      const osc = c.createOscillator();
      const g = c.createGain();
      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(freq, t0);
      const a = attack ?? 0.005;
      const r = release ?? 0.06;
      const vol = gain ?? 0.05;
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(vol, t0 + a);
      g.gain.linearRampToValueAtTime(0, t0 + a + duration + r);
      osc.connect(g).connect(c.destination);
      osc.start(t0);
      osc.stop(t0 + a + duration + r + 0.02);
    }
    function playSweep(startFreq, endFreq, duration, type, gain) {
      const c = ensure(); if (!c) return;
      const t0 = c.currentTime;
      const osc = c.createOscillator();
      const g = c.createGain();
      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(startFreq, t0);
      osc.frequency.linearRampToValueAtTime(endFreq, t0 + duration);
      const vol = gain ?? 0.05;
      g.gain.setValueAtTime(vol, t0);
      g.gain.linearRampToValueAtTime(0.0001, t0 + duration);
      osc.connect(g).connect(c.destination);
      osc.start(t0);
      osc.stop(t0 + duration + 0.05);
    }
    function playNoise(duration, gain) {
      const c = ensure(); if (!c) return;
      const bufferSize = Math.floor(c.sampleRate * duration);
      const buffer = c.createBuffer(1, bufferSize, c.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < bufferSize; i++) data[i] = Math.random() * 2 - 1;
      const src = c.createBufferSource();
      src.buffer = buffer;
      const g = c.createGain();
      g.gain.setValueAtTime(gain ?? 0.08, c.currentTime);
      src.connect(g).connect(c.destination);
      src.start();
      src.stop(c.currentTime + duration);
    }
    return {
      ensure,
      click() { playTone(650, 0.04, 'triangle', 0.06); },
      vowel() { playTone(420, 0.05, 'sine', 0.05); },
      backspace() { playSweep(420, 220, 0.12, 'sine', 0.05); },
      submit() {
        playTone(500, 0.08, 'triangle', 0.07);
        setTimeout(() => playTone(750, 0.08, 'triangle', 0.07), 100);
        setTimeout(() => playTone(980, 0.10, 'triangle', 0.07), 220);
      },
      invalid() {
        // Loud error: noise burst + low buzz sweep
        playNoise(0.22, 0.16);
        playSweep(240, 100, 0.2, 'square', 0.1);
      },
      miss() {
        // Softer, less grating: gentle downward sine chirp
        playSweep(360, 260, 0.12, 'sine', 0.04);
      },
      pop(i) {
        // Downward melodic pops using a descending minor-ish scale
        const scale = [523.25, 493.88, 440.00, 392.00, 349.23, 329.63, 293.66, 261.63, 246.94, 220.00];
        const idx = Math.min(i, scale.length - 1);
        const base = scale[idx];
        const detune = (Math.random() * 20 - 10); // +/-10 cents
        const detuneRatio = Math.pow(2, detune / 1200);
        const start = base * detuneRatio;
        const end = start * 0.78;
        playSweep(start, end, 0.10, 'sine', 0.05);
        // Add a soft lower harmony for richness
        setTimeout(() => playSweep(start * 0.67, end * 0.67, 0.11, 'sine', 0.03), 10);
      },
      expireStart() { playSweep(160, 70, 1.0, 'sine', 0.06); },
      puff() { playNoise(0.14, 0.07); },
      start() {
        playTone(520, 0.07, 'sine', 0.06);
        setTimeout(() => playTone(780, 0.07, 'sine', 0.06), 90);
      },
      gameOver() { /* disabled per request */ }
    };
  })();

  // --- Level & timing (rotating slice) ---
  let level = 1; // starts at 1
  const BASE_SLICE_MS = 1300; // base ms per slice at level 1
  // Configurable decrement schedule:
  // amounts (ms) and counts (how many times to apply each amount in order)
  // Example default: first 10 x 40ms, next 10 x 30ms, then 20ms thereafter
  const TIMER_DECR_AMOUNTS_MS = [50, 30, 10];
  const TIMER_DECR_COUNTS = [15, 15, Number.POSITIVE_INFINITY];

  function computeTimerDecreaseMs(decrements) {
    if (!Array.isArray(TIMER_DECR_AMOUNTS_MS) || TIMER_DECR_AMOUNTS_MS.length === 0) return 0;
    let remaining = Math.max(0, decrements);
    let total = 0;
    let lastAmount = TIMER_DECR_AMOUNTS_MS[TIMER_DECR_AMOUNTS_MS.length - 1];
    for (let i = 0; i < TIMER_DECR_AMOUNTS_MS.length && remaining > 0; i++) {
      const amount = TIMER_DECR_AMOUNTS_MS[i];
      const count = Number.isFinite(TIMER_DECR_COUNTS?.[i]) ? Math.max(0, TIMER_DECR_COUNTS[i]) : Number.POSITIVE_INFINITY;
      const use = Math.min(remaining, count);
      total += use * amount;
      remaining -= use;
      lastAmount = amount;
    }
    if (remaining > 0) total += remaining * lastAmount;
    return total;
  }

  function getSliceIntervalMs() {
    const decrements = Math.max(0, level - 1);
    const totalDecrease = computeTimerDecreaseMs(decrements);
    const ms = BASE_SLICE_MS - totalDecrease;
    return Math.max(100, ms); // clamp to 100ms minimum
  }

  function updateLevelText() {
    if (timerLabelEl) timerLabelEl.textContent = 'Speed';
    if (timerLevelEl) timerLevelEl.textContent = String(level);
  }

  function updateTimerInterval() {
    if (!timerHandle) return;
    clearInterval(timerHandle);
    timerHandle = window.setInterval(tick, getSliceIntervalMs());
  }

  // --- Utilities ---
  function pickRandomConsonant() {
    if (consonantCdf.length === 0) rebuildConsonantCdf();
    const total = consonantCdf[consonantCdf.length - 1].cum;
    const r = Math.random() * total;
    for (let i = 0; i < consonantCdf.length; i++) {
      if (r <= consonantCdf[i].cum) return consonantCdf[i].letter;
    }
    return consonantCdf[0]?.letter || 'T';
  }

  function pickRandomConsonantExcluding(excluded) {
    if (consonantCdf.length === 0 || consonantAdjustedWeightMap.size === 0) rebuildConsonantCdf();
    const excludedSet = excluded || new Set();
    const options = CONSONANT_LETTERS.map(([ch]) => ch).filter((ch) => !excludedSet.has(ch));
    const weights = options.map((ch) => consonantAdjustedWeightMap.get(ch) || 0);
    const total = weights.reduce((s, w) => s + w, 0);
    if (total <= 0) return pickRandomConsonant();
    let r = Math.random() * total;
    for (let i = 0; i < options.length; i++) {
      const w = weights[i];
      if (r <= w) return options[i];
      r -= w;
    }
    return options[0];
  }

  function isVowel(letter) {
    return VOWELS.has(letter);
  }

  function briefShake(el) {
    if (!el) return;
    el.classList.add('shake-brief');
    setTimeout(() => el.classList.remove('shake-brief'), 350);
  }

  function shuffleArray(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  function applyHeatClass(el, heat) {
    for (let i = 0; i <= 3; i++) el.classList.remove(`heat-${i}`);
    el.classList.add(`heat-${Math.max(0, Math.min(3, heat))}`);
  }

  function createTile(id, presetLetter) {
    const el = document.createElement('div');
    el.className = 'tile';
    el.setAttribute('role', 'gridcell');
    const letter = presetLetter || pickRandomConsonant();
    el.textContent = letter;

    /** @type {Tile} */
    const tile = { id, letter, selected: false, el, heat: 0, removed: false };
    applyHeatClass(el, tile.heat);
    tiles.push(tile);
    gridEl.appendChild(el);

    el.addEventListener('click', (e) => {
      e.preventDefault();
      // no selection sound per user request
      handleTileClick(tile);
    });

    return tile;
  }

  function refreshGrid() {
    gridEl.innerHTML = '';
    tiles.length = 0;
    // Create consonant tiles
    const used = new Set();
    for (let i = 0; i < NUM_TILES; i++) {
      const letter = pickRandomConsonantExcluding(used);
      used.add(letter);
      createTile(`t${i}`, letter);
    }
    // Sanity: enforce consonants-only on the board
    tiles.forEach((t) => {
      if (VOWELS.has(t.letter)) {
        t.letter = pickRandomConsonant();
        t.el.textContent = t.letter;
      }
    });
    layoutGridColumns(COLUMNS);
  }

  function layoutGridColumns(columns) {
    gridEl.style.gridTemplateColumns = `repeat(${columns}, 1fr)`;
  }

  function handleTileClick(tile) {
    if (tile.removed) return;
    tile.selectedCount = (tile.selectedCount || 0) + 1;
    if (!tile.selected) {
      tile.selected = true;
      tile.el.classList.add('selected');
    }
    selectionStack.push(tile.id);
    wordEl.textContent = (wordEl.textContent || '') + tile.letter;
    updateWordScore();
    scheduleValidate();
  }

  function deselectLast() {
    const current = wordEl.textContent || '';
    if (current.length === 0) return;
    
    const lastChar = current.slice(-1);
    
    // If the last character is a consonant, find and deselect the corresponding tile
    if (!VOWELS.has(lastChar) && selectionStack.length > 0) {
      const lastId = selectionStack.pop();
      const tile = tiles.find((t) => t.id === lastId);
      if (tile) {
        tile.selectedCount = Math.max(0, (tile.selectedCount || 0) - 1);
        if (tile.selectedCount === 0) {
          tile.selected = false;
          tile.el.classList.remove('selected');
        }
      }
    }
    
    // Remove the last character from the word (whether vowel or consonant)
    wordEl.textContent = current.slice(0, -1);
    updateWordScore();
    scheduleValidate();
  }

  function clearSelection() {
    // Deselect all selected tiles
    tiles.forEach((tile) => {
      if (tile.selected) {
        tile.selected = false;
        tile.selectedCount = 0;
        tile.el.classList.remove('selected');
      }
    });
    // Clear selection stack and current word (including any vowels)
    selectionStack.length = 0;
    wordEl.textContent = '';
    updateWordScore();
    scheduleValidate();
  }

  function replaceSelectedTiles() {
    // Replace letters of tiles that were selected (by last submitted word)
    const changed = tiles.filter((tile) => tile.selected && !tile.removed);
    if (changed.length === 0) return;
    // Build set of used consonants excluding the ones being changed
    const excludeIds = new Set(changed.map((t) => t.id));
    const used = new Set();
    tiles.forEach((t) => {
      if (t.removed) return;
      if (excludeIds.has(t.id)) return;
      if (t.letter) used.add(t.letter);
    });
    // Assign unique consonants to changed tiles
    changed.forEach((tile) => {
      const letter = pickRandomConsonantExcluding(used);
      used.add(letter);
      // clear selection state
      tile.selected = false;
      tile.selectedCount = 0;
      tile.el.classList.remove('selected');
      tile.letter = letter;
      tile.el.textContent = tile.letter;
      tile.heat = 0;
      applyHeatClass(tile.el, tile.heat);
    });
  }



  async function validateWord(word) {
    if (word.length === 0) return false;
    try {
      // Free dictionary API (no key): dictionaryapi.dev
      const res = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase())}`);
      if (!res.ok) return false;
      const data = await res.json();
      return Array.isArray(data) && data.length > 0;
    } catch (_) {
      return false;
    }
  }

  let validateTimer = 0;
  let lastValidatedWord = '';
  let lastIsValid = false;
  async function scheduleValidate() {
    clearTimeout(validateTimer);
    const candidate = (wordEl.textContent || '').trim();
    if (candidate.length === 0) {
      setValidity(null);
      setSubmitEnabled(false);
      return;
    }
    validateTimer = window.setTimeout(async () => {
      // avoid duplicate validations
      if (candidate === lastValidatedWord) {
        const ok = lastIsValid && candidate.length > 0;
        setValidity(ok ? true : false);
        setSubmitEnabled(ok);
        return;
      }
      const ok = await validateWord(candidate);
      lastValidatedWord = candidate;
      lastIsValid = ok;
      const okMin = ok && candidate.length > 0;
      setValidity(okMin ? true : false);
      setSubmitEnabled(okMin);
    }, 250);
  }

  function setValidity(isValid) {
    // Apply visuals to word itself
    if (isValid === true) {
      wordEl.classList.add('word-valid');
      wordEl.classList.remove('word-invalid');
      wordSumEl.classList.add('valid');
    } else if (isValid === false) {
      wordEl.classList.add('word-invalid');
      wordEl.classList.remove('word-valid');
      wordSumEl.classList.remove('valid');
    } else {
      wordEl.classList.remove('word-valid', 'word-invalid');
      wordSumEl.classList.remove('valid');
    }
  }

  function setSubmitEnabled(enabled) {
    submitBtn.disabled = !enabled;
    submitBtn.classList.toggle('valid', !!enabled);
  }

  async function submitWord() {
    const word = (wordEl.textContent || '').trim();
    if (word.length === 0) return;
    // only allow valid words
    const isValid = await validateWord(word);
    if (!isValid) {
      briefShake(wordRowEl || wordEl);
      Sound.invalid();
      return;
    }
    // scoring: 0,0,1,2,3,... summed to word length
    Sound.submit();
    addScore(getWordScore(word.length));
    // Fade out side labels after first successful word
    if (!hasSubmittedFirstWord) {
      hasSubmittedFirstWord = true;
      const leftLabel = document.querySelector('.side-label.left');
      const rightLabel = document.querySelector('.side-label.right');
      if (leftLabel) leftLabel.classList.add('fade-out');
      if (rightLabel) rightLabel.classList.add('fade-out');
    }
    // increase level; speed up rotating slice
    level += 1;
    updateLevelText();
    updateTimerInterval();
    // Replace selected tiles with new letters and reset those tiles' counters and heat
    const beforeIds = new Set(selectionStack);
    replaceSelectedTiles();
    tiles.forEach((t) => {
      if (beforeIds.has(t.id)) {
        t.tickCount = 0;
        t.heat = 0;
        applyHeatClass(t.el, t.heat);
      }
    });
    // Clear UI state
    wordEl.textContent = '';
    selectionStack.length = 0;
    updateWordScore();
    setValidity(null);
    setSubmitEnabled(false);
  }

  function forfeitGame() {
    // Remove all remaining tiles to trigger game over
    endGameNow();
  }

  // --- Timer ---
  function polarToCartesian(centerX, centerY, radius, angleInDegrees) {
    const angleInRadians = (angleInDegrees - 90) * Math.PI / 180.0;
    return {
      x: centerX + radius * Math.cos(angleInRadians),
      y: centerY + radius * Math.sin(angleInRadians)
    };
  }

  function describeArc(x, y, radius, startAngle, endAngle) {
    const start = polarToCartesian(x, y, radius, endAngle);
    const end = polarToCartesian(x, y, radius, startAngle);
    const largeArcFlag = endAngle - startAngle <= 180 ? '0' : '1';
    const d = [
      'M', start.x, start.y,
      'A', radius, radius, 0, largeArcFlag, 0, end.x, end.y
    ].join(' ');
    return d;
  }

  function buildTimerSvg() {
    timerSvg.innerHTML = '';
    const cx = 32, cy = 32, r = 26;
    // subtle outer ring
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    circle.setAttribute('cx', String(cx));
    circle.setAttribute('cy', String(cy));
    circle.setAttribute('r', String(r + 6));
    circle.setAttribute('class', 'timer-ring');
    timerSvg.appendChild(circle);

    wedges = [];
    for (let i = 0; i < TIMER_SECTIONS; i++) {
      const start = (360 / TIMER_SECTIONS) * i + 2; // small gap
      const end = (360 / TIMER_SECTIONS) * (i + 1) - 2;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', describeArc(cx, cy, r, start, end));
      path.setAttribute('class', 'wedge');
      timerSvg.appendChild(path);
      wedges.push(path);
    }
    // center text: Level label and number on next line
    timerLabelEl = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    timerLabelEl.setAttribute('x', String(cx));
    timerLabelEl.setAttribute('y', String(cy - 6));
    timerLabelEl.setAttribute('text-anchor', 'middle');
    timerLabelEl.setAttribute('dominant-baseline', 'middle');
    timerLabelEl.setAttribute('class', 'timer-text timer-label');
    timerSvg.appendChild(timerLabelEl);

    timerLevelEl = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    timerLevelEl.setAttribute('x', String(cx));
    timerLevelEl.setAttribute('y', String(cy + 10));
    timerLevelEl.setAttribute('text-anchor', 'middle');
    timerLevelEl.setAttribute('dominant-baseline', 'middle');
    timerLevelEl.setAttribute('class', 'timer-text timer-level');
    timerSvg.appendChild(timerLevelEl);
    updateLevelText();
  }

  function resetTimerVisual() {
    wedges.forEach((w) => w.classList.remove('active'));
    timerIndex = 0;
  }

  function increaseHeatLevels() { /* unused after refactor */ }

  // --- Score: 0,0,1,1,2,3,4,... cumulative ---
  function getWordScore(wordLength) {
    if (wordLength <= 2) return 0;          // 0,0
    if (wordLength === 3) return 1;         // 0,0,1
    if (wordLength === 4) return 2;         // 0,0,1,1
    // For L >= 5: 0,0,1,1, then (2,3,4,...) so sum = 1 + (L-3)(L-2)/2
    return 1 + ((wordLength - 3) * (wordLength - 2)) / 2;
  }

  let score = 0;
  const scoreEl = document.getElementById('score');
  const slotsEl = document.getElementById('wordSlots');
  const wordSumEl = document.getElementById('wordSum');
  let lastRenderedSlotsLen = 0;
  let hasSubmittedFirstWord = false;
  
  function setScore(v) {
    score = v;
    if (scoreEl) scoreEl.textContent = String(score);
  }
  
  function addScore(delta) {
    setScore(score + delta);
  }
  
  function perLetterValue(index1Based) {
    // 1->0, 2->0, 3->1, 4->1, 5->2, 6->3, 7->4, ...
    if (index1Based <= 2) return 0;
    if (index1Based <= 4) return 1;
    return index1Based - 3;
  }

  function updateWordScore() {
    const word = (wordEl.textContent || '');
    const len = word.length;
    // render fixed number of slots
    if (slotsEl) {
      slotsEl.innerHTML = '';
      for (let i = 0; i < MAX_SLOTS; i++) {
        const slot = document.createElement('div');
        const isFilled = !!word[i];
        slot.className = 'slot' + (isFilled ? ' filled' : '');
        const letterDiv = document.createElement('div');
        letterDiv.className = 'letter';
        letterDiv.textContent = word[i] || '';
        const valueDiv = document.createElement('div');
        valueDiv.className = 'value';
        valueDiv.textContent = `+${perLetterValue(i + 1)}`;
        // If this slot just became filled (newly added letter), trigger pop
        if (isFilled && i === len - 1 && len > lastRenderedSlotsLen) {
          valueDiv.classList.add('pop');
          // remove the class after animation so re-add can trigger again later
          setTimeout(() => valueDiv.classList.remove('pop'), 600);
        }
        slot.appendChild(letterDiv);
        slot.appendChild(valueDiv);
        slotsEl.appendChild(slot);
      }
    }
    // update sum on the right
    const total = getWordScore(len);
    if (wordSumEl) wordSumEl.textContent = String(total);
    lastRenderedSlotsLen = len;
  }

  function tick() {
    // rotate highlight wedge
    wedges.forEach((w) => w.classList.remove('active'));
    wedges[timerIndex].classList.add('active');
    // each slice tick advances per-tile counters
    advanceTileCounters();
    timerIndex += 1;
    if (timerIndex >= TIMER_SECTIONS) {
      timerIndex = 0;
    }
  }

  function advanceTileCounters() {
    if (isEnding) return;
    tiles.forEach((tile) => {
      if (tile.removed) return;
      if (typeof tile.tickCount !== 'number') tile.tickCount = 0;
      tile.tickCount += 1;
      if (tile.tickCount % 10 === 0) {
        const next = Math.min(4, tile.heat + 1);
        if (next !== tile.heat) {
          tile.heat = next;
          applyHeatClass(tile.el, tile.heat);
        }
        if (tile.heat === 4) {
          handleTileExpiry(tile);
          return; // stop processing others after starting animation
        }
      }
    });
    // do nothing; endGameNow handles UI when any expires
  }

  function handleTileExpiry(expiringTile) {
    if (isEnding) return;
    isEnding = true;
    // Stop the timer so no further ticks occur during animation
    stopTimer();
    // Clear current word and UI immediately
    wordEl.textContent = '';
    selectionStack.length = 0;
    setValidity(null);
    setSubmitEnabled(false);
    updateWordScore();
    // Make other tiles pop quickly with small staggering
    const others = tiles.filter(t => t !== expiringTile && !t.removed);
    others.forEach((t, idx) => {
      setTimeout(() => {
        try { Sound.pop(idx); } catch (_) {}
        t.el.classList.add('pop-fast');
        setTimeout(() => {
          t.removed = true;
          t.el.classList.add('removed');
          t.el.classList.remove('pop-fast');
        }, 520);
      }, idx * 260);
    });
    // Prepare expiring tile visuals
    expiringTile.selected = false;
    expiringTile.selectedCount = 0;
    expiringTile.el.classList.remove('selected');
    expiringTile.el.classList.add('expiring');

    // After delay, start a longer expansion
    setTimeout(() => {
      try { Sound.expireStart(); } catch (_) {}
      expiringTile.el.classList.add('expanding');
      // Then pop (puff) and finish after a longer hold
      setTimeout(() => {
        expiringTile.el.classList.remove('expiring');
        expiringTile.el.classList.add('die');
        setTimeout(() => {
          try { Sound.puff(); } catch (_) {}
          expiringTile.removed = true;
          expiringTile.el.classList.add('removed');
          endGameNow();
        }, 600);
      }, 2200);
    }, Math.max(600, others.length * 260));
  }

  function checkGameOver() {
    const allGone = tiles.every((t) => t.removed);
    if (!allGone) return;
    endGameNow();
  }

  function endGameNow() {
    stopTimer();
    // allow restart on Space/Enter
    isStarted = false;
    isEnding = false;
    const go = document.getElementById('game-over');
    const fs = document.getElementById('finalScore');
    const fl = document.getElementById('finalLevel');
    const scoreElLive = document.getElementById('score');
    if (fs) fs.textContent = String(score);
    if (fl) fl.textContent = String(level);
    if (go) go.classList.remove('hidden');
    // Hide the live score under the overlay; overlay shows final score in blue
    if (scoreElLive) scoreElLive.classList.add('hidden');
    // Clear current word and slots visuals
    wordEl.textContent = '';
    selectionStack.length = 0;
    lastRenderedSlotsLen = 0;
    updateWordScore();
    setValidity(null);
    setSubmitEnabled(false);
    // no game over sound per user request
  }

  function startTimer() {
    stopTimer();
    resetTimerVisual();
    timerHandle = window.setInterval(tick, getSliceIntervalMs());
  }

  function stopTimer() {
    if (timerHandle) {
      clearInterval(timerHandle);
      timerHandle = 0;
    }
  }

  // --- Event wiring ---
  clearBtn.addEventListener('click', () => {
    clearSelection();
    setValidity(null);
    setSubmitEnabled(false);
  });

  submitBtn.addEventListener('click', () => {
    submitWord();
  });

  if (restartBtn) {
    restartBtn.addEventListener('click', () => {
      if (isStarted) {
        // Force end current game first
        clearInterval(timerInterval);
        isStarted = false;
        isEnding = false;
      }
      // Start new game immediately
      startGame();
    });
  }

  // Right click anywhere to backspace once
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (!isStarted) return;
    Sound.backspace();
    deselectLast();
  });

  function showGameUI(show) {
    if (show) {
      gridEl.classList.remove('hidden');
      gridEl.classList.remove('prestart');
      controlsEl.classList.remove('hidden');
      startOverlay.classList.add('hidden');
      const scoreElLocal = document.getElementById('score');
      if (scoreElLocal) scoreElLocal.classList.remove('hidden');
    } else {
      gridEl.classList.remove('hidden');
      gridEl.classList.add('prestart');
      controlsEl.classList.remove('hidden'); // show controls on start screen
      startOverlay.classList.remove('hidden');
      const scoreElLocal = document.getElementById('score');
      if (scoreElLocal) scoreElLocal.classList.add('hidden');
    }
  }

  function selectLetterFromKeyboard(letter) {
    const upper = letter.toUpperCase();
    
    // If it's a vowel, add it directly to the word (vowels are always available)
    if (VOWELS.has(upper)) {
      wordEl.textContent = (wordEl.textContent || '') + upper;
      updateWordScore();
      scheduleValidate();
      return;
    }
    
    // For consonants, find matching tiles
    const candidates = tiles.filter((t) => !t.removed && t.letter === upper);
    if (candidates.length === 0) {
      briefShake(gridEl);
      try { Sound.miss(); } catch (_) {}
      return;
    }
    // Pick the most red (highest heat); if tie, first encountered
    let best = candidates[0];
    for (let i = 1; i < candidates.length; i++) {
      if (candidates[i].heat > best.heat) best = candidates[i];
    }
    handleTileClick(best);
  }

  function startGame() {
    if (isStarted) return;
    isStarted = true;
    showGameUI(true);
    resetTimerVisual();
    try { Sound.start(); } catch (_) {}
    // reset any game over state
    const go = document.getElementById('game-over');
    if (go) go.classList.add('hidden');
    // reinitialize tiles if all were gone
    if (tiles.every(t => t.removed)) {
      refreshGrid();
    }
    // reset validity state
    wordEl.textContent = '';
    selectionStack.length = 0;
    setValidity(null);
    setSubmitEnabled(false);
    updateWordScore();
    level = 1;
    updateLevelText();
    setScore(0); // reset total score on restart
    hasSubmittedFirstWord = false; // reset fade state
    // Reset side labels visibility immediately (no transition)
    const leftLabel = document.querySelector('.side-label.left');
    const rightLabel = document.querySelector('.side-label.right');
    if (leftLabel) {
      leftLabel.style.transition = 'none';
      leftLabel.classList.remove('fade-out');
      leftLabel.offsetHeight; // force reflow
      leftLabel.style.transition = 'opacity 10s ease-out';
    }
    if (rightLabel) {
      rightLabel.style.transition = 'none';
      rightLabel.classList.remove('fade-out');
      rightLabel.offsetHeight; // force reflow
      rightLabel.style.transition = 'opacity 10s ease-out';
    }
    startTimer();
  }

  // Space to start
  document.addEventListener('keydown', (e) => {
    // Submit or start on Space/Enter
    if (e.code === 'Space' || e.code === 'Enter' || e.code === 'NumpadEnter') {
      e.preventDefault();
      const go = document.getElementById('game-over');
      const isGameOverVisible = go && !go.classList.contains('hidden');
      if (!isStarted || isGameOverVisible) return startGame();
      return submitWord();
    }
    // Backspace removes last selected letter
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (!isStarted) return;
      return deselectLast();
    }
    // Escape clears entire selection and disables submit
    if (e.key === 'Escape' || e.key === 'Esc') {
      e.preventDefault();
      if (!isStarted) return;
      clearSelection();
      setValidity(null);
      setSubmitEnabled(false);
      return;
    }
    // Letter selection A-Z
    if (e.key && /^[a-z]$/i.test(e.key)) {
      if (!isStarted) return;
      e.preventDefault();
      selectLetterFromKeyboard(e.key);
    }
  });

  startOverlay.addEventListener('click', () => {
    startGame();
  });

  // --- Init ---
  buildTimerSvg();
  refreshGrid();
  showGameUI(false); // show start overlay; hide grid and controls
  setScore(0);
  updateWordScore();
  setValidity(null);
  setSubmitEnabled(false);
})();


