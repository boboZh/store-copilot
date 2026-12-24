import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';

// The same identifier is echoed to the client and stored in the 64-character audit column.
export function resolveRequestId(incoming: string | string[] | undefined): string {
  const id = typeof incoming === 'string' ? incoming.trim() : '';
  return id.length > 0 && id.length <= 64 ? id : randomUUID();
}

export interface RequestContextStore {
  requestId: string;
  tenantId?: string;
  userId?: string;
}

function validateTenant(id: string | undefined): string {
  if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new ForbiddenException('缺少有效租户上下文');
  return id;
}

class RequestContextManager {
  private readonly storage = new AsyncLocalStorage<RequestContextStore>();

  run<T>(store: RequestContextStore, callback: () => T): T {
    const current = this.get();
    if (
      current?.tenantId &&
      (current.tenantId !== store.tenantId || (current.userId && current.userId !== store.userId))
    ) {
      throw new ForbiddenException('禁止在业务上下文中切换身份');
    }
    return this.storage.run({ ...store }, callback);
  }

  // Only for identities verified by IAM or obtained from a trusted job envelope.
  runForTenant<T>(
    tenantId: string,
    callback: () => T | PromiseLike<T>,
    userId?: string,
  ): Promise<T> {
    return this.run(
      {
        requestId: this.getRequestId() || randomUUID(),
        tenantId: validateTenant(tenantId),
        userId,
      },
      async () => await callback(),
    );
  }

  get(): Readonly<RequestContextStore> | undefined {
    return this.storage.getStore();
  }

  getRequestId(): string {
    return this.get()?.requestId ?? '';
  }

  getTenantId(): string | undefined {
    return this.get()?.tenantId;
  }

  requireTenant(): string {
    return validateTenant(this.getTenantId());
  }

  requireUser(): string {
    this.requireTenant();
    const userId = this.get()?.userId;
    if (!userId) throw new ForbiddenException('缺少用户身份');
    return userId;
  }

  setUser(userId: string, tenantId: string): void {
    const store = this.storage.getStore();
    if (!store) return;
    if (
      (store.userId && store.userId !== userId) ||
      (store.tenantId && store.tenantId !== tenantId)
    ) {
      throw new ForbiddenException('禁止覆盖已认证身份');
    }
    store.tenantId = validateTenant(tenantId);
    store.userId = userId;
  }
}

export const requestContext = new RequestContextManager();
