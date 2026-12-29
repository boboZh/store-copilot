# 智能填报 · 双端统一授权专项

**2026-12-29 M9**　[Store 回归记录](m9-regression.md) · [83 项授权核对](m9-operation-checks.md) · [跨仓联验记录](../../../integration/docs/iam-store-rbac/11-m9-verification.md)。正式环境和真机体验待验。

**2026-12-28 单条转派**　[R6 与 AC39–AC44](../store-rbac-requirements.md#单条转派执行人) · [目标矩阵](03-permission-matrix.md#单条转派目标矩阵) · [升级要求](02-database-design.md#单条转派目录升级) · [F5](06-business-flow-design.md#单条转派) · [S4](07-api-design.md#单条转派接口)。目录版本 3 及单条转派已实现，隔离迁移和逐项自测见[开发进度](../../roadmap.md)。

**2026-12-28 工单 26**　[微信订阅消息实现方案](../../../integration/docs/iam-store-rbac/08-wechat-subscription.md) · [C07](../../../integration/docs/iam-store-rbac/02-identity-contract.md) · [WX-03、WX-04](08-development-plan.md) · [WX-05 验收](../../../integration/docs/iam-store-rbac/05-integration-acceptance.md)。以下 M0 状态为历史基线，实际进度见[开发进度](../../roadmap.md)。

2026-12-27，M0 设计冻结稿。下列接口、模型和用例均待实施。本目录的 M3–M9 属于权限专项，与[原计划](../../plan.md)和[开发进度](../../roadmap.md)同名历史里程碑分开编号。未运行迁移或目标功能测试。

| 开发上下文 | 先读 | 实施入口 |
|---|---|---|
| 全部 | [现状与边界](01-technical-design.md)、[需求 R1–R10 和 AC01–AC44](../store-rbac-requirements.md)、[工作项](../product-admin-changes.md) | [34 项开发计划](08-development-plan.md)、[本项目验收](09-test-plan.md) |
| M3、M5 | [目标数据库](02-database-design.md)、[权限矩阵](03-permission-matrix.md)、[鉴权与委派](04-authorization-design.md) | 目录、种子、策略、角色与成员授权 |
| M4 | [跨项目身份契约](../../../integration/docs/iam-store-rbac/02-identity-contract.md)、[会话](05-session-design.md) | IAM 客户端、本人档案、Web BFF 与小程序 |
| M5–M8 | [业务流程](06-business-flow-design.md)、[业务 API 变更](07-api-design.md)、[权限矩阵](03-permission-matrix.md) | 按入口落地授权和流程复验 |
| M9 | [联合验收](../../../integration/docs/iam-store-rbac/05-integration-acceptance.md)、[追踪](../../../integration/docs/iam-store-rbac/06-requirement-traceability.md) | 双端、SQL、契约、异步和环境证据 |

[决策记录](../open-questions.md)与最新需求覆盖[原盘点](../store-rbac-inventory.md)、[IAM V1 手册](../iam-integration.md)、[交接说明](../work-handover.md)和[现行契约](../contracts/README.md)中的旧口径。按项目 [AGENTS.md](../../AGENTS.md) 记录实际进度，保留用户未提交变更。正式契约、指纹和测试须在相应实现任务一起更新。
