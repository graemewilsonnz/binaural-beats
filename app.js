class NoiseGenerator {
  constructor(context) {
    this.context = context;
    this.source = null;
    this.filter = null;
    this.gain = null;
  }

  createNoiseBuffer(type, duration = 2) {
    const sampleRate = this.context.sampleRate;
    const length = sampleRate * duration;
    const buffer = this.context.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    let lastOut = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      switch (type) {
        case 'pink':
          lastOut = 0.98 * lastOut + 0.02 * white;
          data[i] = lastOut * 2;
          break;
        case 'brown':
          lastOut = (lastOut + 0.02 * white) / 1.02;
          data[i] = lastOut * 3.5;
          break;
        default: // white
          data[i] = white;
      }
    }
    return buffer;
  }

  start(type, mix, master) {
    this.stop();
    if (type === 'off' || mix <= 0) return;
    const buffer = this.createNoiseBuffer(type);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.loop = true;

    const filter = this.context.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = {
      pink: 2200,
      brown: 1800,
      white: 4000,
    }[type] || 3000;

    const gain = this.context.createGain();
    gain.gain.value = mix;

    source.connect(filter).connect(gain).connect(master);
    source.start();

    this.source = source;
    this.filter = filter;
    this.gain = gain;
  }

  stop() {
    if (this.source) {
      try { this.source.stop(); } catch (_) { /* noop */ }
    }
    this.source = null;
    this.filter = null;
    this.gain = null;
  }
}

class ProgramPlayer {
  constructor(onSegmentChange) {
    this.context = null;
    this.masterGain = null;
    this.compressor = null;
    this.binaural = null;
    this.isochronic = null;
    this.noise = null;
    this.currentProgram = null;
    this.startOffset = 0;
    this.startTime = 0;
    this.onSegmentChange = onSegmentChange;
    this.segmentTimers = [];
    this.mode = 'binaural';
    this.waveform = 'sine';
    this.smooth = true;
    this.fadeIn = 1;
    this.fadeOut = 1;
    this.isoDepth = 0.6;
    this.isoDuty = 0.5;
    this.carrier = 220;
    this.noiseType = 'off';
    this.noiseMix = 0.1;
    this.volume = 0.7;
  }

  ensureContext() {
    if (!this.context) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      this.context = new AudioContextClass({ latencyHint: 'interactive' });
    }
    if (!this.compressor) {
      this.compressor = this.context.createDynamicsCompressor();
      this.compressor.connect(this.context.destination);
    }
    if (!this.masterGain) {
      this.masterGain = this.context.createGain();
      this.masterGain.gain.value = 0;
      this.masterGain.connect(this.compressor);
    }
    if (!this.noise) {
      this.noise = new NoiseGenerator(this.context);
    }
  }

  get isPlaying() {
    return !!this.binaural || !!this.isochronic;
  }

  stopAllTimers() {
    this.segmentTimers.forEach(clearTimeout);
    this.segmentTimers = [];
  }

  stopNodes(resetOffset = true) {
    this.stopAllTimers();
    [this.binaural?.left, this.binaural?.right, this.isochronic?.tone, this.isochronic?.lfo].forEach(node => {
      if (node) {
        try { node.stop(); } catch (_) { /* noop */ }
      }
    });
    this.binaural = null;
    this.isochronic = null;
    this.noise?.stop();
    if (resetOffset) {
      this.startOffset = 0;
      this.startTime = 0;
      this.currentProgram = null;
    }
  }

  applyFadeIn(startAt) {
    const gain = this.masterGain.gain;
    gain.cancelScheduledValues(0);
    const now = this.context.currentTime;
    gain.setValueAtTime(0, now);
    if (this.fadeIn > 0) {
      gain.linearRampToValueAtTime(this.volume, startAt + this.fadeIn);
    } else {
      gain.setValueAtTime(this.volume, startAt);
    }
  }

  fadeOutAndStop() {
    if (!this.context || !this.masterGain) return;
    const endTime = this.context.currentTime + this.fadeOut;
    const gain = this.masterGain.gain;
    gain.cancelScheduledValues(0);
    gain.setValueAtTime(gain.value, this.context.currentTime);
    if (this.fadeOut > 0) {
      gain.linearRampToValueAtTime(0.0001, endTime);
      setTimeout(() => this.stop(), this.fadeOut * 1000 + 50);
    } else {
      this.stop();
    }
  }

  stop() {
    if (!this.context) return;
    this.stopNodes();
    this.masterGain?.gain.setValueAtTime(0, this.context.currentTime);
  }

  pause() {
    if (!this.context || !this.isPlaying) return;
    const elapsed = this.getElapsed();
    const originalFade = this.fadeOut;
    const gain = this.masterGain.gain;
    const endTime = this.context.currentTime + 0.05;
    gain.cancelScheduledValues(0);
    gain.setValueAtTime(gain.value, this.context.currentTime);
    gain.linearRampToValueAtTime(0.0001, endTime);
    setTimeout(() => this.stopNodes(false), 80);
    this.fadeOut = originalFade;
    this.startOffset = elapsed;
  }

  getElapsed() {
    if (!this.isPlaying || !this.context) return this.startOffset;
    const elapsed = Math.max(0, this.context.currentTime - this.startTime);
    return this.startOffset + elapsed;
  }

  play(program) {
    this.ensureContext();
    this.context.resume();
    const prev = this.currentProgram;
    this.currentProgram = program;
    const resuming = prev === program && this.startOffset > 0;
    if (!resuming) {
      this.startOffset = 0;
    }
    this.stopAllTimers();

    const startAt = this.context.currentTime + 0.05;
    this.startTime = startAt;
    this.applyFadeIn(startAt);

    this.setupNoise();
    this.setupBinaural();
    this.setupIsochronic();

    const { segmentIndex, offsetInSegment } = this.findStartSegment(program, this.startOffset);
    this.scheduleSegments(program, startAt, segmentIndex, offsetInSegment);
  }

  setupNoise() {
    if (!this.noise) return;
    this.noise.start(this.noiseType, this.noiseMix, this.masterGain);
  }

  setupBinaural() {
    if (this.mode === 'isochronic') return;
    const left = this.context.createOscillator();
    const right = this.context.createOscillator();
    left.type = right.type = this.waveform;

    const merger = this.context.createChannelMerger(2);
    left.connect(merger, 0, 0);
    right.connect(merger, 0, 1);
    merger.connect(this.masterGain);

    left.start();
    right.start();
    this.binaural = { left, right };
  }

  createDutyWave(duty) {
    const harmonics = 32;
    const real = new Float32Array(harmonics);
    const imag = new Float32Array(harmonics);
    for (let n = 1; n < harmonics; n++) {
      real[n] = 0;
      imag[n] = (2 / (n * Math.PI)) * Math.sin(n * Math.PI * duty);
    }
    return this.context.createPeriodicWave(real, imag, { disableNormalization: true });
  }

  setupIsochronic() {
    if (this.mode === 'binaural') return;
    const tone = this.context.createOscillator();
    tone.type = this.waveform;

    const pulseGain = this.context.createGain();
    pulseGain.gain.value = 0;

    const shaper = this.context.createWaveShaper();
    const curve = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      curve[i] = (i / 255) * 0.5 + 0.5; // map -1..1 to 0..1
    }
    shaper.curve = curve;

    const lfo = this.context.createOscillator();
    lfo.setPeriodicWave(this.createDutyWave(this.isoDuty));

    const depthGain = this.context.createGain();
    depthGain.gain.value = this.isoDepth;

    const offset = this.context.createConstantSource();
    offset.offset.value = 1 - this.isoDepth;

    lfo.connect(shaper).connect(depthGain).connect(pulseGain.gain);
    offset.connect(pulseGain.gain);

    tone.connect(pulseGain).connect(this.masterGain);

    offset.start();
    lfo.start();
    tone.start();

    this.isochronic = { tone, lfo, pulseGain, depthGain, offset };
  }

  findStartSegment(program, offset) {
    let acc = 0;
    for (let i = 0; i < program.segments.length; i++) {
      const seg = program.segments[i];
      if (offset < acc + seg.durationSec) {
        return { segmentIndex: i, offsetInSegment: offset - acc };
      }
      acc += seg.durationSec;
    }
    return { segmentIndex: 0, offsetInSegment: 0 };
  }

  scheduleSegments(program, startAt, startIndex, offsetInSegment) {
    const segments = program.segments;
    const smooth = this.smooth;
    const setValue = (param, value, time) => {
      param.cancelScheduledValues(time);
      if (smooth) {
        param.setTargetAtTime(value, time, 0.05);
      } else {
        param.setValueAtTime(value, time);
      }
    };

    let currentTime = startAt;
    for (let i = startIndex; i < segments.length; i++) {
      const seg = segments[i];
      const isFirst = i === startIndex;
      const duration = isFirst ? seg.durationSec - offsetInSegment : seg.durationSec;
      const segmentStart = currentTime;
      const beatStart = isFirst && seg.endBeatHz !== undefined && seg.beatHz !== undefined
        ? seg.beatHz + ((seg.endBeatHz - seg.beatHz) * (offsetInSegment / seg.durationSec))
        : seg.beatHz;
      const carrierStart = isFirst && seg.carrierHz && seg.endCarrierHz !== undefined
        ? seg.carrierHz + ((seg.endCarrierHz - seg.carrierHz) * (offsetInSegment / seg.durationSec))
        : (seg.carrierHz || this.carrier);

      const beatEnd = seg.endBeatHz ?? seg.beatHz;
      const carrierEnd = seg.endCarrierHz ?? carrierStart;

      const leftFreq = this.binaural?.left.frequency;
      const rightFreq = this.binaural?.right.frequency;
      const toneFreq = this.isochronic?.tone.frequency;
      if (leftFreq && rightFreq) {
        setValue(leftFreq, carrierStart - beatStart / 2, segmentStart);
        setValue(rightFreq, carrierStart + beatStart / 2, segmentStart);
        if (seg.endBeatHz !== undefined || seg.endCarrierHz !== undefined) {
          const endTime = segmentStart + duration;
          leftFreq.linearRampToValueAtTime((seg.endCarrierHz ?? carrierEnd) - (beatEnd ?? beatStart) / 2, endTime);
          rightFreq.linearRampToValueAtTime((seg.endCarrierHz ?? carrierEnd) + (beatEnd ?? beatStart) / 2, endTime);
        }
      }

      if (toneFreq) {
        setValue(toneFreq, carrierStart, segmentStart);
        if (seg.endCarrierHz !== undefined) {
          toneFreq.linearRampToValueAtTime(carrierEnd, segmentStart + duration);
        }
        const lfoFreq = this.isochronic?.lfo.frequency;
        if (lfoFreq) {
          setValue(lfoFreq, beatStart, segmentStart);
          if (seg.endBeatHz !== undefined) {
            lfoFreq.linearRampToValueAtTime(beatEnd, segmentStart + duration);
          }
        }
      }

      const timer = setTimeout(() => {
        this.onSegmentChange(i + 1 < segments.length ? segments[i + 1] : null);
      }, (segmentStart - startAt + duration) * 1000);
      this.segmentTimers.push(timer);

      if (this.onSegmentChange && i === startIndex) {
        this.onSegmentChange(seg);
      }

      currentTime += duration;
    }
  }
}

const presets = [
  { label: 'Delta', beatHz: 2.5 },
  { label: 'Theta', beatHz: 5 },
  { label: 'Alpha', beatHz: 10 },
  { label: 'Beta', beatHz: 18 },
  { label: 'Gamma', beatHz: 40 },
];

const demoPrograms = {
  sleep: {
    name: 'Sleep Induction',
    segments: [
      { id: crypto.randomUUID(), name: 'Settle', durationSec: 120, beatHz: 12, endBeatHz: 8, carrierHz: 240 },
      { id: crypto.randomUUID(), name: 'Drift', durationSec: 180, beatHz: 8, endBeatHz: 6, carrierHz: 220 },
      { id: crypto.randomUUID(), name: 'Deepening', durationSec: 240, beatHz: 6, endBeatHz: 3.5, carrierHz: 200 },
      { id: crypto.randomUUID(), name: 'Delta nest', durationSec: 300, beatHz: 3.5, endBeatHz: 2.5, carrierHz: 180 },
    ],
  },
  focus: {
    name: 'Focus Builder',
    segments: [
      { id: crypto.randomUUID(), name: 'Ramp in', durationSec: 90, beatHz: 8, endBeatHz: 14, carrierHz: 250 },
      { id: crypto.randomUUID(), name: 'Flow', durationSec: 240, beatHz: 14, carrierHz: 260 },
      { id: crypto.randomUUID(), name: 'Land', durationSec: 90, beatHz: 14, endBeatHz: 10, carrierHz: 240 },
    ],
  },
};

const state = {
  program: structuredClone(demoPrograms.sleep),
  selectedId: null,
  player: null,
};

function formatTime(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function renderPresets() {
  const chips = document.getElementById('presetChips');
  chips.innerHTML = '';
  presets.forEach(p => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.textContent = p.label;
    btn.addEventListener('click', () => {
      document.getElementById('segBeat').value = p.beatHz;
      document.getElementById('segBeatEnd').value = '';
    });
    chips.appendChild(btn);
  });
}

function renderSegmentList() {
  const list = document.getElementById('segmentList');
  list.innerHTML = '';
  state.program.segments.forEach((seg, idx) => {
    const item = document.createElement('div');
    item.className = 'segment-item' + (seg.id === state.selectedId ? ' active' : '');
    const info = document.createElement('div');
    const name = document.createElement('div');
    name.textContent = seg.name;
    const meta = document.createElement('div');
    const sweep = seg.endBeatHz && seg.endBeatHz !== seg.beatHz
      ? `${seg.beatHz}→${seg.endBeatHz} Hz`
      : `${seg.beatHz} Hz`;
    meta.textContent = `${sweep} · ${seg.durationSec}s`;
    meta.className = 'segment-meta';
    info.appendChild(name);
    info.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'segment-actions';

    const selectBtn = document.createElement('button');
    selectBtn.textContent = 'Edit';
    selectBtn.addEventListener('click', () => selectSegment(seg.id));
    actions.appendChild(selectBtn);

    const upBtn = document.createElement('button');
    upBtn.textContent = '▲';
    upBtn.disabled = idx === 0;
    upBtn.addEventListener('click', () => moveSegment(idx, -1));
    actions.appendChild(upBtn);

    const downBtn = document.createElement('button');
    downBtn.textContent = '▼';
    downBtn.disabled = idx === state.program.segments.length - 1;
    downBtn.addEventListener('click', () => moveSegment(idx, 1));
    actions.appendChild(downBtn);

    const delBtn = document.createElement('button');
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => deleteSegment(seg.id));
    actions.appendChild(delBtn);

    item.appendChild(info);
    item.appendChild(actions);
    list.appendChild(item);
  });

  document.getElementById('total').textContent = formatTime(totalDuration());
}

function totalDuration() {
  return state.program.segments.reduce((acc, s) => acc + s.durationSec, 0);
}

function selectSegment(id) {
  state.selectedId = id;
  const seg = state.program.segments.find(s => s.id === id);
  if (!seg) return;
  document.getElementById('editorTitle').textContent = `Edit ${seg.name}`;
  document.getElementById('segName').value = seg.name;
  document.getElementById('segDuration').value = seg.durationSec;
  document.getElementById('segBeat').value = seg.beatHz;
  document.getElementById('segBeatEnd').value = seg.endBeatHz ?? '';
  document.getElementById('segCarrier').value = seg.carrierHz ?? '';
  document.getElementById('segCarrierEnd').value = seg.endCarrierHz ?? '';
  renderSegmentList();
}

function moveSegment(idx, delta) {
  const newIdx = idx + delta;
  if (newIdx < 0 || newIdx >= state.program.segments.length) return;
  const seg = state.program.segments.splice(idx, 1)[0];
  state.program.segments.splice(newIdx, 0, seg);
  renderSegmentList();
}

function deleteSegment(id) {
  const idx = state.program.segments.findIndex(s => s.id === id);
  if (idx === -1) return;
  state.program.segments.splice(idx, 1);
  if (state.selectedId === id) {
    state.selectedId = state.program.segments[0]?.id ?? null;
    if (state.selectedId) selectSegment(state.selectedId);
  }
  renderSegmentList();
}

function addSegment() {
  const newSeg = {
    id: crypto.randomUUID(),
    name: `Segment ${state.program.segments.length + 1}`,
    durationSec: 120,
    beatHz: 8,
    carrierHz: state.player?.carrier ?? 220,
  };
  state.program.segments.push(newSeg);
  selectSegment(newSeg.id);
}

function bindForm() {
  const form = document.getElementById('segmentForm');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const seg = state.program.segments.find(s => s.id === state.selectedId);
    if (!seg) return;
    seg.name = document.getElementById('segName').value || seg.name;
    seg.durationSec = Number(document.getElementById('segDuration').value) || seg.durationSec;
    seg.beatHz = Number(document.getElementById('segBeat').value) || seg.beatHz;
    const beatEnd = document.getElementById('segBeatEnd').value;
    seg.endBeatHz = beatEnd === '' ? undefined : Number(beatEnd);
    const carrier = document.getElementById('segCarrier').value;
    seg.carrierHz = carrier === '' ? undefined : Number(carrier);
    const carrierEnd = document.getElementById('segCarrierEnd').value;
    seg.endCarrierHz = carrierEnd === '' ? undefined : Number(carrierEnd);
    renderSegmentList();
  });
}

function bindControls() {
  const player = new ProgramPlayer((seg) => {
    document.getElementById('nowPlaying').textContent = seg ? `${seg.name} (${seg.beatHz}${seg.endBeatHz ? '→' + seg.endBeatHz : ''} Hz)` : 'Finished';
  });
  state.player = player;

  document.getElementById('playBtn').addEventListener('click', () => {
    player.play(state.program);
  });
  document.getElementById('pauseBtn').addEventListener('click', () => player.pause());
  document.getElementById('stopBtn').addEventListener('click', () => player.fadeOutAndStop());

  const carrierSlider = document.getElementById('carrierSlider');
  const carrierValue = document.getElementById('carrierValue');
  carrierSlider.addEventListener('input', () => {
    carrierValue.textContent = `${carrierSlider.value} Hz`;
    player.carrier = Number(carrierSlider.value);
  });

  const volumeSlider = document.getElementById('volumeSlider');
  const volumeValue = document.getElementById('volumeValue');
  volumeSlider.addEventListener('input', () => {
    volumeValue.textContent = `${Math.round(volumeSlider.value * 100)}%`;
    player.volume = Number(volumeSlider.value);
  });

  document.getElementById('fadeIn').addEventListener('input', (e) => player.fadeIn = Number(e.target.value));
  document.getElementById('fadeOut').addEventListener('input', (e) => player.fadeOut = Number(e.target.value));
  document.getElementById('waveform').addEventListener('change', (e) => player.waveform = e.target.value);
  document.getElementById('smoothToggle').addEventListener('change', (e) => player.smooth = e.target.checked);

  const noiseType = document.getElementById('noiseType');
  const noiseMix = document.getElementById('noiseMix');
  const noiseMixValue = document.getElementById('noiseMixValue');
  noiseType.addEventListener('change', () => player.noiseType = noiseType.value);
  noiseMix.addEventListener('input', () => {
    noiseMixValue.textContent = `${Math.round(noiseMix.value * 100)}%`;
    player.noiseMix = Number(noiseMix.value);
  });

  const mode = document.getElementById('mode');
  mode.addEventListener('change', () => player.mode = mode.value);

  const isoDepth = document.getElementById('isoDepth');
  const isoDepthValue = document.getElementById('isoDepthValue');
  isoDepth.addEventListener('input', () => {
    isoDepthValue.textContent = `${Math.round(isoDepth.value * 100)}%`;
    player.isoDepth = Number(isoDepth.value);
  });

  const isoDuty = document.getElementById('isoDuty');
  const isoDutyValue = document.getElementById('isoDutyValue');
  isoDuty.addEventListener('input', () => {
    isoDutyValue.textContent = `${Math.round(isoDuty.value * 100)}%`;
    player.isoDuty = Number(isoDuty.value);
  });
}

function bindProgramActions() {
  document.getElementById('addSegmentBtn').addEventListener('click', addSegment);
  document.getElementById('exportBtn').addEventListener('click', () => {
    const dialog = document.getElementById('jsonDialog');
    document.getElementById('jsonDialogTitle').textContent = 'Export Program JSON';
    document.getElementById('jsonArea').value = JSON.stringify(state.program, null, 2);
    document.getElementById('jsonLoadBtn').style.display = 'none';
    dialog.showModal();
  });

  document.getElementById('importBtn').addEventListener('click', () => {
    const dialog = document.getElementById('jsonDialog');
    document.getElementById('jsonDialogTitle').textContent = 'Import Program JSON';
    document.getElementById('jsonArea').value = '';
    document.getElementById('jsonLoadBtn').style.display = 'inline-block';
    dialog.showModal();
  });

  document.getElementById('jsonDialog').addEventListener('close', () => {
    document.getElementById('jsonLoadBtn').style.display = 'inline-block';
  });

  document.getElementById('jsonLoadBtn').addEventListener('click', (e) => {
    e.preventDefault();
    const text = document.getElementById('jsonArea').value;
    try {
      const obj = JSON.parse(text);
      if (!obj || !Array.isArray(obj.segments)) throw new Error('Invalid shape');
      obj.segments = obj.segments.map(seg => ({ ...seg, id: seg.id || crypto.randomUUID() }));
      state.program = obj;
      state.selectedId = obj.segments[0]?.id ?? null;
      renderSegmentList();
      if (state.selectedId) selectSegment(state.selectedId);
    } catch (err) {
      alert('Could not load program: ' + err.message);
    }
    document.getElementById('jsonDialog').close();
  });
}

function bindProgress() {
  const elapsed = document.getElementById('elapsed');
  const total = document.getElementById('total');
  const progressFill = document.getElementById('progressFill');
  const nowPlaying = document.getElementById('nowPlaying');

  function step() {
    if (!state.player || !state.player.currentProgram) {
      requestAnimationFrame(step);
      return;
    }
    const totalSec = totalDuration() || 1;
    const elapsedSec = Math.min(totalSec, state.player.getElapsed());
    elapsed.textContent = formatTime(elapsedSec);
    progressFill.style.width = `${(elapsedSec / totalSec) * 100}%`;
    if (elapsedSec >= totalSec) {
      nowPlaying.textContent = 'Finished';
    }
    requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

function initInputs() {
  document.getElementById('carrierSlider').value = state.player?.carrier ?? 220;
  document.getElementById('carrierValue').textContent = `${document.getElementById('carrierSlider').value} Hz`;
  document.getElementById('volumeSlider').value = state.player?.volume ?? 0.7;
  document.getElementById('volumeValue').textContent = `${Math.round(document.getElementById('volumeSlider').value * 100)}%`;
  document.getElementById('fadeIn').value = state.player?.fadeIn ?? 1;
  document.getElementById('fadeOut').value = state.player?.fadeOut ?? 1;
  document.getElementById('noiseMix').value = state.player?.noiseMix ?? 0.1;
  document.getElementById('noiseMixValue').textContent = `${Math.round(document.getElementById('noiseMix').value * 100)}%`;
  document.getElementById('isoDepth').value = state.player?.isoDepth ?? 0.6;
  document.getElementById('isoDepthValue').textContent = `${Math.round(document.getElementById('isoDepth').value * 100)}%`;
  document.getElementById('isoDuty').value = state.player?.isoDuty ?? 0.5;
  document.getElementById('isoDutyValue').textContent = `${Math.round(document.getElementById('isoDuty').value * 100)}%`;
  document.getElementById('noiseType').value = state.player?.noiseType ?? 'off';
  document.getElementById('mode').value = state.player?.mode ?? 'binaural';
  document.getElementById('smoothToggle').checked = state.player?.smooth ?? true;
}

function bootstrap() {
  renderPresets();
  bindControls();
  bindForm();
  bindProgramActions();
  bindProgress();
  initInputs();
  state.selectedId = state.program.segments[0].id;
  selectSegment(state.selectedId);
  renderSegmentList();
}

document.addEventListener('DOMContentLoaded', bootstrap);
