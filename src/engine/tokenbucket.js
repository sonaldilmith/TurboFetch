'use strict';

const { sleep } = require('./util');

/**
 * A shared token bucket used to enforce a global bandwidth limit.
 * rate is bytes/second; 0 means "unlimited" and every take() resolves at once.
 */
class TokenBucket {
  constructor(ratePerSecond = 0) {
    this.rate = 0;
    this.tokens = 0;
    this.last = Date.now();
    this.setRate(ratePerSecond);
  }

  setRate(ratePerSecond) {
    const rate = Number(ratePerSecond);
    this.rate = Number.isFinite(rate) && rate > 0 ? rate : 0;
    this.maxBurst = this.rate ? Math.max(this.rate * 2, 64 * 1024) : 0;
    this.tokens = Math.min(this.tokens, this.maxBurst || 0);
    this.last = Date.now();
  }

  refill() {
    if (!this.rate) return;
    const now = Date.now();
    const elapsed = Math.max(0, now - this.last) / 1000;
    this.last = now;
    this.tokens = Math.min(this.maxBurst, this.tokens + elapsed * this.rate);
  }

  /** Reserve `bytes` of the budget, waiting until it is available. */
  async take(bytes) {
    if (!this.rate || bytes <= 0) return;
    // A request larger than one second of budget would starve forever, so cap it.
    const want = Math.min(bytes, this.rate);
    for (;;) {
      this.refill();
      if (this.tokens >= want) {
        this.tokens -= want;
        return;
      }
      const missing = want - this.tokens;
      await sleep(Math.min(200, Math.max(5, Math.ceil((missing / this.rate) * 1000))));
    }
  }
}

module.exports = { TokenBucket };
