(() => {
  const setupScreen = document.getElementById('setup-screen');
  const runScreen = document.getElementById('run-screen');
  const doneScreen = document.getElementById('done-screen');

  const setupForm = document.getElementById('setup-form');
  const phaseLabel = document.getElementById('phaseLabel');
  const intervalCounter = document.getElementById('intervalCounter');
  const timeDisplay = document.getElementById('timeDisplay');
  const ringFill = document.getElementById('ringFill');
  const dotsEl = document.getElementById('dots');
  const pauseBtn = document.getElementById('pauseBtn');
  const stopBtn = document.getElementById('stopBtn');
  const restartBtn = document.getElementById('restartBtn');
  const flashOverlay = document.getElementById('flashOverlay');
  const summaryEl = document.getElementById('summary');

  const RING_CIRCUMFERENCE = 2 * Math.PI * 108;

  let audioCtx = null;
  let wakeLock = null;
  let keepAliveOsc = null;
  let keepAliveGain = null;

  let plan = null;
  let phaseIndex = 0;
  let phases = [];
  let phaseEndAt = 0;
  let phaseDurationMs = 0;
  let remainingAtPause = null;
  let tickHandle = null;
  let isPaused = false;

  function showScreen(el) {
    [setupScreen, runScreen, doneScreen].forEach(s => s.classList.add('hidden'));
    el.classList.remove('hidden');
  }

  // ---------- Steppers & live inputs ----------

  function clampInput(input) {
    const min = input.min !== '' ? Number(input.min) : -Infinity;
    const max = input.max !== '' ? Number(input.max) : Infinity;
    let val = parseInt(input.value, 10);
    if (Number.isNaN(val)) val = min !== -Infinity ? min : 0;
    val = Math.min(max, Math.max(min, val));
    input.value = val;
  }

  document.querySelectorAll('.stepper').forEach((stepper) => {
    const input = stepper.querySelector('.stepper-value');
    const step = Number(stepper.dataset.step) || 1;

    stepper.querySelectorAll('.stepper-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        clampInput(input);
        const dir = btn.dataset.action === 'inc' ? 1 : -1;
        input.value = Number(input.value) + dir * step;
        clampInput(input);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });

    input.addEventListener('change', () => {
      clampInput(input);
      updateSummary();
    });
    input.addEventListener('input', updateSummary);
  });

  function formatTime(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function updateSummary() {
    const p = readPlanFromForm();
    const workTotal = p.numIntervals * p.intervalMs;
    const restTotal = p.restMs * Math.max(0, p.numIntervals - 1);
    summaryEl.textContent = `Gesamtdauer: ${formatTime(workTotal + restTotal)}`;
  }

  // ---------- Audio / vibration / wake lock / flash ----------

  function ensureAudioContext() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
  }

  // iOS Safari suspends an idle AudioContext, and resuming it only works
  // reliably from a direct user gesture - not from a setInterval callback.
  // Keeping a near-silent oscillator running for the whole session prevents
  // the context from ever going idle, so beeps at interval end still play.
  function startAudioKeepAlive() {
    stopAudioKeepAlive();
    keepAliveOsc = audioCtx.createOscillator();
    keepAliveGain = audioCtx.createGain();
    keepAliveGain.gain.value = 0.00001;
    keepAliveOsc.frequency.value = 20;
    keepAliveOsc.connect(keepAliveGain).connect(audioCtx.destination);
    keepAliveOsc.start();
  }

  function stopAudioKeepAlive() {
    if (keepAliveOsc) {
      keepAliveOsc.stop();
      keepAliveOsc.disconnect();
      keepAliveGain.disconnect();
      keepAliveOsc = null;
      keepAliveGain = null;
    }
  }

  function playBeep() {
    if (!plan.sound) return;
    ensureAudioContext();
    const now = audioCtx.currentTime;
    [0, 0.18].forEach((offset) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.5, now + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.15);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.16);
    });
  }

  function doVibrate() {
    if (!plan.vibrate) return;
    if (navigator.vibrate) {
      navigator.vibrate([250, 100, 250]);
    }
  }

  function flashScreen() {
    flashOverlay.classList.remove('flash');
    void flashOverlay.offsetWidth;
    flashOverlay.classList.add('flash');
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator) {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (e) {
      wakeLock = null;
    }
  }

  function releaseWakeLock() {
    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !runScreen.classList.contains('hidden') && !isPaused) {
      requestWakeLock();
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume();
      }
    }
  });

  // ---------- Timer core ----------

  function buildPhases(p) {
    const list = [];
    for (let i = 1; i <= p.numIntervals; i++) {
      list.push({ type: 'interval', durationMs: p.intervalMs, intervalNumber: i });
      if (p.restMs > 0 && i < p.numIntervals) {
        list.push({ type: 'rest', durationMs: p.restMs, intervalNumber: i });
      }
    }
    return list;
  }

  function buildDots() {
    dotsEl.innerHTML = '';
    if (plan.numIntervals > 40) return; // avoid clutter for very high counts
    for (let i = 0; i < plan.numIntervals; i++) {
      const seg = document.createElement('span');
      seg.className = 'seg';
      seg.dataset.interval = String(i + 1);
      dotsEl.appendChild(seg);
    }
  }

  function updateDots(phase) {
    if (plan.numIntervals > 40) return;
    const segs = dotsEl.querySelectorAll('.seg');
    segs.forEach((seg) => {
      const n = Number(seg.dataset.interval);
      seg.classList.remove('current', 'done');
      if (n < phase.intervalNumber) {
        seg.classList.add('done');
      } else if (n === phase.intervalNumber) {
        seg.classList.add(phase.type === 'interval' ? 'current' : 'done');
      }
    });
  }

  function updateDisplay(remainingMs) {
    const phase = phases[phaseIndex];
    timeDisplay.textContent = formatTime(remainingMs);
    intervalCounter.textContent = `${phase.intervalNumber} / ${plan.numIntervals}`;

    if (phase.type === 'rest') {
      phaseLabel.textContent = 'Pause';
      runScreen.classList.add('rest');
    } else {
      phaseLabel.textContent = 'Intervall';
      runScreen.classList.remove('rest');
    }

    const elapsed = phaseDurationMs - remainingMs;
    const pct = phaseDurationMs > 0 ? Math.min(1, elapsed / phaseDurationMs) : 0;
    ringFill.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - pct));

    updateDots(phase);
  }

  function clearTick() {
    if (tickHandle) {
      clearInterval(tickHandle);
      tickHandle = null;
    }
  }

  function startPhase(index) {
    phaseIndex = index;
    const phase = phases[phaseIndex];
    phaseDurationMs = phase.durationMs;
    phaseEndAt = Date.now() + phaseDurationMs;
    updateDisplay(phaseDurationMs);
    clearTick();
    tickHandle = setInterval(tick, 200);
  }

  function tick() {
    const remaining = phaseEndAt - Date.now();
    if (remaining <= 0) {
      advancePhase();
      return;
    }
    updateDisplay(remaining);
  }

  function advancePhase() {
    playBeep();
    doVibrate();
    flashScreen();

    const nextIndex = phaseIndex + 1;
    if (nextIndex >= phases.length) {
      clearTick();
      releaseWakeLock();
      stopAudioKeepAlive();
      showScreen(doneScreen);
      return;
    }
    startPhase(nextIndex);
  }

  function readPlanFromForm() {
    const numIntervals = parseInt(document.getElementById('numIntervals').value, 10) || 1;
    const durMin = parseInt(document.getElementById('durMin').value, 10) || 0;
    const durSec = parseInt(document.getElementById('durSec').value, 10) || 0;
    const restMin = parseInt(document.getElementById('restMin').value, 10) || 0;
    const restSec = parseInt(document.getElementById('restSec').value, 10) || 0;
    const sound = document.getElementById('soundOn').checked;
    const vibrate = document.getElementById('vibrateOn').checked;

    const intervalMs = Math.max(1, durMin * 60 + durSec) * 1000;
    const restMs = Math.max(0, restMin * 60 + restSec) * 1000;

    return { numIntervals: Math.max(1, numIntervals), intervalMs, restMs, sound, vibrate };
  }

  setupForm.addEventListener('submit', (e) => {
    e.preventDefault();
    document.querySelectorAll('.stepper-value').forEach(clampInput);
    plan = readPlanFromForm();
    phases = buildPhases(plan);
    ensureAudioContext();
    if (plan.sound) startAudioKeepAlive();
    requestWakeLock();
    buildDots();
    showScreen(runScreen);
    isPaused = false;
    setPauseButtonState(false);
    startPhase(0);
  });

  const pauseIcon = document.getElementById('pauseIcon');
  const playIcon = document.getElementById('playIcon');
  const pauseBtnText = document.getElementById('pauseBtnText');

  function setPauseButtonState(paused) {
    pauseIcon.classList.toggle('hidden', paused);
    playIcon.classList.toggle('hidden', !paused);
    pauseBtnText.textContent = paused ? 'Weiter' : 'Pause';
  }

  pauseBtn.addEventListener('click', () => {
    if (!isPaused) {
      isPaused = true;
      remainingAtPause = phaseEndAt - Date.now();
      clearTick();
      setPauseButtonState(true);
      releaseWakeLock();
    } else {
      isPaused = false;
      phaseEndAt = Date.now() + remainingAtPause;
      tickHandle = setInterval(tick, 200);
      setPauseButtonState(false);
      requestWakeLock();
    }
  });

  stopBtn.addEventListener('click', () => {
    clearTick();
    releaseWakeLock();
    stopAudioKeepAlive();
    showScreen(setupScreen);
  });

  restartBtn.addEventListener('click', () => {
    showScreen(setupScreen);
  });

  updateSummary();

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }
})();
