(() => {
  'use strict';

  const STORAGE_MOOD = 'mindshift_poc_mood_v2';
  const STORAGE_LEGACY_MOOD = 'mindshift_poc_mood_v1';
  const STORAGE_LOGS = 'mindshift_poc_logs_v1';

  const UK_MONTHS = [
    'Січень', 'Лютий', 'Березень', 'Квітень', 'Травень', 'Червень',
    'Липень', 'Серпень', 'Вересень', 'Жовтень', 'Листопад', 'Грудень'
  ];

  // --- Helpers ---
  const $ = (id) => document.getElementById(id);

  function toDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function formatDateHuman(dateKey) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const todayKey = toDateKey(new Date());
    if (dateKey === todayKey) return 'Сьогодні';
    return `${d} ${UK_MONTHS[m - 1].toLowerCase()} ${y}`;
  }

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {
      // Ignore quota errors
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('app-toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  // Migrate v1 mood entries if present
  function migrateMoodIfNeeded() {
    const v2 = loadJSON(STORAGE_MOOD, null);
    if (v2 !== null) return;
    const v1 = loadJSON(STORAGE_LEGACY_MOOD, []);
    const todayKey = toDateKey(new Date());
    const migrated = v1.map((item, idx) => ({
      id: Date.now() - idx,
      dateKey: todayKey,
      time: item.time || '12:00',
      level: item.level,
      tags: item.tags || []
    }));
    saveJSON(STORAGE_MOOD, migrated);
  }
  migrateMoodIfNeeded();

  // --- App State ---
  const today = new Date();
  let activeSession = null;
  let currentEntryAction = 'hero';
  let currentEntryLabel = 'Мені просто погано';
  let exerciseQueue = [];
  let exerciseIndex = 0;

  let breathTimerId = null;
  let breathMode = 'sigh';
  let breathCycleMultiplier = 1; // 1 = standard (3/4 cycles), 2 = extended (5/6)
  let breathPaused = false;
  let breathTickState = null;

  let hapticEnabled = true;
  let soundEnabled = false;
  let noiseEnabled = false;
  let audioCtx = null;
  let noiseSource = null;
  let noiseGain = null;

  let groundingStepIndex = 0;
  let groundingTappedCount = 0;
  let groundingAdvancing = false;
  let groundingAdvanceTimer = null;

  let dumpReleaseTimer = null;
  let dumpReleasing = false;

  let calYear = today.getFullYear();
  let calMonth = today.getMonth();
  let selectedDateKey = toDateKey(today);
  let checkinTargetDateKey = toDateKey(today);
  let selectedMoodLevel = null;
  const selectedTags = new Set();
  let dumpMoodLevel = null;
  const dumpPromptTags = new Set();

  // --- Exercises & Adaptive Chain ---
  const EXERCISES = {
    sigh: {
      id: 'sigh',
      label: 'Фізіологічний зітх',
      view: 'breath',
      breathMode: 'sigh',
      badge: '1 клік • 30 сек',
      entryAction: 'hero'
    },
    'ground-54321': {
      id: 'ground-54321',
      label: 'Заземлення «5-4-3-2-1»',
      view: 'grounding',
      badge: '5 кроків • чуття',
      entryAction: 'grounding'
    },
    'breath-478': {
      id: 'breath-478',
      label: 'Дихання 4-7-8',
      view: 'breath',
      breathMode: '478',
      badge: 'Ритм • заспокоєння',
      entryAction: 'breath-478'
    },
    'ground-dump': {
      id: 'ground-dump',
      label: 'Вивантаження думок',
      view: 'dump',
      badge: 'Щоденник у календар',
      entryAction: 'grounding'
    },
    'breath-box': {
      id: 'breath-box',
      label: 'Квадрат 4-4-4-4',
      view: 'breath',
      breathMode: 'box',
      badge: 'Фокус • баланс',
      entryAction: 'breath-478'
    },
    'micro-reset': {
      id: 'micro-reset',
      label: 'Перезапуск тіла',
      view: 'micro',
      badge: 'Тіло • 3 кроки',
      entryAction: 'grounding'
    }
  };

  const DEFAULT_ORDER = [
    'sigh',
    'ground-54321',
    'breath-478',
    'ground-dump',
    'breath-box',
    'micro-reset'
  ];

  const ENTRY_POOLS = {
    hero: DEFAULT_ORDER,
    'breath-478': ['breath-478', 'breath-box', 'sigh'],
    grounding: ['ground-54321', 'ground-dump', 'micro-reset']
  };

  const ENTRY_LABEL_TO_ACTION = {
    'Мені просто погано': 'hero',
    'Калатає серце': 'breath-478',
    'Думки по колу': 'grounding'
  };

  // --- Protocols Data ---
  const BREATH_MODES = {
    sigh: {
      label: 'Фізіологічний зітх',
      cycles: 3,
      hint: 'Подвійний вдих носом, потім довгий плавний видих ротом.',
      phases: [
        { name: 'Вдих носом', sec: 3, cls: 'inhale', vibe: [45] },
        { name: 'Довдих носом', sec: 1, cls: 'hold', vibe: [30, 40, 30] },
        { name: 'Довгий видих', sec: 6, cls: 'exhale', vibe: [90] }
      ]
    },
    '478': {
      label: 'Дихання 4-7-8',
      cycles: 3,
      hint: 'Спокійний вдих, коротка затримка і повільний видих для зниження пульсу.',
      phases: [
        { name: 'Вдих носом', sec: 4, cls: 'inhale', vibe: [50] },
        { name: 'Затримка', sec: 7, cls: 'hold-full', vibe: [25] },
        { name: 'Плавний видих', sec: 8, cls: 'exhale', vibe: [90] }
      ]
    },
    box: {
      label: 'Квадрат 4-4-4-4',
      cycles: 4,
      hint: 'Рівні інтервали допомагають вирівняти ритм і повернути фокус.',
      phases: [
        { name: 'Вдих', sec: 4, cls: 'inhale', vibe: [45] },
        { name: 'Пауза', sec: 4, cls: 'hold-full', vibe: [20] },
        { name: 'Видих', sec: 4, cls: 'exhale', vibe: [70] },
        { name: 'Пауза', sec: 4, cls: 'hold-empty', vibe: [20] }
      ]
    }
  };

  const GROUNDING_STEPS = [
    {
      count: 5,
      title: 'Знайди 5 речей навколо',
      desc: 'Озирнися і торкнися кружечка або підказки для кожного предмета, який бачиш.',
      examples: ['Стіна', 'Світло', 'Стіл', 'Вікно', 'Руки']
    },
    {
      count: 4,
      title: 'Відчуй 4 текстури на дотик',
      desc: 'Торкнися поверхні поруч, щоб повернути контакт із тілом.',
      examples: ['Тканина одягу', 'Корпус телефона', 'Поверхня столу', 'Підлога']
    },
    {
      count: 3,
      title: 'Прислухайся до 3 звуків',
      desc: 'Зосередься на тихих звуках поблизу та здалеку.',
      examples: ['Дихання', 'Шум за вікном', 'Робота техніки']
    },
    {
      count: 2,
      title: 'Поміть 2 запахи поруч',
      desc: 'Зроби спокійний вдих і відчуй повітря в кімнаті.',
      examples: ['Свіже повітря', 'Аромат кави/одягу']
    },
    {
      count: 1,
      title: '1 спокійна дія для себе',
      desc: 'Опусти плечі, розтисни щелепу та зроби один повільний видих.',
      examples: ['Опустити плечі']
    }
  ];

  // --- Views & Navigation ---
  const views = {
    home: $('view-home'),
    breath: $('view-breath'),
    grounding: $('view-grounding'),
    dump: $('view-dump'),
    micro: $('view-micro'),
    outcome: $('view-outcome'),
    mood: $('view-mood')
  };
  const bottomNav = $('bottom-nav');
  const fabBtn = $('btn-fab-checkin');
  const viewport = document.querySelector('.viewport');

  function clearGroundingTimer() {
    if (groundingAdvanceTimer) {
      clearTimeout(groundingAdvanceTimer);
      groundingAdvanceTimer = null;
    }
    groundingAdvancing = false;
  }

  function clearDumpTimer() {
    if (dumpReleaseTimer) {
      clearTimeout(dumpReleaseTimer);
      dumpReleaseTimer = null;
    }
    dumpReleasing = false;
    const dumpCard = $('dump-card');
    if (dumpCard) dumpCard.classList.remove('dissolving');
  }

  function stopAllExerciseActivity() {
    stopBreathingEngine();
    stopAmbientNoise();
    clearGroundingTimer();
    clearDumpTimer();
  }

  function showView(name) {
    if (name !== 'breath') {
      stopBreathingEngine();
      stopAmbientNoise();
    }
    if (name !== 'grounding') {
      clearGroundingTimer();
    }
    if (name !== 'dump') {
      clearDumpTimer();
    }

    Object.entries(views).forEach(([key, el]) => {
      if (el) el.classList.toggle('active', key === name);
    });

    const isTabView = name === 'home' || name === 'mood';
    if (bottomNav) bottomNav.classList.toggle('hidden', !isTabView);
    if (fabBtn) fabBtn.classList.toggle('hidden', !isTabView);
    if (viewport) viewport.classList.toggle('with-fab', isTabView);

    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === name);
    });
  }

  // --- Sensory Audio & Haptics (100% Offline) ---
  function getAudioContext() {
    const AudioContextRef = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextRef) return null;
    if (!audioCtx) audioCtx = new AudioContextRef();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function triggerVibrate(pattern) {
    if (!hapticEnabled) return;
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(pattern);
      } catch (_) {
        // Ignore on unsupported browsers
      }
    }
  }

  function playGentleTone(freq = 396) {
    if (!soundEnabled) return;
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      const now = ctx.currentTime;
      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      const subGain = ctx.createGain();
      const gain = ctx.createGain();

      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(freq, now);
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(freq * 2, now);
      subGain.gain.setValueAtTime(0.28, now);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.14, now + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.8);

      osc1.connect(gain);
      osc2.connect(subGain);
      subGain.connect(gain);
      gain.connect(ctx.destination);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 0.85);
      osc2.stop(now + 0.85);
    } catch (_) {
      // Ignore audio errors
    }
  }

  function startAmbientNoise() {
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      stopAmbientNoise(false);

      // Generate 3 seconds of warm pink-rain noise buffer offline
      const bufferSize = ctx.sampleRate * 3;
      const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      for (let i = 0; i < bufferSize; i += 1) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99765 * b0 + white * 0.099046;
        b1 = 0.963 * b1 + white * 0.2965164;
        b2 = 0.57 * b2 + white * 1.0526913;
        data[i] = (b0 + b1 + b2 + white * 0.1848) * 0.18;
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;

      const lowpass = ctx.createBiquadFilter();
      lowpass.type = 'lowpass';
      lowpass.frequency.value = 1600;

      const highpass = ctx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 150;

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0.32, ctx.currentTime + 0.6);

      source.connect(lowpass);
      lowpass.connect(highpass);
      highpass.connect(gain);
      gain.connect(ctx.destination);
      source.start();

      noiseSource = source;
      noiseGain = gain;
      noiseEnabled = true;
      updateNoiseUI();
    } catch (_) {
      noiseEnabled = false;
      updateNoiseUI();
    }
  }

  function stopAmbientNoise(updateFlag = true) {
    if (noiseSource) {
      try {
        noiseSource.stop();
        noiseSource.disconnect();
      } catch (_) {
        // Ignore already stopped
      }
      noiseSource = null;
    }
    if (noiseGain) {
      try { noiseGain.disconnect(); } catch (_) {}
      noiseGain = null;
    }
    if (updateFlag) {
      noiseEnabled = false;
      updateNoiseUI();
    }
  }

  function updateNoiseUI() {
    const pill = $('btn-toggle-noise');
    const state = $('noise-state');
    if (pill) pill.classList.toggle('active', noiseEnabled);
    if (state) state.textContent = noiseEnabled ? 'Дощ' : 'Вимк';
  }

  // --- Adaptive Exercise Queue & Outcome ---
  function resolveLogEntryAction(log) {
    if (log.entryAction && ENTRY_POOLS[log.entryAction]) return log.entryAction;
    if (log.entryLabel && ENTRY_LABEL_TO_ACTION[log.entryLabel]) {
      return ENTRY_LABEL_TO_ACTION[log.entryLabel];
    }
    const exId = log.exerciseId || Object.keys(EXERCISES).find((k) => EXERCISES[k].label === log.protocolName);
    return exId && EXERCISES[exId] ? EXERCISES[exId].entryAction : 'hero';
  }

  function aggregateExerciseStats(logs, entryAction = null) {
    const allowedPool = entryAction ? (ENTRY_POOLS[entryAction] || DEFAULT_ORDER) : null;
    const statsById = {};
    logs.forEach((l) => {
      if (!l.rating) return;
      if (entryAction && resolveLogEntryAction(l) !== entryAction) return;
      const exId = l.exerciseId || Object.keys(EXERCISES).find((k) => EXERCISES[k].label === l.protocolName);
      if (!exId || !EXERCISES[exId]) return;
      if (allowedPool && !allowedPool.includes(exId)) return;

      const score = l.rating === 'easier' ? 100 : l.rating === 'little' ? 65 : 0;
      if (!statsById[exId]) {
        statsById[exId] = {
          exId,
          name: EXERCISES[exId].label,
          badge: EXERCISES[exId].badge,
          weightedSum: 0,
          weightTotal: 0,
          count: 0,
          lastRating: l.rating
        };
      }
      // Recency decay (0.35): guarantees latest "easier" keeps weighted avg >= 65% even after prior skips
      const st = statsById[exId];
      const weight = Math.pow(0.35, st.count);
      st.weightedSum += score * weight;
      st.weightTotal += weight;
      st.count += 1;
    });

    Object.values(statsById).forEach((st) => {
      st.avg = st.weightTotal > 0 ? st.weightedSum / st.weightTotal : 0;
    });
    return statsById;
  }

  function getExerciseScores(entryAction = null) {
    return aggregateExerciseStats(loadJSON(STORAGE_LOGS, []), entryAction);
  }

  function sortIdsByHelpfulness(ids, scores) {
    return [...ids].sort((a, b) => {
      const sa = scores[a];
      const sb = scores[b];
      const tierA = !sa ? 1 : sa.avg >= 65 ? 2 : 0;
      const tierB = !sb ? 1 : sb.avg >= 65 ? 2 : 0;
      if (tierB !== tierA) return tierB - tierA;
      if (sa && sb) {
        const avgDiff = sb.avg - sa.avg;
        if (Math.abs(avgDiff) > 0.1) return avgDiff;
      }
      return ids.indexOf(a) - ids.indexOf(b);
    });
  }

  function buildExerciseQueue(entryAction) {
    const scores = getExerciseScores(entryAction);
    const pool = ENTRY_POOLS[entryAction] || DEFAULT_ORDER;
    return sortIdsByHelpfulness(pool, scores);
  }

  function formatExercisesCountLabel(count) {
    const mod100 = count % 100;
    const mod10 = count % 10;
    if (mod10 === 1 && mod100 !== 11) return `${count} вправа`;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} вправи`;
    return `${count} вправ`;
  }

  function launchExerciseAtIndex(index) {
    stopAllExerciseActivity();
    breathCycleMultiplier = 1;
    exerciseIndex = index;
    const exId = exerciseQueue[index];
    const ex = EXERCISES[exId];
    if (!ex) return;

    activeSession = {
      id: Date.now(),
      entryAction: currentEntryAction,
      entryLabel: currentEntryLabel,
      exerciseId: ex.id,
      protocolName: ex.label,
      completedFull: false,
      rating: null
    };

    const stepLabel = `Вправа ${index + 1} з ${exerciseQueue.length}`;

    if (ex.view === 'breath') {
      $('breath-title-label').textContent = `${ex.label} • ${stepLabel}`;
      showView('breath');
      startBreathing(ex.breathMode);
    } else if (ex.view === 'grounding') {
      $('grounding-chain-label').textContent = stepLabel;
      startGrounding();
    } else if (ex.view === 'dump') {
      $('dump-chain-label').textContent = stepLabel;
      startThoughtDump();
    } else if (ex.view === 'micro') {
      $('micro-chain-label').textContent = stepLabel;
      startMicroReset();
    }
  }

  function startAdaptiveChain(entryAction, entryLabel) {
    currentEntryAction = ENTRY_POOLS[entryAction] ? entryAction : 'hero';
    currentEntryLabel = entryLabel;
    exerciseQueue = buildExerciseQueue(currentEntryAction);
    launchExerciseAtIndex(0);
  }

  function goToOutcome(completedFull = true) {
    stopAllExerciseActivity();
    if (activeSession) {
      activeSession.completedFull = completedFull;
      $('outcome-exercise-pill').textContent = activeSession.protocolName;
    } else {
      $('outcome-exercise-pill').textContent = 'Вправа';
    }
    $('outcome-question').classList.remove('hidden');
    $('outcome-buttons').classList.remove('hidden');
    $('outcome-feedback-box').classList.add('hidden');
    $('outcome-series-end').classList.add('hidden');
    showView('outcome');
  }

  function showSeriesEndScreen() {
    stopAllExerciseActivity();
    $('outcome-exercise-pill').textContent = `Пройдено ${formatExercisesCountLabel(exerciseQueue.length)}`;
    $('outcome-question').classList.add('hidden');
    $('outcome-buttons').classList.add('hidden');
    $('outcome-feedback-box').classList.add('hidden');
    $('outcome-series-end').classList.remove('hidden');
    showView('outcome');
  }

  function saveOutcomeRating(rating) {
    const completedName = activeSession ? activeSession.protocolName : 'вправа';

    if (activeSession) {
      activeSession.rating = rating;
      const logs = loadJSON(STORAGE_LOGS, []);
      logs.unshift(activeSession);
      saveJSON(STORAGE_LOGS, logs.slice(0, 40));
      activeSession = null;
    }

    renderPersonalEfficacy();

    // If it didn't help yet, immediately advance to the next exercise in the chain
    if (rating === 'same') {
      const nextIdx = exerciseIndex + 1;
      if (nextIdx < exerciseQueue.length) {
        const nextEx = EXERCISES[exerciseQueue[nextIdx]];
        launchExerciseAtIndex(nextIdx);
        showToast(`Наступна вправа: ${nextEx.label}`);
      } else {
        showSeriesEndScreen();
      }
      return;
    }

    $('outcome-question').classList.add('hidden');
    $('outcome-buttons').classList.add('hidden');
    $('outcome-series-end').classList.add('hidden');
    $('outcome-feedback-box').classList.remove('hidden');
    $('feedback-saved-badge').textContent =
      `Чудово! Запам'ятали: ${completedName} допомагає ✓`;
  }

  // --- Breathing Engine ---
  function getTotalCycles(mode) {
    const base = BREATH_MODES[mode].cycles;
    return breathCycleMultiplier === 1 ? base : base + 2;
  }

  function startBreathing(mode) {
    breathMode = mode;
    breathPaused = false;
    const totalCycles = getTotalCycles(mode);
    $('btn-breath-pause').textContent = 'Пауза';
    $('btn-breath-duration').textContent = `${totalCycles} ${totalCycles >= 5 ? 'циклів' : 'цикли'}`;
    runBreathingLoop();
  }

  function stopBreathingEngine() {
    if (breathTimerId) {
      clearInterval(breathTimerId);
      breathTimerId = null;
    }
    breathPaused = false;
    breathTickState = null;
    const orb = $('breath-orb');
    const arc = $('breath-arc');
    if (orb) orb.classList.remove('inhale', 'hold', 'hold-full', 'hold-empty', 'exhale');
    if (arc) arc.style.strokeDashoffset = '678.58';
  }

  function runBreathingLoop() {
    stopBreathingEngine();
    const config = BREATH_MODES[breathMode];
    const totalCycles = getTotalCycles(breathMode);
    const totalCycleSec = config.phases.reduce((s, p) => s + p.sec, 0);
    const totalSessionSec = totalCycleSec * totalCycles;

    breathTickState = {
      cycle: 1,
      phaseIdx: 0,
      remaining: config.phases[0].sec,
      elapsedSessionSec: 0,
      totalCycles,
      totalSessionSec
    };

    applyBreathPhase();
    startBreathInterval();
  }

  function applyBreathPhase() {
    if (!breathTickState) return;
    const config = BREATH_MODES[breathMode];
    const p = config.phases[breathTickState.phaseIdx];
    const orb = $('breath-orb');

    $('breath-cycle-label').textContent = `Цикл ${breathTickState.cycle} з ${breathTickState.totalCycles}`;
    $('breath-phase-text').textContent = p.name;
    $('breath-timer-text').textContent = `${breathTickState.remaining}`;
    $('breath-hint-text').textContent = config.hint;

    const isHoldPhase = p.cls === 'hold-full' || p.cls === 'hold-empty';
    orb.style.transitionDuration = isHoldPhase ? '0.45s' : `${Math.max(0.7, p.sec * 0.9)}s`;
    orb.classList.remove('inhale', 'hold', 'hold-full', 'hold-empty', 'exhale');
    // Force layout frame so duration applies cleanly on phase switch
    void orb.offsetWidth;
    orb.classList.add(p.cls);

    updateBreathArc();
    triggerVibrate(p.vibe);
    playGentleTone(p.cls === 'inhale' ? 432 : p.cls === 'exhale' ? 324 : 396);
  }

  function updateBreathArc() {
    if (!breathTickState) return;
    const circ = 678.58;
    const progress = Math.min(1, breathTickState.elapsedSessionSec / breathTickState.totalSessionSec);
    $('breath-arc').style.strokeDashoffset = String((circ * (1 - progress)).toFixed(2));
  }

  function startBreathInterval() {
    clearInterval(breathTimerId);
    breathTimerId = setInterval(() => {
      if (breathPaused || !breathTickState) return;
      const config = BREATH_MODES[breathMode];

      breathTickState.remaining -= 1;
      breathTickState.elapsedSessionSec += 1;
      updateBreathArc();

      if (breathTickState.remaining > 0) {
        $('breath-timer-text').textContent = `${breathTickState.remaining}`;
        return;
      }

      breathTickState.phaseIdx += 1;
      if (breathTickState.phaseIdx >= config.phases.length) {
        breathTickState.phaseIdx = 0;
        breathTickState.cycle += 1;
      }

      if (breathTickState.cycle > breathTickState.totalCycles) {
        stopBreathingEngine();
        triggerVibrate([50, 60, 50]);
        goToOutcome(true);
        return;
      }

      breathTickState.remaining = config.phases[breathTickState.phaseIdx].sec;
      applyBreathPhase();
    }, 1000);
  }

  // --- Grounding 5-4-3-2-1, Thought Dump & Micro-Reset Engines ---
  function startGrounding() {
    clearGroundingTimer();
    groundingStepIndex = 0;
    renderGroundingStep();
    showView('grounding');
  }

  function startThoughtDump() {
    clearDumpTimer();
    dumpMoodLevel = null;
    dumpPromptTags.clear();
    $('dump-input').value = '';
    $('dump-status').classList.add('hidden');
    $('dump-card').classList.remove('dissolving');
    document.querySelectorAll('.dump-level').forEach((btn) => btn.classList.remove('selected'));
    showView('dump');
  }

  function startMicroReset() {
    document.querySelectorAll('.micro-item').forEach((item) => {
      item.classList.remove('done');
      item.querySelector('.micro-box').textContent = '';
    });
    showView('micro');
  }

  function tapNextUntappedPebble() {
    const pebbles = Array.from(document.querySelectorAll('#pebble-grid .pebble-btn:not(.tapped)'));
    if (pebbles.length > 0) pebbles[0].click();
  }

  function renderGroundingStep() {
    clearGroundingTimer();
    const step = GROUNDING_STEPS[groundingStepIndex];
    groundingTappedCount = 0;

    $('grounding-step-badge').textContent = `Крок ${groundingStepIndex + 1} з ${GROUNDING_STEPS.length}`;
    $('grounding-count').textContent = String(step.count);
    $('grounding-title').textContent = step.title;
    $('grounding-desc').textContent = step.desc;

    const progressEl = $('grounding-progress');
    progressEl.innerHTML = '';
    GROUNDING_STEPS.forEach((_, idx) => {
      const seg = document.createElement('div');
      seg.className = 'progress-seg';
      if (idx < groundingStepIndex) seg.classList.add('done');
      else if (idx === groundingStepIndex) seg.classList.add('current');
      progressEl.appendChild(seg);
    });

    const grid = $('pebble-grid');
    grid.innerHTML = '';
    for (let i = 1; i <= step.count; i += 1) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pebble-btn';
      btn.textContent = String(i);
      btn.setAttribute('aria-label', `Пункт ${i} з ${step.count}`);
      btn.addEventListener('click', () => {
        if (btn.classList.contains('tapped') || groundingAdvancing) return;
        btn.classList.add('tapped');
        btn.textContent = '✓';
        groundingTappedCount += 1;
        triggerVibrate([25]);

        if (groundingTappedCount >= step.count) {
          groundingAdvancing = true;
          clearTimeout(groundingAdvanceTimer);
          groundingAdvanceTimer = setTimeout(() => {
            groundingAdvanceTimer = null;
            advanceGroundingStep();
          }, 360);
        }
      });
      grid.appendChild(btn);
    }

    const examplesEl = $('grounding-examples');
    examplesEl.innerHTML = '';
    step.examples.forEach((label) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'example-chip';
      chip.textContent = `+ ${label}`;
      chip.addEventListener('click', () => {
        chip.disabled = true;
        chip.style.opacity = '0.45';
        tapNextUntappedPebble();
      });
      examplesEl.appendChild(chip);
    });

    $('btn-grounding-skip').textContent =
      groundingStepIndex === GROUNDING_STEPS.length - 1
        ? 'Завершити ✓'
        : 'Наступний крок →';
  }

  function advanceGroundingStep() {
    clearGroundingTimer();
    if (groundingStepIndex < GROUNDING_STEPS.length - 1) {
      groundingStepIndex += 1;
      renderGroundingStep();
    } else {
      triggerVibrate([40, 50, 40]);
      goToOutcome(true);
    }
  }

  // --- Calendar & Mood Tracker Engine ---
  const UK_WEEKDAYS_SHORT = ['Нд', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];

  function getMoodEntries() {
    return loadJSON(STORAGE_MOOD, []);
  }

  function renderMoodView() {
    renderCalendar();
    renderSelectedDayEntries();
    renderMoodTrend();
    renderMoodInsights();
    renderPersonalEfficacy();
  }

  function renderMoodTrend() {
    const wrap = $('trend-chart-wrap');
    const avgBadge = $('trend-avg-badge');
    if (!wrap || !avgBadge) return;

    const entries = getMoodEntries();
    const byDate = {};
    entries.forEach((e) => {
      if (typeof e.level !== 'number' || Number.isNaN(e.level)) return;
      if (!byDate[e.dateKey]) byDate[e.dateKey] = [];
      byDate[e.dateKey].push(e.level);
    });

    const days = [];
    const now = new Date();
    for (let offset = -6; offset <= 0; offset += 1) {
      const d = new Date(now);
      d.setDate(now.getDate() + offset);
      const key = toDateKey(d);
      const list = byDate[key] || [];
      const avg = list.length ? list.reduce((s, v) => s + v, 0) / list.length : null;
      days.push({
        key,
        label: UK_WEEKDAYS_SHORT[d.getDay()],
        avg
      });
    }

    const activeDays = days.filter((d) => d.avg !== null);
    if (activeDays.length === 0) {
      avgBadge.textContent = '—';
      wrap.innerHTML =
        '<p class="empty-note">Додай кілька відміток через «+ Чекін 5с», щоб побачити динаміку за тиждень.</p>';
      return;
    }

    const weekAvg = activeDays.reduce((s, d) => s + d.avg, 0) / activeDays.length;
    avgBadge.textContent = `Сер: ${weekAvg.toFixed(1)}/5`;

    const width = 320;
    const padX = 20;
    const topY = 18;
    const bottomY = 86;
    const stepX = (width - padX * 2) / 6;

    const points = days.map((d, idx) => {
      const x = padX + idx * stepX;
      if (d.avg === null) return { ...d, x, y: null };
      const ratio = (d.avg - 1) / 4; // 1..5 -> 0..1
      const y = bottomY - ratio * (bottomY - topY);
      return { ...d, x, y };
    });

    const validPts = points.filter((p) => p.y !== null);
    let lineHtml = '';
    if (validPts.length >= 2) {
      const lineCoords = validPts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      const areaCoords = `${validPts[0].x.toFixed(1)},${bottomY} ${lineCoords} ${validPts[validPts.length - 1].x.toFixed(1)},${bottomY}`;
      lineHtml = `
        <defs>
          <linearGradient id="trendGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#5eead4" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#5eead4" stop-opacity="0.0"/>
          </linearGradient>
        </defs>
        <polygon points="${areaCoords}" fill="url(#trendGrad)" />
        <polyline points="${lineCoords}" fill="none" stroke="#5eead4" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
      `;
    }

    const guides = [topY, (topY + bottomY) / 2, bottomY]
      .map((y) => `<line x1="${padX}" y1="${y}" x2="${width - padX}" y2="${y}" stroke="rgba(148,163,184,0.14)" stroke-dasharray="3 4" />`)
      .join('');

    const dotsAndLabels = points.map((p) => {
      const labelHtml = `<text x="${p.x.toFixed(1)}" y="108" text-anchor="middle" fill="#94a3b8" font-size="10.5" font-weight="600">${p.label}</text>`;
      if (p.y === null) {
        return `${labelHtml}<circle cx="${p.x.toFixed(1)}" cy="${bottomY}" r="2.5" fill="rgba(148,163,184,0.28)" />`;
      }
      const color = p.avg < 2.5 ? '#fb7185' : p.avg <= 3.5 ? '#38bdf8' : '#5eead4';
      return `
        ${labelHtml}
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.5" fill="#0b1117" stroke="${color}" stroke-width="2.5" />
        <text x="${p.x.toFixed(1)}" y="${(p.y - 9).toFixed(1)}" text-anchor="middle" fill="#f1f5f9" font-size="10" font-weight="700">${p.avg.toFixed(1)}</text>
      `;
    }).join('');

    wrap.innerHTML = `<svg class="trend-svg" viewBox="0 0 ${width} 116" role="img" aria-label="Графік стану за 7 днів">${guides}${lineHtml}${dotsAndLabels}</svg>`;
  }

  function getTopProtocolForAction(logs, entryAction = null) {
    const stats = aggregateExerciseStats(logs, entryAction);
    return Object.values(stats)
      .sort((a, b) => (b.avg - a.avg) || (b.count - a.count))[0] || null;
  }

  function renderPersonalEfficacy() {
    const logs = loadJSON(STORAGE_LOGS, []);
    const heroBadge = $('badge-hero-mode');
    const heroDesc = $('sos-hero-desc');
    const insightEl = $('efficacy-insight-text');

    if (heroBadge) heroBadge.textContent = '1 клік • 30 сек';
    if (heroDesc) heroDesc.textContent = 'Запустити фізіологічний зітх прямо зараз';

    const positiveLogs = logs.filter((l) => l.rating === 'easier' || l.rating === 'little');
    if (positiveLogs.length === 0) {
      if (insightEl) insightEl.classList.add('hidden');
      return;
    }

    const topHero = getTopProtocolForAction(logs, 'hero');
    if (topHero && topHero.avg >= 65) {
      if (heroBadge) heroBadge.textContent = topHero.badge;
      if (heroDesc) heroDesc.textContent = `Запустити: ${topHero.name}`;
    }

    const topOverall = getTopProtocolForAction(logs, null);
    if (insightEl && topOverall && topOverall.avg > 0) {
      insightEl.textContent =
        `Найдієвіша практика для тебе: «${topOverall.name}» (${Math.round(topOverall.avg)}% полегшення за ${topOverall.count} сес.).`;
      insightEl.classList.remove('hidden');
    } else if (insightEl) {
      insightEl.classList.add('hidden');
    }
  }

  function renderCalendar() {
    $('cal-month-label').textContent = `${UK_MONTHS[calMonth]} ${calYear}`;
    const grid = $('cal-grid');
    grid.innerHTML = '';

    const entries = getMoodEntries();
    const byDate = {};
    entries.forEach((e) => {
      if (!byDate[e.dateKey]) byDate[e.dateKey] = [];
      byDate[e.dateKey].push(e);
    });

    const firstDay = new Date(calYear, calMonth, 1);
    const startOffset = (firstDay.getDay() + 6) % 7; // Monday = 0
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    const todayKey = toDateKey(new Date());

    for (let i = 0; i < startOffset; i += 1) {
      const empty = document.createElement('div');
      empty.className = 'cal-day empty';
      grid.appendChild(empty);
    }

    for (let day = 1; day <= daysInMonth; day += 1) {
      const key = `${calYear}-${String(calMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const dayEntries = byDate[key] || [];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cal-day';

      if (key === todayKey) btn.classList.add('today');
      if (key === selectedDateKey) btn.classList.add('selected');

      if (dayEntries.length > 0) {
        const leveled = dayEntries.filter((e) => typeof e.level === 'number' && !Number.isNaN(e.level));
        if (leveled.length > 0) {
          const avg = leveled.reduce((s, e) => s + e.level, 0) / leveled.length;
          if (avg < 2.5) btn.classList.add('lvl-low');
          else if (avg <= 3.5) btn.classList.add('lvl-mid');
          else btn.classList.add('lvl-high');
        } else {
          btn.classList.add('lvl-note');
        }
      }

      btn.innerHTML = `<span>${day}</span>${dayEntries.length ? '<i class="cal-dot"></i>' : ''}`;
      btn.addEventListener('click', () => {
        selectedDateKey = key;
        renderCalendar();
        renderSelectedDayEntries();
      });
      grid.appendChild(btn);
    }
  }

  function renderSelectedDayEntries() {
    $('selected-day-title').textContent = `Записи: ${formatDateHuman(selectedDateKey)}`;
    const listEl = $('day-entries-list');
    const dayEntries = getMoodEntries().filter((e) => e.dateKey === selectedDateKey);

    if (dayEntries.length === 0) {
      listEl.innerHTML = '<p class="empty-note">За цей день ще немає записів.</p>';
      return;
    }

    listEl.innerHTML = '';
    dayEntries.forEach((e) => {
      const row = document.createElement('div');
      row.className = 'history-row';
      const tagsLabel = e.tags && e.tags.length ? e.tags.join(', ') : 'без тегу';

      const topLine = document.createElement('div');
      topLine.className = 'history-top';

      const mainSpan = document.createElement('span');
      mainSpan.innerHTML =
        typeof e.level === 'number' && !Number.isNaN(e.level)
          ? `Рівень <strong>${e.level}/5</strong> • ${escapeHtml(tagsLabel)}`
          : `<strong>Думка</strong> • ${escapeHtml(tagsLabel)}`;

      const meta = document.createElement('div');
      meta.className = 'history-meta';
      meta.innerHTML = `<span style="color:#94a3b8">${escapeHtml(e.time)}</span>`;

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'history-del-btn';
      delBtn.textContent = '×';
      delBtn.setAttribute('aria-label', 'Видалити запис');
      delBtn.addEventListener('click', () => {
        const updated = getMoodEntries().filter((item) => item.id !== e.id);
        saveJSON(STORAGE_MOOD, updated);
        renderMoodView();
      });

      meta.appendChild(delBtn);
      topLine.appendChild(mainSpan);
      topLine.appendChild(meta);
      row.appendChild(topLine);

      if (e.note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'history-note';
        noteEl.textContent = e.note;
        row.appendChild(noteEl);
      }

      listEl.appendChild(row);
    });
  }

  function renderMoodInsights() {
    const entries = getMoodEntries();
    const insightText = $('mood-insight-text');

    if (entries.length === 0) {
      insightText.textContent = 'Зроби першу відмітку через кнопку «+ Чекін 5с», щоб побачити персональні тригери.';
      return;
    }

    const leveled = entries.filter((e) => typeof e.level === 'number' && !Number.isNaN(e.level));
    const tagCounts = {};
    entries.forEach((e) => {
      (e.tags || []).forEach((t) => {
        tagCounts[t] = (tagCounts[t] || 0) + 1;
      });
    });
    const topTag = Object.entries(tagCounts).sort((a, b) => b[1] - a[1])[0];

    if (leveled.length === 0) {
      insightText.textContent = topTag
        ? `Збережено ${entries.length} запис(ів) думок. Часта тема: «${topTag[0]}».`
        : `Збережено ${entries.length} запис(ів) думок у календарі.`;
      return;
    }

    const avg = (leveled.reduce((sum, e) => sum + e.level, 0) / leveled.length).toFixed(1);
    insightText.textContent = topTag
      ? `Середній стан за ${leveled.length} оцінок: ${avg}/5. Найчастіший тригер: «${topTag[0]}».`
      : `Середній стан за ${leveled.length} оцінок: ${avg}/5.`;
  }

  // --- Compose FAB Check-In Sheet ---
  function openCheckinModal(targetDateKey) {
    checkinTargetDateKey = targetDateKey || toDateKey(new Date());
    $('checkin-date-subtitle').textContent = formatDateHuman(checkinTargetDateKey);
    selectedMoodLevel = null;
    selectedTags.clear();
    document.querySelectorAll('#modal-checkin .mood-level, .tag-chip[data-tag]').forEach((el) => el.classList.remove('selected'));
    $('mood-save-msg').textContent = '';
    $('modal-checkin').classList.remove('hidden');
  }

  function closeCheckinModal() {
    $('modal-checkin').classList.add('hidden');
  }

  // --- Event Bindings ---
  $('btn-sos-instant').addEventListener('click', () => {
    getAudioContext();
    startAdaptiveChain('hero', 'Мені просто погано');
  });

  document.querySelectorAll('.symptom-card').forEach((card) => {
    card.addEventListener('click', () => {
      getAudioContext();
      const action = card.dataset.action;
      if (action === 'breath-478') {
        startAdaptiveChain('breath-478', 'Калатає серце');
      } else if (action === 'grounding') {
        startAdaptiveChain('grounding', 'Думки по колу');
      }
    });
  });

  // Breath controls
  $('btn-breath-duration').addEventListener('click', () => {
    breathCycleMultiplier = breathCycleMultiplier === 1 ? 2 : 1;
    startBreathing(breathMode);
  });

  $('btn-breath-pause').addEventListener('click', () => {
    breathPaused = !breathPaused;
    $('btn-breath-pause').textContent = breathPaused ? 'Продовжити' : 'Пауза';
    if (breathPaused) $('breath-phase-text').textContent = 'На паузі';
    else applyBreathPhase();
  });

  $('btn-toggle-haptic').addEventListener('click', () => {
    hapticEnabled = !hapticEnabled;
    $('btn-toggle-haptic').classList.toggle('active', hapticEnabled);
    $('haptic-state').textContent = hapticEnabled ? 'Увімк' : 'Вимк';
    if (hapticEnabled) triggerVibrate([30]);
  });

  $('btn-toggle-sound').addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    $('btn-toggle-sound').classList.toggle('active', soundEnabled);
    $('sound-state').textContent = soundEnabled ? 'Увімк' : 'Вимк';
    if (soundEnabled) playGentleTone(432);
  });

  $('btn-toggle-noise').addEventListener('click', () => {
    if (noiseEnabled) stopAmbientNoise();
    else startAmbientNoise();
  });

  function exitExerciseToHome() {
    activeSession = null;
    stopAllExerciseActivity();
    showView('home');
  }

  $('btn-breath-back').addEventListener('click', exitExerciseToHome);
  $('btn-breath-finish').addEventListener('click', () => goToOutcome(false));

  // Grounding 5-4-3-2-1 controls
  $('btn-grounding-back').addEventListener('click', exitExerciseToHome);
  $('btn-grounding-skip').addEventListener('click', () => advanceGroundingStep());
  $('btn-grounding-finish').addEventListener('click', () => goToOutcome(false));

  // Thought Dump controls
  $('btn-dump-back').addEventListener('click', exitExerciseToHome);
  $('btn-dump-finish').addEventListener('click', () => goToOutcome(false));

  document.querySelectorAll('.dump-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const input = $('dump-input');
      const val = input.value.trim();
      const label = chip.textContent.trim();
      dumpPromptTags.add(label);
      input.value = val ? `${val}; ${label.toLowerCase()}` : label;
      input.focus();
    });
  });

  document.querySelectorAll('.dump-level').forEach((btn) => {
    btn.addEventListener('click', () => {
      const level = Number(btn.dataset.dumpLevel);
      dumpMoodLevel = dumpMoodLevel === level ? null : level;
      document.querySelectorAll('.dump-level').forEach((b) => {
        b.classList.toggle('selected', dumpMoodLevel === Number(b.dataset.dumpLevel));
      });
      triggerVibrate([15]);
    });
  });

  $('btn-dump-release').addEventListener('click', () => {
    if (dumpReleasing) return;
    const input = $('dump-input');
    const text = input.value.trim();
    if (!text) {
      input.placeholder = 'Напиши хоча б кілька слів або обери підказку нижче...';
      input.focus();
      return;
    }

    dumpReleasing = true;
    const todayKey = toDateKey(new Date());
    const entries = getMoodEntries();
    entries.unshift({
      id: Date.now(),
      dateKey: todayKey,
      time: new Date().toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' }),
      level: dumpMoodLevel,
      tags: dumpPromptTags.size > 0 ? Array.from(dumpPromptTags) : ['Вивантаження думок'],
      note: text
    });
    saveJSON(STORAGE_MOOD, entries.slice(0, 120));
    selectedDateKey = todayKey;
    const nowDate = new Date();
    calYear = nowDate.getFullYear();
    calMonth = nowDate.getMonth();
    renderMoodView();

    $('dump-card').classList.add('dissolving');
    triggerVibrate([35, 45, 35]);
    const status = $('dump-status');
    status.textContent = 'Думку збережено в календар — зараз вона не керує тобою ✓';
    status.classList.remove('hidden');

    clearTimeout(dumpReleaseTimer);
    dumpReleaseTimer = setTimeout(() => {
      dumpReleaseTimer = null;
      dumpReleasing = false;
      input.value = '';
      $('dump-card').classList.remove('dissolving');
      goToOutcome(true);
    }, 950);
  });

  // Micro-reset controls
  $('btn-micro-back').addEventListener('click', exitExerciseToHome);

  document.querySelectorAll('.micro-item').forEach((item) => {
    item.addEventListener('click', () => {
      const done = item.classList.toggle('done');
      item.querySelector('.micro-box').textContent = done ? '✓' : '';
      triggerVibrate([20]);
    });
  });

  $('btn-micro-done').addEventListener('click', () => goToOutcome(true));

  // Outcome rating & flow continuation
  document.querySelectorAll('.outcome-btn').forEach((btn) => {
    btn.addEventListener('click', () => saveOutcomeRating(btn.dataset.rating));
  });

  $('btn-outcome-skip-home').addEventListener('click', () => {
    activeSession = null;
    showView('home');
  });

  $('btn-outcome-home').addEventListener('click', () => {
    showView('home');
  });

  $('btn-outcome-mood').addEventListener('click', () => {
    renderMoodView();
    showView('mood');
    openCheckinModal(toDateKey(new Date()));
  });

  $('btn-series-restart').addEventListener('click', () => {
    startAdaptiveChain(currentEntryAction, currentEntryLabel);
  });

  $('btn-series-home').addEventListener('click', () => {
    showView('home');
  });

  // Bottom tabs
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      if (tab === 'mood') renderMoodView();
      showView(tab);
    });
  });

  // Calendar navigation
  $('btn-cal-prev').addEventListener('click', () => {
    calMonth -= 1;
    if (calMonth < 0) {
      calMonth = 11;
      calYear -= 1;
    }
    renderCalendar();
  });

  $('btn-cal-next').addEventListener('click', () => {
    calMonth += 1;
    if (calMonth > 11) {
      calMonth = 0;
      calYear += 1;
    }
    renderCalendar();
  });

  $('btn-quick-add-selected').addEventListener('click', () => openCheckinModal(selectedDateKey));

  // Compose FAB & Check-in Sheet
  if (fabBtn) {
    fabBtn.addEventListener('click', () => {
      const target = views.mood.classList.contains('active')
        ? selectedDateKey
        : toDateKey(new Date());
      openCheckinModal(target);
    });
  }

  $('btn-close-checkin').addEventListener('click', closeCheckinModal);
  $('modal-checkin').addEventListener('click', (e) => {
    if (e.target === $('modal-checkin')) closeCheckinModal();
  });

  document.querySelectorAll('#modal-checkin .mood-level').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedMoodLevel = Number(btn.dataset.level);
      document.querySelectorAll('#modal-checkin .mood-level').forEach((b) => {
        b.classList.toggle('selected', b === btn);
      });
      triggerVibrate([15]);
    });
  });

  document.querySelectorAll('.tag-chip[data-tag]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const tag = chip.dataset.tag;
      if (selectedTags.has(tag)) selectedTags.delete(tag);
      else selectedTags.add(tag);
      chip.classList.toggle('selected', selectedTags.has(tag));
    });
  });

  $('btn-save-mood').addEventListener('click', () => {
    const msg = $('mood-save-msg');
    if (!selectedMoodLevel) {
      msg.textContent = 'Спочатку обери рівень від 1 до 5.';
      return;
    }
    const entries = getMoodEntries();
    entries.unshift({
      id: Date.now(),
      dateKey: checkinTargetDateKey,
      time: new Date().toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' }),
      level: selectedMoodLevel,
      tags: Array.from(selectedTags)
    });
    saveJSON(STORAGE_MOOD, entries.slice(0, 120));

    selectedDateKey = checkinTargetDateKey;
    const [y, m] = checkinTargetDateKey.split('-').map(Number);
    calYear = y;
    calMonth = m - 1;

    closeCheckinModal();
    renderMoodView();
    showToast('Записано у календар ✓');
  });

  // Initial render & Service Worker
  renderMoodView();
  renderPersonalEfficacy();
  showView('home');

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // Ignore if opened via file://
      });
    });
  }
})();
