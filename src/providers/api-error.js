export class APIError extends Error {
  constructor(message, { status, retryable, promptTooLong, promptTokens = 0, promptLimit = 0, retryAfterMs = null, rateLimit = null, overloaded = false } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.promptTooLong = promptTooLong;
    // Anthropic says how long it was and what fits ("prompt is too long: 1003873 tokens > 1000000 maximum"); 0: not said
    this.promptTokens = promptTokens;
    this.promptLimit = promptLimit;
    this.overloaded = overloaded; // 529 / overloaded_error: waited out with its own backoff (see planRetry)
    this.retryAfterMs = retryAfterMs; // what the server's Retry-After header asked for
    this.rateLimit = rateLimit; // what the rate limit headers say (see ratelimit.js)
  }
}
