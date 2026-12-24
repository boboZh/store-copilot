import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class OrganizationPolicy {
  readonly webClientId: string;
  private readonly admins: Set<string>;
  constructor(config: ConfigService) {
    this.webClientId = config.getOrThrow<string>('BFF_CLIENT_ID');
    const bindings = config.get<string>('ORG_ADMIN_BINDINGS', '');
    this.admins = new Set(
      bindings
        .split(',')
        .map((pair) => pair.trim())
        .filter(Boolean),
    );
  }

  allows(tenant: string, user: string) {
    return this.admins.has(tenant + ':' + user);
  }
}
