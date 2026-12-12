declare global {
  interface Window {
    webkitAudioContext?: typeof AudioContext;
  }
}

type AudioContextFactory = () => AudioContext | null;
const browserAudioContext: AudioContextFactory = () => {
  const Audio = window.AudioContext ?? window.webkitAudioContext;
  return Audio ? new Audio() : null;
};

export class SharedBellAudio {
  private context: AudioContext | null = null;
  constructor(
    private createContext: AudioContextFactory = browserAudioContext,
  ) {}
  private ringingUntil = 0;
  async resume() {
    try {
      const context = (this.context ??= this.createContext());
      if (context?.state === "suspended") await context.resume();
    } catch {
      // Audio may be unavailable or denied until a later user gesture.
    }
  }
  ding() {
    const context = this.context;
    if (
      !context ||
      context.state !== "running" ||
      context.currentTime < this.ringingUntil
    )
      return;
    // Consecutive deltas for one burst must not stack identical tones.
    this.ringingUntil = context.currentTime + 0.18;
    const oscillator = context.createOscillator(),
      gain = context.createGain();
    oscillator.frequency.value = 880;
    gain.gain.setValueAtTime(0.12, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, this.ringingUntil);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(this.ringingUntil);
  }
}

export const bellAudio = new SharedBellAudio();
