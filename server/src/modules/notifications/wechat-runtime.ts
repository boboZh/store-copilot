import { WechatIam, WechatIamError, WechatTarget } from './wechat-iam';

// One circuit per operation and registered app. Ignore late completions from
// the previous generation, especially while the single probe is in flight.
export class DependencyCircuit {
  private failures = 0;
  private generation = 0;
  private until = 0;
  private probing = false;

  constructor(private readonly now = () => performance.now()) {}

  enter() {
    const remaining = this.until - this.now();
    if (this.probing || remaining > 0)
      throw new WechatIamError('UNAVAILABLE', Math.max(1, Math.ceil(remaining / 1000)));
    this.probing = this.until > 0;
    const generation = this.generation;
    return (failed: boolean | 'cancelled', retryAfter = 0) => {
      if (generation !== this.generation) return;
      this.probing = false;
      // No dependency result. Keep the failure streak and require another half-open probe.
      if (failed === 'cancelled') return;
      this.failures = failed ? this.failures + 1 : 0;
      if (this.failures >= 5 || retryAfter > 0) {
        this.generation++;
        this.until = this.now() + 1000 * Math.max(this.failures >= 5 ? 30 : 0, retryAfter);
      } else this.until = 0;
    };
  }
}

type Operations = Pick<WechatIam, 'accessToken' | 'resolveRecipients' | 'verifyConsent'>;
type Credential = { version: string; value: string; until: number; replaces?: string };

export class WechatRuntime {
  private readonly token: DependencyCircuit;
  private readonly recipient: DependencyCircuit;
  private cached?: Credential;
  private eviction?: NodeJS.Timeout;
  private flight?: Promise<Credential>;
  private rejected?: string;
  private closed = false;

  constructor(
    readonly target: Readonly<WechatTarget>,
    private readonly iam: Operations,
    private readonly now = () => performance.now(),
  ) {
    this.token = new DependencyCircuit(now);
    this.recipient = new DependencyCircuit(now);
  }

  private async guarded<T>(circuit: DependencyCircuit, work: () => Promise<T>) {
    if (this.closed) throw new WechatIamError('UNAVAILABLE');
    const finish = circuit.enter();
    try {
      const result = await work();
      finish(false);
      return result;
    } catch (error) {
      const safe = error instanceof WechatIamError ? error : new WechatIamError('UNAVAILABLE');
      finish(safe.reason === 'UNAVAILABLE', safe.retryAfter);
      throw safe;
    }
  }

  verifyConsent(member: string, session: string) {
    return this.guarded(this.recipient, () => this.iam.verifyConsent(member, session));
  }

  resolveRecipients(ids: readonly string[]) {
    return this.guarded(this.recipient, () => this.iam.resolveRecipients(ids));
  }

  current(credential: Credential) {
    return this.cached === credential && this.now() < credential.until;
  }

  reject(version: string) {
    if (this.cached && this.cached.version !== version) return;
    clearTimeout(this.eviction);
    this.cached = undefined;
    this.rejected = version;
  }

  async credential(rejectedVersion?: string): Promise<Credential> {
    if (this.closed) throw new WechatIamError('UNAVAILABLE');
    // A different replica may have refreshed a different failure. Only a
    // replacement for this exact rejection can satisfy the retry from cache.
    // The persisted rejection may predate a second rejection seen locally.
    // Invalidate a matching cache entry without replacing newer local evidence.
    if (rejectedVersion && this.cached?.version === rejectedVersion) this.reject(rejectedVersion);
    if (
      this.cached &&
      this.current(this.cached) &&
      (!rejectedVersion || this.cached.replaces === rejectedVersion)
    )
      return this.cached;
    if (!this.flight) {
      const started = this.now();
      const replaces = this.rejected ?? rejectedVersion;
      this.flight = this.guarded(this.token, async () => {
        const result = await this.iam.accessToken(replaces);
        if (result.app_id !== this.target.appId) throw new WechatIamError('CONFIGURATION');
        // If IAM still serves the version rejected by the other replica,
        // our reported rejection was stale. Advance only the next request,
        // without overwriting a newer rejection received during this call.
        if (!this.closed && result.token_version === rejectedVersion && this.rejected === replaces)
          this.rejected = rejectedVersion;
        const until = started + Math.min(60000, result.expires_in * 1000 - 5000);
        if (
          this.closed ||
          until <= this.now() ||
          result.token_version === this.rejected ||
          result.token_version === rejectedVersion ||
          result.token_version === replaces
        )
          throw new WechatIamError('UNAVAILABLE');
        this.rejected = undefined;
        clearTimeout(this.eviction);
        this.eviction = setTimeout(() => {
          this.cached = undefined;
        }, until - this.now()).unref();
        this.cached = {
          version: result.token_version,
          value: result.access_token,
          until,
          replaces,
        };
        return this.cached;
      }).finally(() => {
        this.flight = undefined;
      });
    }
    const result = await this.flight;
    if (rejectedVersion && result.version === rejectedVersion) {
      this.reject(rejectedVersion);
      throw new WechatIamError('UNAVAILABLE');
    }
    return result;
  }

  close() {
    this.closed = true;
    clearTimeout(this.eviction);
    this.cached = undefined;
    this.rejected = undefined;
  }
}
