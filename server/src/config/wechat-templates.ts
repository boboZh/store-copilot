import { z } from 'zod';
import { clientId } from './env.schema';

export const storeAppId = 'wxce80debca7b67e81';
// 2026-12-31 用此 AppID 的微信模板列表逐项核对过 ID 与字段顺序。
export const storeTemplates = [
  {
    // 76601 整改问题通知
    scene: 'FOOD_SAFETY_DISPATCH',
    template_id: 'rkzdHDwybFSezUKh_SPIvXJy-MYqtVPK4cza4eHNpUU',
    fields: [
      { key: 'thing2', source: 'store' },
      { key: 'thing1', source: 'notice' },
      { key: 'thing4', source: 'reason' },
      { key: 'thing5', source: 'tip' },
    ],
  },
  {
    // 79895 整改验收提醒
    scene: 'VERIFY_PENDING',
    template_id: '8ujIV2RRVchaAuKnXEGPSf9lYCVMSJJ8fJrw0zkhQwQ',
    fields: [
      { key: 'thing1', source: 'store' },
      { key: 'thing2', source: 'task' },
      { key: 'time3', source: 'submitted' },
    ],
  },
  {
    // 79943 门店巡检整改任务逾期提醒
    scene: 'OVERDUE_ALERT',
    template_id: 'GDC2Wdc6xn62ZqoMmtJxqkJZwaGyBtVpEWyKQ5BDtjA',
    fields: [
      { key: 'thing1', source: 'store' },
      { key: 'thing2', source: 'task' },
      { key: 'time3', source: 'deadline' },
      { key: 'thing4', source: 'tip' },
    ],
  },
] as const;

// Produce the same explicit JSON for the API and worker. Never infer a deployment
// or turn sending on just because the catalog is bundled with the application.
export function storeTemplateConfig(client: string, environment: string) {
  const registration = {
    client_id: clientId.parse(client),
    app_id: storeAppId,
    environment: z.enum(['developer', 'trial', 'formal']).parse(environment),
    version: '20261230-v1-' + environment,
    approved: true,
  };
  return JSON.stringify(storeTemplates.map((item) => ({ ...registration, ...item })));
}

if (require.main === module) {
  const { IAM_MINI_CLIENT_ID, WECHAT_ENV } = process.env;
  console.log(storeTemplateConfig(IAM_MINI_CLIENT_ID ?? '', WECHAT_ENV ?? ''));
}
