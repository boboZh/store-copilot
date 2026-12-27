import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { PrismaService } from '../../infra/prisma/prisma.service';
import {
  internalFailure,
  internalRequest,
  unavailable,
} from '../../infra/base-platform/base-platform.client';
import { Injectable } from '@nestjs/common';
import { requestContext } from '../../common/context/request-context';
import { TagPolicy } from '../tags/tag-policy';
import { TransferPolicy } from '../transfers/transfer-policy';
import { OrganizationPolicy } from '../organization/organization-policy';
import { StoreAccessService } from '../permissions/store-access.service';

@Injectable()
export class ProfileService {
  constructor(
    private readonly access: StoreAccessService,
    private readonly policy: OrganizationPolicy,
    private readonly tags: TagPolicy,
    private readonly transfers: TransferPolicy,
    private readonly config: ConfigService,
    private readonly db: PrismaService,
  ) {}

  // Called only after bearer verification, independent of the browser handoff.
  async provision(accountId: string, tenantId: string) {
    if (this.config.get('BASE_PLATFORM_MODE') === 'mock') return;
    await requestContext.runForTenant(
      tenantId,
      async () => {
        const path =
          '/internal/iam/tenants/' + tenantId + '/members/' + accountId + '/invitation-grant';
        const response = await internalRequest(this.config, path);
        if (response.status !== 200) throw internalFailure(response, true);
        const result = z
          .object({ invitation_id: z.string().uuid().nullable() })
          .strict()
          .safeParse(response.data);
        if (!result.success) throw unavailable();
        const invitationId = result.data.invitation_id;
        await this.db.$transaction(async (tx) => {
          const data = { tenantId, accountId };
          await tx.businessProfile.createMany({ data, skipDuplicates: true });
          // Never update an existing (possibly revoked) grant. All preassigned roles
          // remain keyed by tenant + account and are evaluated live by forProfile.
          if (invitationId)
            await tx.invitationReceipt.createMany({
              data: { ...data, invitationId },
              skipDuplicates: true,
            });
        });
      },
      accountId,
    );
  }

  async load(userId: string, tenantId: string, webClientId?: string) {
    const web = !!webClientId && webClientId === this.policy.webClientId;
    const organization = web && this.policy.allows(tenantId, userId);
    const handover = web && this.transfers.allows(tenantId, userId);
    const { bindings, stores, supervised } = await requestContext.runForTenant(
      tenantId,
      () => this.access.forProfile(),
      userId,
    );
    const permissions = ['home:view'];
    if (organization) permissions.push('organization:manage', 'member:manage');
    if (handover) permissions.push('work:handover');
    if (web && stores.size && this.tags.allows(tenantId, userId))
      permissions.push('tags:manage', 'rules:manage');
    return {
      user_id: userId,
      tenant_id: tenantId,
      roles: bindings.map((role) => ({
        id: role.id,
        user_id: role.userId,
        store_id: role.storeId,
        role_code: role.roleCode,
        status: role.status,
        user_name_snapshot: role.userNameSnapshot,
      })),
      supervised_store_ids: Array.from(supervised),
      stores: Array.from(stores.values(), (store) => ({
        id: store.id,
        name: store.name,
        store_code: store.storeCode,
        region_id: store.regionId,
        lifecycle_stage: store.lifecycleStage,
        status: store.status,
      })),
      permissions,
    };
  }
}
