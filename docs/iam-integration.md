# 智能填报接入 IAM V1

适用范围为 [integration 工单](../../integration/IAM与智能填报跨项目契约差异清单.md) 的智能填报侧。以 [IAM V1 接入规范](../../iam-center/docs/iam-cross-language-integration-guide.md) 和 [14 个消费接口](contracts/base-platform.yaml) 为依据。原计划保留历史口径，开发与部署按本记录替换多租户二次登录、静态回源凭证和旧微信三态。业务 API 版本 0.1.21。

## 部署与登记 · 01、07、09、12、16、25

每个环境单独登记同一启用产品下的 WEB 和 WECHAT_MINI。以下 FORM、地址和客户端 ID 仅用于说明。BFF_CLIENT_SECRET 及 IAM_REDIS_URL 由部署环境注入。Compose 透传服务端变量，证书目录需用部署覆盖文件只读挂载到容器。IAM 登记证书指纹、服务、对应产品及来源白名单。

```dotenv
BASE_PLATFORM_MODE=http
BASE_PLATFORM_URL=https://iam.example.com
IAM_ISSUER=https://iam.example.com
IAM_JWKS_URL=https://iam.example.com/.well-known/jwks.json
IAM_PRODUCT_CODE=FORM
IAM_MEMBERS_URL=https://iam-internal.example.com
IAM_MEMBERS_CERT=/run/iam/client.pem
IAM_MEMBERS_KEY=/run/iam/client.key
IAM_MEMBERS_CA=/run/iam/ca.pem
IAM_TIMEOUT_MS=3000
BFF_ORIGIN=https://store.example.com
BFF_CLIENT_ID=cli_00000000000040008000000000000001
BFF_SCOPE=openid
IAM_MINI_CLIENT_ID=cli_00000000000040008000000000000002
VITE_IAM_CLIENT_ID=cli_00000000000040008000000000000002
VITE_IAM_BASE_URL=https://iam.example.com/api
```

1. WEB 精确回调为 https://store.example.com/api/v1/bff/callback。登记 iam.invitation.entries.FORM.url 为 https://store.example.com/，client-id 为同一 WEB 标识。小程序构建只用两个 VITE_IAM 变量和业务服务地址。生产禁用测试登录。不得把 WEB 密钥或微信密钥发给前端。
2. 服务端构建后，在已注入上述环境变量的 server 目录运行 `node dist/config/check-iam.js /path/to/registration.json`。文件包含 IAM 公开 Product 对象 product、Client 数组 clients，以及从证书登记和 Redis 订阅键后缀核实的产品码 certificate_product、redis_product。不要提供密钥。检查配置和登记、发现元数据、回调、双端产品一致性。证书握手、网络白名单和 ACL 权限还需实测。
3. IAM_REDIS_URL 使用独立只读用户，订阅键只允许登记产品后缀，其余四类按规范，限 GET/MGET。业务 Redis 独立。回源、成员、邀请均用 IAM_MEMBERS_* 内网 mTLS，绝不透传用户凭证。只有明确 404 AUTH_CONTEXT_NOT_FOUND 视为撤销。普通网关 404、损坏快照和双故障均拒绝访问。缓存保护态不回源覆盖。
4. 先执行增量迁移 202612250003_iam_profiles，生成 Prisma Client，再部署业务服务、同源 BFF 和两端。旧登录态失效，用户需重登。保留原有权限表、Prisma 租户扩展和离线分区。业务 /me 增加 client_id、session_ref，后者仅用于比较会话，不可认证。
5. 本仓执行 `python -m unittest discover -s docs/contracts`，使用 PyYAML、jsonschema 和 openapi-spec-validator。相邻 iam-center 存在时比较所有被消费的操作和引用组件。integration 原脚本的请求仍为旧版，旧请求必须被两边拒绝。不要用该脚本的退出码判定新版上线。

## 登录和错误处理 · 02–08、10–11、13–18、22

- Portal 负责个人账号短信登录、密码登录和找回。专用管理账号不进入本产品。Web 通过 BFF 处理授权码，客户端只持安全 Cookie，写请求沿用 Origin、CSRF 与页面身份检查。邀请入口先清片段，再以同源 POST /api/v1/bff/invitation 和 X-Invitation-Entry 头换授权跳转地址。禁止记录片段、回调查询串、请求体和跳转地址。失败终止，不自动进入其他企业。
- GET /api/v1/bff/session 返回 user_id、tenant_id、permissions 和 X-CSRF-Token 响应头。GET /api/v1/bff/tenants 代理 IAM 本人候选，返回 account_id、tenant_id、tenants。POST /api/v1/bff/switch-tenant 接收 tenant_id，转 Bearer 和 target_tenant_id。退出见[管理端契约](contracts/README.md#016-管理授权与退出)。[微信登录、切换和刷新](微信小程序登录请求响应契约.md)单独说明。
- 只有 401 TOKEN_EXPIRED 可被动合并刷新一次。停用、撤销、版本变化和重放须重登。403 不刷新。保护态、回源失败返回 503 和 50003，暂缓访问。保留业务 requestId、可用的上游 request_id 和 Retry-After，不回显原始错误。请求结果不明时禁止重发一次性凭据。IAM 内网服务认证失败由部署方处理。

## 成员、定向邀请与离企 · 19–24

- IAM 租户管理员手动分享邀请，员工接受后才能在有效目录检索。已在企业的个人账号可直接在产品内授权。只把获批的个人账号加入对应租户的 ORG_ADMIN_BINDINGS、WORK_ADMIN_BINDINGS 或 TAG_ADMIN_BINDINGS。各项独立授权。
- 新增或恢复角色、授予管辖前，通过现有 IAM_MEMBERS_URL 和 mTLS 调用 `POST /internal/iam/tenants/{tenant_id}/members/active-batch`。租户取自会话，正文 account_ids 为 1～200 个互异的小写 UUID。按 items 中的 account_id 匹配 display_name，不依赖顺序，不缓存。仅当前租户有效个人成员命中。单人未命中返回 404，状态无法确认或响应异常时整批 503，不写授权。单独停用不依赖 IAM。历史 `/batch` 仅用于展示。
- 本人建档取已验证的租户及账号。非空 invitation_id 仅在本地事务写入一次基础资格记录。无定向依据时保留原有策略。记录不能替代即时鉴权，重复读取不会重置撤销时间。基础入口只提供本人、空工作台、切换及退出，预分配直接读取有效业务绑定。绝不根据邀请创建门店、管理名单或督导管辖。
- **离企人工核对**。按企业和账号核实移除与临时禁用。移除前列出未结整改、巡查、记事与复核，按工作交接流程指定有效接任人，保留历史姓名快照。停用该企业绑定，移除管辖及三类特权名单，核实所有副本已加载。按企业单独登记撤权时间、交接人、复核人。IAM 移除后确认旧凭证失效。紧急移除先在 IAM 停权，随后完成同一清单，复核前不得重新邀请。重新加入只恢复本次批准的分配，检查其他企业不受影响。临时停用恢复仍须重登，不能只凭版本变化判定重新入企。

## 联验边界 · 16、22–26

使用两个企业、零门店和有门店账号、独立产品、不同 AppID 核验偏好和撤销。确认旧标签写入被拒、跨企业草稿与离线队列不混用、授权变更后权限收回。服务端有流量时约每分钟输出 iam_auth_state，汇总缓存命中、合并数、实际回源次数、限流与回源 P95/P99 毫秒值。结合 IAM Outbox 最老积压，按环境联签时延。IAM 短信、真实微信绑定、证书、Redis ACL、SSO 和传播时间需要部署联验。微信通知保持站内和受控模拟，OQ-11 未签前不真发。
