// 响度均衡：把偏小声的翻唱提上来、偏炸的混音压下去。
//
// 为什么用两段：单靠压缩器会在音量大时明显改变音色，单靠增益又会让原本就录得响的
// 稿件削顶。所以先用逐曲静态增益把整体响度推到 -20 dBFS（±6 dB 封顶），
// 再挂一个参数很温和的压缩器只做「防爆音」的兜底。
//
// 只解决「同一队列里音量忽大忽小」，不做跨曲强制同一响度 —— 那会毁掉渐弱结尾和留白。
// 图只建一次：audio 是单例（app.js 顶部 new Audio()），切 src 不影响已建的节点。
// 关闭时不做拆图，只把 dry/wet 两条支路的增益对调，切回来不会有一下断音。
(function () {
  'use strict';

  const TARGET_DB = -20;     // 目标 RMS 响度
  const MAX_GAIN_DB = 6;     // 往上最多提 6 dB
  const MIN_GAIN_DB = -6;    // 往下最多压 6 dB
  const FFT_SIZE = 2048;
  const SAMPLE_MS = 500;
  const WARMUP_MS = 5000;    // 用开头 5 秒取样，避免前奏很轻把增益推过头
  const SMOOTH_SEC = 10;     // 增益过渡的时间常数
  const COMPRESSOR = { threshold: -12, knee: 6, ratio: 4, attack: 0.005, release: 0.15 };

  /** @type {HTMLAudioElement | null} */
  let el = null;
  /** @type {AudioContext | null} */
  let ctx = null;
  /** @type {GainNode | null} */
  let dry = null;   // 旁路：直连输出
  /** @type {GainNode | null} */
  let wet = null;   // 处理支路
  /** @type {GainNode | null} */
  let drive = null; // 静态增益
  /** @type {AnalyserNode | null} */
  let analyser = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;
  /** @type {Float32Array | null} */
  let buf = null;

  let enabled = false;
  let ready = false;   // 图是否已建好
  let failed = false;  // 建图失败，之后一律降级为原生播放
  let sampling = false; // 是否还处在开头的取样窗口
  let sampleStart = 0;
  let samples = 0;
  let sumSq = 0;
  let appliedKey = ''; // 已经调整过增益的曲目（用时长+起点做粗判）

  function dbToGain(db) { return Math.pow(10, db / 20); }
  function gainToDb(g) { return 20 * Math.log10(Math.max(g, 1e-6)); }

  /**
   * 由测得的 RMS 推目标增益：把 -20 dBFS 拉平，最多 ±6 dB。
   * 纯函数，单测直接用。
   * @param {number} rmsDb
   * @returns {number} dB
   */
  function targetGainDb(rmsDb) {
    if (!Number.isFinite(rmsDb)) return 0;
    return Math.min(MAX_GAIN_DB, Math.max(MIN_GAIN_DB, TARGET_DB - rmsDb));
  }

  function stopTimer() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function resetWarmup() {
    sampling = true;
    sampleStart = Date.now();
    samples = 0;
    sumSq = 0;
  }

  function sample() {
    if (!ctx || !analyser || !buf || !el || el.paused) return;
    // 换歌后 currentTime 会回到 0 附近：重新取样，避免用上一首的响度调这一首。
    if (el.currentTime < 1.2 && appliedKey !== 'fresh') { appliedKey = 'fresh'; resetWarmup(); }
    analyser.getFloatTimeDomainData(buf);
    let sq = 0;
    for (let i = 0; i < buf.length; i++) sq += buf[i] * buf[i];
    const rms = Math.sqrt(sq / buf.length);
    if (rms <= 0) return;

    if (sampling) {
      samples += 1;
      sumSq += rms * rms;
      if (Date.now() - sampleStart >= WARMUP_MS || samples >= 20) {
        sampling = false;
        const avgRms = Math.sqrt(sumSq / Math.max(1, samples));
        const db = targetGainDb(gainToDb(avgRms));
        if (drive && ctx) drive.gain.setTargetAtTime(dbToGain(db), ctx.currentTime, SMOOTH_SEC);
        appliedKey = 'applied';
      }
    }
  }

  /**
   * 建图。只能在用户手势内第一次调用（AudioContext 的自动播放策略）。
   * 幂等：重复调用不会再建第二张图。
   * @param {HTMLAudioElement} audio
   * @returns {boolean} 是否可用
   */
  function attach(audio) {
    if (ready) return true;
    if (failed) return false;
    el = audio;
    try {
      const AC = window.AudioContext || /** @type {any} */ (window).webkitAudioContext;
      if (!AC) { failed = true; return false; }
      ctx = new AC();
      const src = ctx.createMediaElementSource(audio);

      dry = ctx.createGain();
      dry.gain.value = 1;

      wet = ctx.createGain();
      wet.gain.value = 0;

      drive = ctx.createGain();
      drive.gain.value = 1;

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = COMPRESSOR.threshold;
      comp.knee.value = COMPRESSOR.knee;
      comp.ratio.value = COMPRESSOR.ratio;
      comp.attack.value = COMPRESSOR.attack;
      comp.release.value = COMPRESSOR.release;

      analyser = ctx.createAnalyser();
      analyser.fftSize = FFT_SIZE;
      buf = new Float32Array(analyser.fftSize);

      src.connect(analyser);
      analyser.connect(dry);
      dry.connect(ctx.destination);
      analyser.connect(wet);
      wet.connect(drive);
      drive.connect(comp);
      comp.connect(ctx.destination);

      ready = true;
      if (ctx.state === 'suspended') ctx.resume().catch(function () {});
      setEnabled(enabled);
      return true;
    } catch (e) {
      failed = true;
      stopTimer();
      // 降级为原生播放：图没建成就什么都不做，audio 仍直连系统输出。
      return false;
    }
  }

  /**
   * 开 / 关。开关只对调两条支路的增益，已经在播的那一首不会中断。
   * @param {boolean} on
   */
  function setEnabled(on) {
    enabled = Boolean(on);
    if (!ready || !ctx || !dry || !wet) {
      // 图还没建：只记状态，等 attach 时再应用。
      return;
    }
    dry.gain.setTargetAtTime(enabled ? 0 : 1, ctx.currentTime, 0.05);
    wet.gain.setTargetAtTime(enabled ? 1 : 0, ctx.currentTime, 0.05);
    if (enabled) {
      if (ctx.state === 'suspended') ctx.resume().catch(function () {});
      resetWarmup();
      if (!timer) timer = setInterval(sample, SAMPLE_MS);
    } else {
      stopTimer();
      if (drive) drive.gain.setTargetAtTime(1, ctx.currentTime, 0.05); // 下次开从 1 起算
    }
  }

  window.Loudness = {
    attach: attach,
    setEnabled: setEnabled,
    isSupported: function () { return ready; },
    // 供单测使用的纯函数
    targetGainDb: targetGainDb,
    _limits: { TARGET_DB: TARGET_DB, MAX_GAIN_DB: MAX_GAIN_DB, MIN_GAIN_DB: MIN_GAIN_DB },
  };
})();
