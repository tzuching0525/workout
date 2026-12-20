// 語音提示（Web Speech API）。iOS 需在使用者點擊時先「解鎖」一次。
export class Voice {
  constructor() {
    this.enabled = true;
    this.supported = 'speechSynthesis' in window;
    this.lastSpeak = 0;
    this.voice = null;
    if (this.supported) {
      const pick = () => {
        const vs = speechSynthesis.getVoices();
        this.voice = vs.find((v) => /zh[-_]TW/i.test(v.lang)) || vs.find((v) => /^zh/i.test(v.lang)) || null;
      };
      pick();
      speechSynthesis.addEventListener?.('voiceschanged', pick);
    }
  }

  unlock() {
    if (!this.supported || !this.enabled) return;
    try {
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      speechSynthesis.speak(u);
    } catch {}
  }

  /** priority=true 時會打斷目前語音 */
  say(text, { priority = false, minGap = 1800 } = {}) {
    if (!this.enabled || !this.supported) return;
    const now = performance.now();
    if (!priority && (speechSynthesis.speaking || now - this.lastSpeak < minGap)) return;
    if (priority) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = this.voice?.lang || 'zh-TW';
    if (this.voice) u.voice = this.voice;
    u.rate = 1.15;
    speechSynthesis.speak(u);
    this.lastSpeak = now;
  }

  stop() { if (this.supported) speechSynthesis.cancel(); }
}
