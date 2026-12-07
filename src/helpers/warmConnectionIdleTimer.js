const WARM_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

class WarmConnectionIdleTimer {
  constructor({ defaultTimeoutMs = WARM_IDLE_TIMEOUT_MS, now = () => Date.now(), onTimeout } = {}) {
    this.defaultTimeoutMs = defaultTimeoutMs;
    this._now = now;
    this._onTimeout = onTimeout;
    this._timer = null;
    this.expiresAt = null;
  }

  get timer() {
    return this._timer;
  }

  start(timeoutMs) {
    const effective = timeoutMs === undefined ? this.defaultTimeoutMs : timeoutMs;
    if (effective === null || effective <= 0) {
      this.stop();
      return;
    }
    this.armUntil(this._now() + effective);
  }

  armUntil(deadline) {
    this._clearTimer();
    if (deadline === null) {
      this.expiresAt = null;
      return;
    }
    if (deadline === undefined) {
      this.start();
      return;
    }
    const remaining = deadline - this._now();
    if (remaining <= 0) {
      this.expiresAt = null;
      this._onTimeout?.();
      return;
    }
    this.expiresAt = deadline;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.expiresAt = null;
      this._onTimeout?.();
    }, remaining);
    this._timer.unref?.();
  }

  hasExpired(deadline = this.expiresAt) {
    return typeof deadline === "number" && this._now() >= deadline;
  }

  _clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  stop() {
    this._clearTimer();
    this.expiresAt = null;
  }
}

module.exports = { WARM_IDLE_TIMEOUT_MS, WarmConnectionIdleTimer };
