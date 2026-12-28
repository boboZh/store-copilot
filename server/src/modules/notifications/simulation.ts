import type { Message, Outcome, SubscriptionSender } from './delivery';

// Controlled fixture only. The client cannot populate or mutate these grants.
export class SimulatedSender implements SubscriptionSender {
  readonly mode = 'SIMULATION';
  private readonly choices = new Map<string, symbol>();
  constructor(
    readonly appId: string,
    private readonly respond: (input: Message) => Promise<Outcome>,
  ) {}
  private key({ tenantId, membershipId, scene }: Message) {
    return JSON.stringify([this.appId, tenantId, membershipId, scene]);
  }
  choose(input: Message, accept: boolean) {
    if (accept) this.choices.set(this.key(input), Symbol());
    else this.choices.delete(this.key(input));
  }
  subscribed(input: Message) {
    return this.choices.has(this.key(input));
  }
  async send(input: Message): Promise<Outcome> {
    const version = this.choices.get(this.key(input));
    if (!version) return { kind: 'NOT_CALLED' };
    const outcome = await this.respond(input);
    if (
      outcome.kind === 'RECEIPT' &&
      outcome.code === 43101 &&
      version === this.choices.get(this.key(input))
    )
      this.choose(input, false);
    return outcome;
  }
}
