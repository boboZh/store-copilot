import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContextStore {
  requestId: string;
  tenantId?: string;
  userId?: string;
}

class RequestContextManager {
  private readonly storage = new AsyncLocalStorage<RequestContextStore>();

  run<T>(store: RequestContextStore, callback: () => T): T {
    return this.storage.run(store, callback);
  }

  get(): RequestContextStore | undefined {
    return this.storage.getStore();
  }

  getRequestId(): string {
    return this.storage.getStore()?.requestId ?? '';
  }

  getTenantId(): string | undefined {
    return this.storage.getStore()?.tenantId;
  }

  setUser(userId: string, tenantId?: string): void {
    const store = this.storage.getStore();
    if (!store) return;
    store.userId = userId;
    if (tenantId) {
      store.tenantId = tenantId;
    }
  }
}

export const requestContext = new RequestContextManager();
