import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class TransferPolicy {
  private readonly admins: Set<string>;
  constructor(config: ConfigService) {
    this.admins = new Set(
      config
        .get<string>('WORK_ADMIN_BINDINGS', '')
        .split(',')
        .map((pair) => pair.trim())
        .filter(Boolean),
    );
  }
  allows(tenantId: string, userId: string) {
    return this.admins.has(tenantId + ':' + userId);
  }
}
