/* SoundBridge Gapless Audio Engine — Sample-Accurate Single AudioContext Mixer.
 *
 * Eliminates HTML5 <audio> MediaPlayer switching cuts, MP3 frame-seek jitter, and
 * setInterval fade stutter on Android WebView / Chrome by scheduling Song A ->
 * Bridge -> Song B on ONE hardware AudioContext.currentTime clock with equal-power
 * cosine/sine GainNode curves and a gentle master soft limiter!
 */
(function (global) {
  "use strict";

  function makeEqualPowerCurve(fadeIn, len = 64) {
    const c = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const u = i / Math.max(1, len - 1);
      c[i] = fadeIn ? Math.sin(0.5 * Math.PI * u) : Math.cos(0.5 * Math.PI * u);
    }
    return c;
  }
  const FADE_IN = makeEqualPowerCurve(true, 64);
  const FADE_OUT = makeEqualPowerCurve(false, 64);

  class GaplessEngine {
    constructor() {
      this.ctx = null;
      this.master = null;
      this.comp = null;
      this.active = null; // { src, gain, buf, startCtxTime, startOffsetSec, phase, onEnd }
      this.queued = [];   // scheduled future nodes so stop/seek can cancel cleanly
      this.onPhaseSwap = null; // callback({ phase, buf, startOffsetSec, startCtxTime })
      this._timers = [];
    }

    ensureContext() {
      if (!this.ctx) {
        const AC = global.AudioContext || global.webkitAudioContext;
        this.ctx = new AC({ latencyHint: "playback" });
        this.comp = this.ctx.createDynamicsCompressor();
        this.comp.threshold.value = -2.0;
        this.comp.knee.value = 12.0;
        this.comp.ratio.value = 4.0;
        this.comp.attack.value = 0.005;
        this.comp.release.value = 0.12;
        this.master = this.ctx.createGain();
        this.master.gain.value = 1.0;
        this.comp.connect(this.master);
        this.master.connect(this.ctx.destination);
      }
      if (this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }

    _clearTimers() {
      while (this._timers.length) clearTimeout(this._timers.pop());
    }

    _cancelQueued() {
      this._clearTimers();
      const now = this.ctx ? this.ctx.currentTime : 0;
      for (const node of this.queued) {
        try { node.gain.gain.cancelScheduledValues(now); node.gain.gain.setValueAtTime(0, now); } catch (_) {}
        try { node.src.stop(now + 0.01); } catch (_) {}
      }
      this.queued = [];
    }

    playBuffer(buffer, startSec = 0, fadeSec = 0.05, phase = "track") {
      const ctx = this.ensureContext();
      this._cancelQueued();
      const now = ctx.currentTime + 0.015;
      const offset = Math.max(0, Math.min(startSec || 0, Math.max(0, buffer.duration - 0.1)));

      // Smoothly de-click previous active source (ZERO hard cut!)
      if (this.active) {
        const old = this.active;
        try {
          old.gain.gain.cancelScheduledValues(now);
          old.gain.gain.setValueAtTime(Math.max(0.0001, old.gain.gain.value), now);
          old.gain.gain.linearRampToValueAtTime(0, now + fadeSec);
          old.src.stop(now + fadeSec + 0.02);
        } catch (_) {}
      }

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0, now);
      gain.gain.setValueCurveAtTime(FADE_IN, now, fadeSec);
      src.connect(gain);
      gain.connect(this.comp);
      src.start(now, offset);

      this.active = {
        src,
        gain,
        buf: buffer,
        startCtxTime: now,
        startOffsetSec: offset,
        phase
      };
      return this.active;
    }

    /* Schedule Song A -> Bridge -> Song B on ONE hardware AudioContext clock (zero cuts!).
     * Pass triggerCtxTime = null to trigger immediately (smooth 80ms crossfade).
     */
    scheduleBridgeChain(triggerInSec, bridgeBuf, bridgeOffsetSec, nextBuf, nextResumeSec, xfSec = 0.08, meta = null) {
      const ctx = this.ensureContext();
      this._cancelQueued();
      const now = ctx.currentTime;
      const safeDelay = Math.max(0.02, triggerInSec);
      const tBridge = now + safeDelay;
      const bOff = Math.max(0, Math.min(bridgeOffsetSec || 0, Math.max(0, bridgeBuf.duration - 0.25)));
      const bDur = Math.max(0.2, bridgeBuf.duration - bOff);
      const nOff = Math.max(0, Math.min(nextResumeSec || 0, Math.max(0, nextBuf.duration - 0.25)));
      const xf = Math.min(xfSec, 0.14, bDur * 0.2);

      // 1. Schedule Song A fade-out right at tBridge (sample-accurate!)
      if (this.active) {
        try {
          this.active.gain.gain.cancelScheduledValues(tBridge);
          this.active.gain.gain.setValueAtTime(1.0, Math.max(now, tBridge - 0.005));
          this.active.gain.gain.setValueCurveAtTime(FADE_OUT, tBridge, xf);
          this.active.src.stop(tBridge + xf + 0.02);
        } catch (_) {}
      }

      // 2. Schedule Bridge Buffer right at tBridge with equal-power fade-in & fade-out
      const bSrc = ctx.createBufferSource();
      bSrc.buffer = bridgeBuf;
      const bGain = ctx.createGain();
      bGain.gain.setValueAtTime(0.0, tBridge);
      bGain.gain.setValueCurveAtTime(FADE_IN, tBridge, xf);
      const tNext = tBridge + bDur - xf;
      bGain.gain.setValueAtTime(1.0, Math.max(tBridge + xf, tNext - 0.005));
      bGain.gain.setValueCurveAtTime(FADE_OUT, tNext, xf);
      bSrc.connect(bGain);
      bGain.connect(this.comp);
      bSrc.start(tBridge, bOff);
      bSrc.stop(tNext + xf + 0.02);

      // 3. Schedule Song B right at tNext starting at EXACT b_resume_sec!
      const nSrc = ctx.createBufferSource();
      nSrc.buffer = nextBuf;
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.0, tNext);
      nGain.gain.setValueCurveAtTime(FADE_IN, tNext, xf);
      nSrc.connect(nGain);
      nGain.connect(this.comp);
      nSrc.start(tNext, nOff);

      const bEntry = { src: bSrc, gain: bGain, buf: bridgeBuf, startCtxTime: tBridge, startOffsetSec: bOff, phase: "bridging", meta };
      const nEntry = { src: nSrc, gain: nGain, buf: nextBuf, startCtxTime: tNext, startOffsetSec: nOff, phase: "track", meta };
      this.queued.push(bEntry, nEntry);

      // Pure UI phase callbacks (audio itself is ALREADY locked on the hardware clock!)
      this._timers.push(setTimeout(() => {
        this.active = bEntry;
        if (this.onPhaseSwap) this.onPhaseSwap({ phase: "bridging", meta });
      }, Math.max(0, Math.round((tBridge - ctx.currentTime) * 1000))));

      this._timers.push(setTimeout(() => {
        this.active = nEntry;
        this.queued = [];
        if (this.onPhaseSwap) this.onPhaseSwap({ phase: "track", meta });
      }, Math.max(10, Math.round((tNext - ctx.currentTime) * 1000))));

      return { tBridge, tNext };
    }

    /* Schedule direct gapless crossfade (no separate bridge buffer) — used for custom clip endings. */
    scheduleDirectCrossfade(triggerInSec, nextBuf, nextStartSec = 0, xfSec = 0.25, meta = null) {
      const ctx = this.ensureContext();
      this._cancelQueued();
      const tX = ctx.currentTime + Math.max(0.02, triggerInSec);
      const nOff = Math.max(0, Math.min(nextStartSec || 0, Math.max(0, nextBuf.duration - 0.2)));
      if (this.active) {
        try {
          this.active.gain.gain.cancelScheduledValues(tX);
          this.active.gain.gain.setValueAtTime(1.0, Math.max(ctx.currentTime, tX - 0.005));
          this.active.gain.gain.setValueCurveAtTime(FADE_OUT, tX, xfSec);
          this.active.src.stop(tX + xfSec + 0.02);
        } catch (_) {}
      }
      const nSrc = ctx.createBufferSource();
      nSrc.buffer = nextBuf;
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.0, tX);
      nGain.gain.setValueCurveAtTime(FADE_IN, tX, xfSec);
      nSrc.connect(nGain);
      nGain.connect(this.comp);
      nSrc.start(tX, nOff);

      const nEntry = { src: nSrc, gain: nGain, buf: nextBuf, startCtxTime: tX, startOffsetSec: nOff, phase: "track", meta };
      this.queued.push(nEntry);
      this._timers.push(setTimeout(() => {
        this.active = nEntry;
        this.queued = [];
        if (this.onPhaseSwap) this.onPhaseSwap({ phase: "track", meta });
      }, Math.max(10, Math.round((tX - ctx.currentTime) * 1000))));
    }

    getPlayhead() {
      if (!this.active || !this.ctx) return { phase: "idle", currentTime: 0, duration: 0 };
      const elapsed = Math.max(0, this.ctx.currentTime - this.active.startCtxTime);
      const dur = this.active.buf ? this.active.buf.duration : 0;
      return {
        phase: this.active.phase,
        currentTime: Math.min(dur, this.active.startOffsetSec + elapsed),
        duration: dur
      };
    }

    seek(sec) {
      if (!this.active || !this.active.buf) return;
      this.playBuffer(this.active.buf, sec, 0.035, this.active.phase);
    }

    stop() {
      this._cancelQueued();
      if (this.active && this.ctx) {
        const now = this.ctx.currentTime;
        const old = this.active;
        try {
          old.gain.gain.cancelScheduledValues(now);
          old.gain.gain.setValueAtTime(Math.max(0.0001, old.gain.gain.value), now);
          old.gain.gain.linearRampToValueAtTime(0, now + 0.06);
          old.src.stop(now + 0.08);
        } catch (_) {}
      }
      this.active = null;
    }
  }

  global.SoundBridgeGapless = new GaplessEngine();
})(window);
