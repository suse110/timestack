/** 极轻量的合成音效，零外部资源 */
let ctx: AudioContext | null = null;
let enabled = true;

export function setSoundEnabled(v: boolean) {
  enabled = v;
}

export function isSoundEnabled() {
  return enabled;
}

/** 浏览器要求先有用户手势才能出声：首次点击/按键时把 AudioContext 解锁。 */
export function unlockSound() {
  try {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") void ctx.resume();
    const buffer = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start(0);
  } catch {
    /* 音频不可用时不影响功能 */
  }
}

function tick(freq: number, dur: number, gain: number) {
  if (!enabled) return;
  try {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") void ctx.resume();
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(freq, t);
    osc.frequency.exponentialRampToValueAtTime(freq * 0.55, t + dur);
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + dur);
  } catch {
    /* 音频不可用时不影响功能 */
  }
}

const two = (a: number, b: number) => {
  tick(a, 0.028, 0.04);
  setTimeout(() => tick(b, 0.032, 0.036), 36);
};

export const sfx = {
  start: () => two(520, 760),
  interrupt: () => two(640, 880),
  stop: () => two(680, 440),
  resume: () => two(480, 680),
  done: () => two(620, 960),
  /** 提醒：三声急促双音，与普通操作音明显区分 */
  alarm: () => {
    two(920, 640);
    window.setTimeout(() => two(920, 640), 240);
    window.setTimeout(() => two(920, 640), 480);
  },
  wheel: () => tick(980, 0.013, 0.02),
  ui: () => tick(720, 0.015, 0.02),
};
