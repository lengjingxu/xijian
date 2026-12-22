export const CircuitState = Object.freeze({
  CLOSED: "closed",
  OPEN_RECOVERABLE: "open_recoverable",
  OPEN_CONFIG: "open_config",
  HALF_OPEN: "half_open",
});

export const ErrorCategory = Object.freeze({
  RECOVERABLE: "recoverable",
  CONFIG: "config",
});

const MESSAGES = {
  unreachable: "无法连接云端服务",
  timeout: "云端服务响应超时",
  http_error: "云端服务返回异常",
  rate_limited: "被云端服务限流",
  bad_key: "API Key 无效或无权限",
  no_key: "未配置 API Key",
  not_found: "模型或地址不存在",
  rejected_authed: "请求被云端拒绝",
  bad_response: "云端响应格式异常",
  cancelled: "云端请求被取消",
};

export class CircuitOpenError extends Error {
  constructor(code, message, snapshot) {
    super(message || MESSAGES[code] || "云端调用已熔断");
    this.name = "CircuitOpenError";
    this.code = code;
    this.snapshot = snapshot;
  }
}

export function classifyStatus(status, retryAfterSeconds) {
  if (status >= 200 && status < 300) return null;
  if (status === 401 || status === 403)
    return { code: "bad_key", message: MESSAGES.bad_key, category: ErrorCategory.CONFIG };
  if (status === 404)
    return { code: "not_found", message: MESSAGES.not_found, category: ErrorCategory.CONFIG };
  if (status === 400 || status === 422)
    return { code: "rejected_authed", message: MESSAGES.rejected_authed, category: ErrorCategory.CONFIG };
  if (status === 429) {
    const seconds = Number(retryAfterSeconds);
    return {
      code: "rate_limited",
      message: MESSAGES.rate_limited,
      category: ErrorCategory.RECOVERABLE,
      retryAfter: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
    };
  }
  return {
    code: "http_error",
    message: `${MESSAGES.http_error}（HTTP ${status}）`,
    category: ErrorCategory.RECOVERABLE,
  };
}

export function classifyError(error) {
  if (error?.category && error?.code) return error;
  if (error?.name === "CircuitOpenError")
    return {
      code: error.code || "unreachable",
      message: error.message,
      category: ErrorCategory.RECOVERABLE,
    };
  const message = String(error?.message || "");
  const http = /HTTP\s+(\d{3})/i.exec(message);
  if (http) return classifyStatus(Number(http[1]));
  if (error?.name === "TimeoutError" || /timeout|超时/i.test(message))
    return { code: "timeout", message: MESSAGES.timeout, category: ErrorCategory.RECOVERABLE };
  if (error instanceof SyntaxError || /JSON|解析|bad_response/i.test(message))
    return { code: "bad_response", message: MESSAGES.bad_response, category: ErrorCategory.RECOVERABLE };
  if (/^(fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)$/i.test(message))
    return { code: "unreachable", message: MESSAGES.unreachable, category: ErrorCategory.RECOVERABLE };
  return { code: "unreachable", message: message || MESSAGES.unreachable, category: ErrorCategory.RECOVERABLE };
}

export class CircuitBreaker {
  constructor({
    clock = Date.now,
    consecutiveThreshold = 3,
    windowMs = 60000,
    windowMinSamples = 5,
    windowErrorRate = 0.5,
    backoffStartMs = 1000,
    backoffMultiplier = 2,
    backoffCaps = {},
    jitterRatio = 0,
    random = Math.random,
    configProbeIntervalMs = 300000,
    name = "cloud",
  } = {}) {
    this.clock = clock;
    this.name = name;
    this.consecutiveThreshold = consecutiveThreshold;
    this.windowMs = windowMs;
    this.windowMinSamples = windowMinSamples;
    this.windowErrorRate = windowErrorRate;
    this.backoffStartMs = backoffStartMs;
    this.backoffMultiplier = backoffMultiplier;
    this.backoffCaps = backoffCaps;
    this.jitterRatio = jitterRatio;
    this.random = random;
    this.configProbeIntervalMs = configProbeIntervalMs;
    this.state = CircuitState.CLOSED;
    this.code = null;
    this.message = null;
    this.since = 0;
    this.consecutiveFailures = 0;
    this.failures = [];
    this.backoff = 0;
    this.nextProbeAt = null;
    this.probeInFlight = false;
    this.halfOpenFrom = null;
    this.probeEpoch = 0;
    this.resetEpoch = 0;
  }

  snapshot() {
    return {
      name: this.name,
      state: this.state,
      code: this.code,
      message: this.message,
      since: this.since,
      consecutiveFailures: this.consecutiveFailures,
      nextProbeAt: this.nextProbeAt,
      probeInFlight: this.probeInFlight,
    };
  }

  _appendFailure() {
    this.failures.push(this.clock());
    if (this.failures.length > 64) this.failures.shift();
  }

  _shouldOpen() {
    return this.consecutiveFailures >= this.consecutiveThreshold;
  }

  _capFor(code) {
    return this.backoffCaps[code] ?? this.backoffCaps._default ?? 600000;
  }

  _jitter(ms) {
    if (!this.jitterRatio) return ms;
    const factor = 1 + (this.random() * 2 - 1) * this.jitterRatio;
    return Math.max(0, Math.round(ms * factor));
  }

  _transitionToOpen(target, error, { grow = false } = {}) {
    const now = this.clock();
    this.state = target;
    this.code = error.code;
    this.message = error.message;
    this.since = now;
    this.probeInFlight = false;
    if (target === CircuitState.OPEN_CONFIG) {
      this.nextProbeAt = now + this.configProbeIntervalMs;
      return;
    }
    const cap = this._capFor(error.code);
    if (grow) {
      const base = this.backoff > 0 ? this.backoff * this.backoffMultiplier : this.backoffStartMs;
      this.backoff = Math.min(cap, base);
    } else {
      this.backoff = error.retryAfter != null ? Math.min(cap, error.retryAfter * 1000) : this.backoffStartMs;
    }
    this.nextProbeAt = now + this._jitter(this.backoff);
  }

  beforeCall() {
    if (this.state !== CircuitState.CLOSED) {
      throw new CircuitOpenError(
        this.code || "unreachable",
        this.message || "云端调用已熔断",
        this.snapshot(),
      );
    }
  }

  recordSuccess() {
    this.consecutiveFailures = 0;
    if (this.state === CircuitState.HALF_OPEN) {
      this.state = CircuitState.CLOSED;
      this.code = null;
      this.message = null;
      this.since = 0;
      this.nextProbeAt = null;
      this.backoff = 0;
      this.probeInFlight = false;
      this.halfOpenFrom = null;
    }
    return this.snapshot();
  }

  recordFailure(error) {
    const err = classifyError(error);
    this._appendFailure();
    this.consecutiveFailures += 1;
    if (err.category === ErrorCategory.CONFIG) {
      if (this._shouldOpen()) {
        if (this.state !== CircuitState.OPEN_CONFIG)
          this._transitionToOpen(CircuitState.OPEN_CONFIG, err);
        else {
          this.code = err.code;
          this.message = err.message;
        }
      }
    } else if (this._shouldOpen() && this.state !== CircuitState.OPEN_RECOVERABLE) {
      this._transitionToOpen(CircuitState.OPEN_RECOVERABLE, err);
    }
    return this.snapshot();
  }

  probeDue() {
    if (![CircuitState.OPEN_RECOVERABLE, CircuitState.OPEN_CONFIG].includes(this.state)) return false;
    return this.nextProbeAt != null && this.clock() >= this.nextProbeAt;
  }

  tryArmProbe() {
    if (![CircuitState.OPEN_RECOVERABLE, CircuitState.OPEN_CONFIG].includes(this.state)) return false;
    if (this.probeInFlight || !this.probeDue()) return false;
    this.probeInFlight = true;
    this.probeEpoch = this.resetEpoch;
    return true;
  }

  clearProbeInFlight() {
    this.probeInFlight = false;
  }

  markHalfOpen() {
    if ([CircuitState.OPEN_RECOVERABLE, CircuitState.OPEN_CONFIG].includes(this.state)) {
      this.halfOpenFrom = this.state;
      this.state = CircuitState.HALF_OPEN;
      this.probeEpoch = this.resetEpoch;
    }
    return this.snapshot();
  }

  retryNow() {
    if ([CircuitState.OPEN_RECOVERABLE, CircuitState.OPEN_CONFIG].includes(this.state)) {
      this.halfOpenFrom = this.state;
      this.state = CircuitState.HALF_OPEN;
      this.nextProbeAt = this.clock();
      this.probeInFlight = true;
      this.probeEpoch = this.resetEpoch;
    }
    return this.snapshot();
  }

  resetOnConfigChange() {
    this.resetEpoch += 1;
    this.state = CircuitState.CLOSED;
    this.code = null;
    this.message = null;
    this.since = 0;
    this.nextProbeAt = null;
    this.backoff = 0;
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
    this.halfOpenFrom = null;
    return this.snapshot();
  }

  recordProbeResult(ok, error) {
    if (this.probeInFlight && this.probeEpoch !== this.resetEpoch) {
      this.probeInFlight = false;
      return this.snapshot();
    }
    if (ok) {
      this.state = CircuitState.CLOSED;
      this.code = null;
      this.message = null;
      this.since = 0;
      this.nextProbeAt = null;
      this.backoff = 0;
      this.consecutiveFailures = 0;
      this.halfOpenFrom = null;
      this.probeInFlight = false;
    } else {
      const err = classifyError(error);
      if (err.category === ErrorCategory.CONFIG)
        this._transitionToOpen(CircuitState.OPEN_CONFIG, err);
      else if (this.state !== CircuitState.OPEN_CONFIG)
        this._transitionToOpen(CircuitState.OPEN_RECOVERABLE, err, {
          grow: this.halfOpenFrom === CircuitState.OPEN_RECOVERABLE,
        });
      this.probeInFlight = false;
    }
    return this.snapshot();
  }

  async run(fn, { probe = false } = {}) {
    if (!probe) {
      this.beforeCall();
    } else {
      if (!this.tryArmProbe()) {
        const snap = this.snapshot();
        throw new CircuitOpenError(
          snap.code || "unreachable",
          snap.message || "云端调用已熔断",
          snap,
        );
      }
      this.markHalfOpen();
    }
    try {
      const value = await fn();
      if (probe) this.recordProbeResult(true);
      else this.recordSuccess();
      return value;
    } catch (error) {
      if (probe) this.recordProbeResult(false, error);
      else this.recordFailure(error);
      throw error;
    }
  }
}

export function createCircuitBreaker(options) {
  return new CircuitBreaker(options);
}
