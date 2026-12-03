const POLICY_HOOKS = ['transform', 'before_update', 'authorize', 'rate'];

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fail(stage, error) {
  return { allow: false, update: null, stage, error: error instanceof Error ? error : new Error(String(error)) };
}

function denied(stage, reason) {
  return { allow: false, update: null, stage, reason, error: null };
}

function checkObject(value, stage) {
  if (!isObject(value)) throw new TypeError(`${stage} must produce an update object`);
}

function updateIdentity(update) {
  const value = update.message || update.edited_message || update.channel_post || update.edited_channel_post || update;
  return {
    principal: String(value.from?.id ?? value.user?.id ?? 'telegram'),
    chat: String(value.chat?.id ?? value.message?.chat?.id ?? 'global'),
  };
}

/**
 * Evaluate native JavaScript policy callbacks for an incoming update.
 * Callbacks run in this fixed order: transform, before_update, authorize, rate.
 * Callback errors and malformed decisions deny admission. Rate buckets are
 * process-local fixed windows; they are not distributed quotas.
 */
export class PolicyManager {
  constructor(policy = {}, { rateLimit = null, clock = Date.now } = {}) {
    if (policy === null) policy = {};
    if (!isObject(policy)) throw new TypeError('policy must be an object');
    for (const name of POLICY_HOOKS) {
      if (policy[name] !== undefined && typeof policy[name] !== 'function') throw new TypeError(`policy.${name} must be a function`);
    }
    if (policy.rateLimit !== undefined) {
      const { limit, windowMs } = policy.rateLimit || {};
      if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(windowMs) || windowMs <= 0) {
        throw new TypeError('policy.rateLimit requires a positive integer limit and windowMs');
      }
    }
    if (rateLimit !== null && (!Number.isSafeInteger(rateLimit.limit) || rateLimit.limit < 0 || !Number.isSafeInteger(rateLimit.windowMs) || rateLimit.windowMs <= 0)) {
      throw new TypeError('rateLimit requires a non-negative integer limit and positive integer windowMs');
    }
    if (typeof clock !== 'function') throw new TypeError('policy clock must be a function');
    this.policy = policy;
    this.rateLimit = policy.rateLimit || (rateLimit?.limit > 0 ? rateLimit : null);
    this.clock = clock;
    this.buckets = new Map();
  }

  async decide(input, { principal = 'telegram', capability = 'telegram.receive', source = 'direct' } = {}) {
    if (!isObject(input)) return fail('input', new TypeError('update must be an object'));
    let stage = 'transform';
    try {
      let update = structuredClone(input);
      const originalId = input.update_id;
      const context = { principal, capability, source };
      if (this.policy.transform) {
        const candidate = await this.policy.transform(update, context);
        if (candidate !== undefined) update = candidate;
        checkObject(update, 'transform');
        if (Number.isSafeInteger(originalId) && update.update_id !== originalId) return denied('transform', 'transform may not change update_id');
      }

      stage = 'before_update';
      if (this.policy.before_update) {
        const decision = await this.policy.before_update(update, context);
        if (decision === false) return denied(stage, 'before_update denied the update');
        if (decision !== undefined && decision !== null && decision !== true) {
          if (!isObject(decision)) throw new TypeError('before_update must return a decision object, boolean, null, or undefined');
          if (decision.update !== undefined) {
            checkObject(decision.update, 'before_update update');
            update = decision.update;
            if (Number.isSafeInteger(originalId) && update.update_id !== originalId) return denied(stage, 'before_update may not change update_id');
          }
          if (decision.allow !== undefined && typeof decision.allow !== 'boolean') throw new TypeError('before_update allow must be a boolean');
          if (decision.allow === false) return denied(stage, typeof decision.reason === 'string' ? decision.reason : 'before_update denied the update');
        }
      }
      if (Number.isSafeInteger(originalId) && update.update_id !== originalId) return denied(stage, 'before_update may not change update_id');
      checkObject(update, 'before_update');

      stage = 'authorize';
      if (this.policy.authorize) {
        const authorization = await this.policy.authorize({ principal, capability, update });
        if (authorization === false || (isObject(authorization) && authorization.allow === false)) {
          return denied(stage, isObject(authorization) && typeof authorization.reason === 'string' ? authorization.reason : 'authorization denied');
        }
        if (authorization !== undefined && authorization !== null && authorization !== true && authorization !== false &&
            (!isObject(authorization) || (authorization.allow !== undefined && typeof authorization.allow !== 'boolean'))) {
          throw new TypeError('authorize must return a boolean, decision object, null, or undefined');
        }
        if (isObject(authorization) && authorization.allow === undefined) throw new TypeError('authorize decision object requires allow');
      }

      stage = 'rate';
      let rateDecision = { allow: true, cost: 1 };
      if (this.policy.rate) {
        const value = await this.policy.rate({ principal, capability, update });
        if (value === false) return denied(stage, 'rate policy denied the update');
        if (value !== undefined && value !== null && value !== true) {
          if (!isObject(value)) throw new TypeError('rate must return a decision object, boolean, null, or undefined');
          rateDecision = { ...rateDecision, ...value };
        }
      }
      if (rateDecision.allow !== undefined && typeof rateDecision.allow !== 'boolean') throw new TypeError('rate allow must be a boolean');
      if (rateDecision.allow === false) return denied(stage, typeof rateDecision.reason === 'string' ? rateDecision.reason : 'rate policy denied the update');
      if (this.policy.rate || this.policy.rateLimit) {
        if (!Number.isSafeInteger(rateDecision.cost) || rateDecision.cost <= 0) throw new TypeError('rate cost must be a positive integer');
        if (rateDecision.bucket !== undefined && (typeof rateDecision.bucket !== 'string' || !rateDecision.bucket || rateDecision.bucket.length > 256)) {
          throw new TypeError('rate bucket must be a non-empty string of at most 256 characters');
        }
        const limits = rateDecision.limit === undefined && rateDecision.windowMs === undefined
          ? this.rateLimit
          : { limit: rateDecision.limit, windowMs: rateDecision.windowMs };
        if (limits) {
          if (!Number.isSafeInteger(limits.limit) || limits.limit <= 0 || !Number.isSafeInteger(limits.windowMs) || limits.windowMs <= 0) {
            throw new TypeError('rate limit and windowMs must be positive integers');
          }
          const identity = updateIdentity(update);
          const bucketKey = rateDecision.bucket || `${principal}:${identity.principal}:${identity.chat}`;
          const now = this.clock();
          if (!Number.isFinite(now)) throw new TypeError('policy clock must return a finite number');
          let bucket = this.buckets.get(bucketKey);
          if (!bucket || now - bucket.startedAt >= limits.windowMs || now < bucket.startedAt) bucket = { startedAt: now, cost: 0 };
          if (bucket.cost + rateDecision.cost > limits.limit) {
            this.buckets.set(bucketKey, bucket);
            return denied(stage, 'local rate bucket exhausted');
          }
          bucket.cost += rateDecision.cost;
          this.buckets.set(bucketKey, bucket);
          if (this.buckets.size > 100000) {
            for (const [key, value] of this.buckets) {
              if (now - value.startedAt >= limits.windowMs) this.buckets.delete(key);
              if (this.buckets.size <= 100000) break;
            }
            while (this.buckets.size > 100000) this.buckets.delete(this.buckets.keys().next().value);
          }
        }
      }
      return { allow: true, update, stage: 'admitted', error: null };
    } catch (error) {
      return fail(stage, error);
    }
  }
}
