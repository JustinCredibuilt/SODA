/**
 * Sounds, synthesized in the browser with the Web Audio API. The startup chime is an
 * original composition: a warm D-flat major 9 pad that swells under a rising bell arpeggio,
 * with a little generated reverb. If the server provides /startup-sound (SODA_STARTUP_SOUND),
 * that file is played instead.
 */

const KEY = "soda.sound";
let ctx: AudioContext | null = null;

export function soundEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}
export function setSoundEnabled(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    /* storage unavailable */
  }
}

/** Create/resume the audio context. Call from a click handler so the browser allows sound. */
export function unlockAudio(): AudioContext | null {
  try {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") void ctx.resume();
    return ctx;
  } catch {
    return null;
  }
}

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

function reverb(ac: AudioContext, seconds: number, decay: number): ConvolverNode {
  const len = Math.floor(ac.sampleRate * seconds);
  const buf = ac.createBuffer(2, len, ac.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** decay;
  }
  const c = ac.createConvolver();
  c.buffer = buf;
  return c;
}

function bell(ac: AudioContext, out: AudioNode, midi: number, t: number, level: number, length = 2.2) {
  const f = hz(midi);
  const car = ac.createOscillator();
  const mod = ac.createOscillator();
  const modGain = ac.createGain();
  const amp = ac.createGain();
  car.frequency.value = f;
  mod.frequency.value = f * 3.5;
  modGain.gain.setValueAtTime(f * 1.6, t);
  modGain.gain.exponentialRampToValueAtTime(f * 0.05, t + length * 0.7);
  amp.gain.setValueAtTime(0.0001, t);
  amp.gain.exponentialRampToValueAtTime(level, t + 0.01);
  amp.gain.exponentialRampToValueAtTime(0.0001, t + length);
  mod.connect(modGain).connect(car.frequency);
  car.connect(amp).connect(out);
  car.start(t);
  mod.start(t);
  car.stop(t + length + 0.05);
  mod.stop(t + length + 0.05);
}

function pad(ac: AudioContext, out: AudioNode, notes: number[], t: number, dur: number) {
  const filter = ac.createBiquadFilter();
  filter.type = "lowpass";
  filter.Q.value = 0.7;
  filter.frequency.setValueAtTime(350, t);
  filter.frequency.exponentialRampToValueAtTime(2400, t + dur * 0.45);
  filter.frequency.exponentialRampToValueAtTime(600, t + dur);
  const amp = ac.createGain();
  amp.gain.setValueAtTime(0.0001, t);
  amp.gain.exponentialRampToValueAtTime(0.16, t + 0.7);
  amp.gain.setValueAtTime(0.16, t + dur * 0.5);
  amp.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  filter.connect(amp).connect(out);
  for (const n of notes) {
    for (const detune of [-7, 6]) {
      const o = ac.createOscillator();
      o.type = "sawtooth";
      o.frequency.value = hz(n);
      o.detune.value = detune;
      const g = ac.createGain();
      g.gain.value = 0.18 / notes.length;
      o.connect(g).connect(filter);
      o.start(t);
      o.stop(t + dur + 0.1);
    }
  }
}

function chime(ac: AudioContext) {
  const t = ac.currentTime + 0.05;
  const master = ac.createGain();
  master.gain.value = 0.55;
  const wet = ac.createGain();
  wet.gain.value = 0.35;
  const rv = reverb(ac, 2.8, 2.5);
  master.connect(ac.destination);
  master.connect(rv).connect(wet).connect(ac.destination);

  // Db major 9 pad (Db2, Ab2, F3, C4, Eb4), swelling then fading.
  pad(ac, master, [37, 44, 53, 60, 63], t, 4.2);
  // Rising arpeggio, then a two-note answer.
  const arp = [68, 73, 75, 77, 80, 84];
  arp.forEach((n, i) => bell(ac, master, n, t + 0.25 + i * 0.13, 0.16 - i * 0.012));
  bell(ac, master, 82, t + 1.35, 0.1, 2.6);
  bell(ac, master, 85, t + 1.62, 0.12, 3.0);
  // Low bloom under the last note.
  bell(ac, master, 49, t + 1.62, 0.12, 3.2);
}

/** Startup sound. Uses the server's custom file if configured, else the built-in chime. */
export async function playStartup(customUrl: string | null): Promise<void> {
  if (!soundEnabled()) return;
  if (customUrl) {
    try {
      const a = new Audio(customUrl);
      a.volume = 0.8;
      await a.play();
      return;
    } catch {
      /* fall back to the chime */
    }
  }
  const ac = unlockAudio();
  if (!ac) return;
  if (ac.state !== "running") {
    // Autoplay blocked (no click yet). Skip quietly rather than nag.
    await Promise.race([ac.resume(), new Promise((r) => setTimeout(r, 150))]);
    if ((ac.state as string) !== "running") return;
  }
  chime(ac);
}

/** Short two-tone alert for error dialogs. */
export function playDing(): void {
  if (!soundEnabled()) return;
  const ac = unlockAudio();
  if (!ac || ac.state !== "running") return;
  const t = ac.currentTime + 0.01;
  const g = ac.createGain();
  g.gain.value = 0.5;
  g.connect(ac.destination);
  bell(ac, g, 81, t, 0.18, 0.6);
  bell(ac, g, 76, t + 0.11, 0.16, 0.9);
}
