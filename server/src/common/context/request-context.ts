import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Subject } from '../../modules/permissions/store-access.service';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';

// The same identifier is echoed to the client and stored in the 64-character audit column.
export function resolveRequestId(incoming: string | string[] | undefined): string {
  const id = typeof incoming === 'string' ? incoming.trim() : '';
  return id.length > 0 && id.length <= 64 ? id : randomUUID();
}

export interface MemberIdentity {
  accountId: string;
  membershipId: string;
}

export interface RequestContextStore {
  requestId: string;
  tenantId?: string;
  member?: Readonly<MemberIdentity>;
}

function canonicalId(id: string | undefined): string {
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    throw new ForbiddenException('缺少有效的租户或成员标识');
  }
  return id;
}

function memberSnapshot(member: MemberIdentity) {
  return Object.freeze({
    accountId: canonicalId(member.accountId),
    membershipId: canonicalId(member.membershipId),
  });
}

function checkIdentity(current: RequestContextStore | undefined, next: RequestContextStore) {
  if (current?.tenantId && current.tenantId !== next.tenantId) {
    throw new ForbiddenException('禁止在业务上下文中切换租户');
  }
  if (
    current?.member &&
    (current.member.accountId !== next.member?.accountId ||
      current.member.membershipId !== next.member?.membershipId)
  ) {
    throw new ForbiddenException('禁止在业务上下文中切换任职身份');
  }
}

class RequestContextManager {
  private readonly storage = new AsyncLocalStorage<RequestContextStore>();

  private readonly subjects = new WeakMap<RequestContextStore, Readonly<Subject>>();

  // Only the trusted identity adapter binds a verified session. Headers cannot select it.
  setVerifiedSubject(subject: Subject): void {
    const current = this.storage.getStore();
    if (!current || this.subjects.has(current)) throw new ForbiddenException('不能重复绑定会话');
    this.setMember(subject.tenantId, subject);
    this.subjects.set(current, Object.freeze({ ...subject }));
  }

  hasSubject() {
    const store = this.storage.getStore();
    return !!store && this.subjects.has(store);
  }

  requireSubject(): Readonly<Subject> {
    const current = this.storage.getStore();
    const actor = current && this.subjects.get(current);
    if (!actor) throw new UnauthorizedException('需要已验证的身份');
    return actor;
  }

  run<T>(store: RequestContextStore, callback: () => T): T {
    checkIdentity(this.get(), store);
    if (store.tenantId !== undefined || store.member) canonicalId(store.tenantId);
    const next = { ...store, member: store.member && memberSnapshot(store.member) };
    const current = this.storage.getStore();
    const actor = current && this.subjects.get(current);
    if (actor) this.subjects.set(next, actor);
    return this.storage.run(next, callback);
  }

  // Trusted background jobs can run without claiming a human identity.
  runForTenant<T>(
    tenantId: string,
    callback: () => T | PromiseLike<T>,
    member?: MemberIdentity,
  ): Promise<T> {
    return this.run(
      { requestId: this.getRequestId() || randomUUID(), tenantId: canonicalId(tenantId), member },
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
    return canonicalId(this.getTenantId());
  }

  requireMember(): Readonly<MemberIdentity> {
    this.requireTenant();
    const member = this.get()?.member;
    if (!member) throw new ForbiddenException('缺少成员关系');
    return member;
  }

  setMember(tenantId: string, member: MemberIdentity): void {
    const store = this.storage.getStore();
    if (!store) throw new ForbiddenException('缺少请求上下文');
    checkIdentity(store, { requestId: store.requestId, tenantId, member });
    Object.assign(store, { tenantId: canonicalId(tenantId), member: memberSnapshot(member) });
  }
}

export const requestContext = new RequestContextManager();
