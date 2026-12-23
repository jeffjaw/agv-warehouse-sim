/**
 * Lightweight procedural Web Audio synthesizer for crisp industrial UI & logistics feedback.
 * Zero external audio files; gracefully unlocks on first user gesture.
 */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private enabled = true;
  private lastEventTime = 0;

  isEnabled(): boolean {
    return this.enabled;
  }

  toggle(): boolean {
    this.enabled = !this.enabled;
    return this.enabled;
  }

  private ensureContext(): AudioContext | null {
    if (!this.enabled) return null;
    if (!this.ctx && typeof window !== 'undefined' && 'AudioContext' in window) {
      this.ctx = new AudioContext();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private playTone(
    freq: number,
    duration: number,
    type: OscillatorType,
    volume: number,
    freqEnd?: number
  ): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (freqEnd !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(freqEnd, now + duration);
    }

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(volume, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  playPlace(): void {
    this.playTone(320, 0.06, 'triangle', 0.08, 480);
  }

  playRoad(): void {
    this.playTone(420, 0.045, 'sine', 0.05, 520);
  }

  playDelete(): void {
    this.playTone(240, 0.07, 'sawtooth', 0.05, 130);
  }

  playHandoff(): void {
    const now = performance.now();
    if (now - this.lastEventTime < 140) return;
    this.lastEventTime = now;
    this.playTone(540, 0.055, 'triangle', 0.04, 680);
  }

  playDeliver(): void {
    const now = performance.now();
    if (now - this.lastEventTime < 180) return;
    this.lastEventTime = now;
    this.playTone(587.33, 0.09, 'sine', 0.055, 880);
  }

  playAlert(): void {
    this.playTone(340, 0.16, 'sawtooth', 0.05, 260);
  }

  playSuccess(): void {
    this.playTone(523.25, 0.12, 'triangle', 0.08, 659.25);
    setTimeout(() => this.playTone(659.25, 0.14, 'triangle', 0.08, 783.99), 110);
    setTimeout(() => this.playTone(783.99, 0.24, 'triangle', 0.09, 1046.5), 220);
  }
}
