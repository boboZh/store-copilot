# M9 单项授权回归索引

按[目录版本 3](03-permission-matrix.md)的顺序。范围 T 为租户，R 为区域，S 为本店，M 为全部来源，D 为委派边界。表中身份是场景职责，岗位名称不作为判据。

[公共测试](../../server/test/rbac-db-scope.spec.ts)以同租户改名副本逐项比对五个预置角色，415 个布尔值一致。对 82 个可配置项，用自定义角色和租户 USE 范围依次验证允许、去掉权限拒绝、恢复权限再去掉范围拒绝。资格项走候选查询，不能当操作入口。产品管理员独有的 delegation.update 另走 Web 角色测试。

下表的编号是本次 D 组文件内从 1 开始的 Jest 用例顺序，后缀对应 `server/test/rbac-db-后缀.spec.ts`。链接定位相关流程套件。反例列为逐项复核条件，公共层的正反断言、相关流程测试与联验手工步骤分开计，不代表 83 条反例各有独立端到端用例。

| 权限 | 场景身份 | 范围 | 反例 | 相关数据库用例 |
| --- | --- | --- | --- | --- |
| `region.read` | 区域持有人 | R | 邻区树不可见 | [organization 3](../../server/test/rbac-db-organization.spec.ts) |
| `region.create` | 区域持有人 | R/T | 非租户范围建根 | [organization 2](../../server/test/rbac-db-organization.spec.ts) |
| `region.update` | 区域持有人 | R | 只有读权时修改 | [organization 6](../../server/test/rbac-db-organization.spec.ts) |
| `region.status` | 区域持有人 | R | 影响范围外子树 | [organization 4](../../server/test/rbac-db-organization.spec.ts) |
| `region.delete` | 区域持有人 | R | 区域仍有引用 | [organization 4](../../server/test/rbac-db-organization.spec.ts) |
| `store.read` | 门店管理者 | S | 越区记录计入数量 | [organization 3](../../server/test/rbac-db-organization.spec.ts) |
| `store.create` | 门店管理者 | R | 在区域外创建 | [organization 2](../../server/test/rbac-db-organization.spec.ts) |
| `store.update` | 门店管理者 | S | 用资料更新夹带启停 | [organization 6](../../server/test/rbac-db-organization.spec.ts) |
| `store.status` | 门店管理者 | S | 只持资料更新权 | [organization 4](../../server/test/rbac-db-organization.spec.ts) |
| `store.move` | 门店管理者 | S+R | 目标区域越界 | [organization 5](../../server/test/rbac-db-organization.spec.ts) |
| `store.default.read` | 门店管理者 | S | 只有更新权时读取 | [defaults 6](../../server/test/rbac-db-defaults.spec.ts) |
| `store.default.update` | 门店管理者 | S | 拼接两份授权凑资格 | [defaults 1](../../server/test/rbac-db-defaults.spec.ts) |
| `member.read` | 受托人 | D | 历史任职充当有效成员 | [grants 7](../../server/test/rbac-db-grants.spec.ts) |
| `grant.read` | 受托人 | D | 范围缩小后沿用旧游标 | [grants 12](../../server/test/rbac-db-grants.spec.ts) |
| `grant.create` | 受托人 | D | 确认前候选失效 | [grants 5](../../server/test/rbac-db-grants.spec.ts) |
| `grant.update` | 受托人 | D | 修改前已有区外范围 | [grants 3](../../server/test/rbac-db-grants.spec.ts) |
| `grant.revoke` | 受托人 | D | 仅可见不可管理 | [grants 3](../../server/test/rbac-db-grants.spec.ts) |
| `role.read` | 受托人 | D | 跨企业读定义 | [roles 18](../../server/test/rbac-db-roles.spec.ts) |
| `role.create` | 受托人 | D | 增加清单外权限 | [roles 2](../../server/test/rbac-db-roles.spec.ts) |
| `role.copy` | 受托人 | D | 复制时继承原授权 | [roles 1](../../server/test/rbac-db-roles.spec.ts) |
| `role.update` | 受托人 | D | 修改自己持有的角色 | [roles 11](../../server/test/rbac-db-roles.spec.ts) |
| `role.disable` | 受托人 | D | 影响范围外持有人 | [roles 12](../../server/test/rbac-db-roles.spec.ts) |
| `role.delete` | 受托人 | D | 角色仍有持有人 | [roles 5](../../server/test/rbac-db-roles.spec.ts) |
| `role.permissions.update` | 受托人 | D | 赋予不可授予的差异 | [roles 9](../../server/test/rbac-db-roles.spec.ts) |
| `delegation.update` | 产品管理员 | T | 受托角色继续委派 | [roles 9](../../server/test/rbac-db-roles.spec.ts) |
| `handover.preview` | 交接人 | S/M | 混合批次少一个来源 | [transfers 2](../../server/test/rbac-db-transfers.spec.ts) |
| `handover.submit` | 交接人 | S/M | 最后一条版本变化 | [transfers 3](../../server/test/rbac-db-transfers.spec.ts) |
| `departure.preview` | 离职办理人 | T | 只有门店范围 | [departures 1](../../server/test/rbac-db-departures.spec.ts) |
| `departure.start` | 离职办理人 | T | 与派单竞争后重复启动 | [departures 3](../../server/test/rbac-db-departures.spec.ts) |
| `departure.complete` | 离职办理人 | T | 停用店仍有余项 | [departures 2](../../server/test/rbac-db-departures.spec.ts) |
| `tag.read` | 字典维护人 | T | 仅门店范围查全企 | [tags 1](../../server/test/rbac-db-tags.spec.ts) |
| `tag.create` | 字典维护人 | T | 计入系统其他后超限 | [tags 5](../../server/test/rbac-db-tags.spec.ts) |
| `tag.update` | 字典维护人 | T | 修改系统其他 | [tags 2](../../server/test/rbac-db-tags.spec.ts) |
| `tag.status` | 字典维护人 | T | 混合改名启停缺一权 | [tags 2](../../server/test/rbac-db-tags.spec.ts) |
| `keyword.read` | 字典维护人 | T | 跨分类复用游标 | [tags 6](../../server/test/rbac-db-tags.spec.ts) |
| `keyword.promote` | 字典维护人 | T | 重复转正 | [tags 4](../../server/test/rbac-db-tags.spec.ts) |
| `rule.read` | 规则维护人 | T | 店级读租户配置 | [tags 1](../../server/test/rbac-db-tags.spec.ts) |
| `rule.update` | 规则维护人 | T | 阈值低于现有标签数 | [tags 2](../../server/test/rbac-db-tags.spec.ts) |
| `memo.create` | 录入人 | S | 越店提交 | [memos 8](../../server/test/rbac-db-memos.spec.ts) |
| `memo.own.read` | 本人 | S | 读取他人原图 | [memos 6](../../server/test/rbac-db-memos.spec.ts) |
| `memo.managed.read` | 管理卡读者 | S | 不可见卡影响置顶 | [memos 1](../../server/test/rbac-db-memos.spec.ts) |
| `memo.handover.read` | 交班读者 | S | 未授权读取交班 | [memos 2](../../server/test/rbac-db-memos.spec.ts) |
| `memo.handover.assign` | 交班提交人 | S | 接收人缺回执能力 | [memos 2](../../server/test/rbac-db-memos.spec.ts) |
| `memo.handover.ack` | 指定接收人 | S | 公共交班回执 | [memos 2](../../server/test/rbac-db-memos.spec.ts) |
| `memo.card.create` | 作者 | S | 原单不可编辑 | [memos 4](../../server/test/rbac-db-memos.spec.ts) |
| `memo.convert` | 转单人 | S | 重复生成同一来源 | [memos 5](../../server/test/rbac-db-memos.spec.ts) |
| `inspection.create` | 巡查提交人 | S | 越店录入 | [inspections 14](../../server/test/rbac-db-inspections.spec.ts) |
| `inspection.read` | 当前负责人 | S | 仅历史提交人 | [inspections 12](../../server/test/rbac-db-inspections.spec.ts) |
| `inspection.received.read` | 接任人 | S | 无同单交接凭证 | [defaults 7](../../server/test/rbac-db-defaults.spec.ts) |
| `inspection.card.create` | 当前负责人 | S | 已确认后补卡 | [inspections 10](../../server/test/rbac-db-inspections.spec.ts) |
| `inspection.card.update` | 当前负责人 | S | 改选失效人 | [inspections 6](../../server/test/rbac-db-inspections.spec.ts) |
| `inspection.card.discard` | 当前负责人 | S | 已下发再剔除 | [inspections 10](../../server/test/rbac-db-inspections.spec.ts) |
| `inspection.evaluate` | 当前负责人 | S | 仅派单权查评价人 | [inspections 3](../../server/test/rbac-db-inspections.spec.ts) |
| `inspection.target.eligible` | 被评价人 | S | 仅有执行资格 | [inspections 1](../../server/test/rbac-db-inspections.spec.ts) |
| `inspection.confirm` | 当前负责人 | S | 第二卡失败后残留首单 | [inspections 17](../../server/test/rbac-db-inspections.spec.ts) |
| `action.read` | 参与人 | S/M | 仅历史职责 | [actions 1](../../server/test/rbac-db-actions.spec.ts) |
| `action.attention.read` | 跟进人 | S | 隐藏任务计入统计 | [actions 2](../../server/test/rbac-db-actions.spec.ts) |
| `action.rectify.execute` | 执行人 | S | 缺整改后照片 | [verification 1](../../server/test/rbac-db-verification.spec.ts) |
| `action.rectify.review` | 复核人 | S | 仅有权但非本人职责 | [verification 3](../../server/test/rbac-db-verification.spec.ts) |
| `action.prep.execute` | 执行人 | S | 缺说明 | [verification 2](../../server/test/rbac-db-verification.spec.ts) |
| `action.prep.review` | 复核人 | S | 已交接仍验收 | [verification 4](../../server/test/rbac-db-verification.spec.ts) |
| `action.prep.complete` | 复核人 | S | 写后读取无权详情 | [verification 5](../../server/test/rbac-db-verification.spec.ts) |
| `action.prep.close` | 复核人 | S | 已闭环再次关闭 | [verification 2](../../server/test/rbac-db-verification.spec.ts) |
| `action.plan.execute` | 执行候选 | S | 跨授权拼接门店 | [plans 5](../../server/test/rbac-db-plans.spec.ts) |
| `action.plan.progress` | 执行或复核人 | S | 非参与者写进展 | [plans 3](../../server/test/rbac-db-plans.spec.ts) |
| `action.plan.review` | 复核人 | S | 未到复盘日 | [plans 3](../../server/test/rbac-db-plans.spec.ts) |
| `action.plan.create` | 复核人 | S | 同标识更换内容 | [plans 2](../../server/test/rbac-db-plans.spec.ts) |
| `action.transfer` | 当前两责 | S/M | 同版本竞争覆盖 | [single-transfer 17](../../server/test/rbac-db-single-transfer.spec.ts) |
| `action.defer` | 复核人 | S | 红线缺原因 | [plans 3](../../server/test/rbac-db-plans.spec.ts) |
| `handover.assignee.receive` | 接收人 | S/M | 未覆盖整批来源 | [transfers 2](../../server/test/rbac-db-transfers.spec.ts) |
| `handover.reviewer.receive` | 接收人 | S/M | 仅有接执行资格 | [transfers 4](../../server/test/rbac-db-transfers.spec.ts) |
| `handover.inspection.receive` | 接收人 | S | 缺编辑能力 | [transfers 9](../../server/test/rbac-db-transfers.spec.ts) |
| `sop.task.receive` | 执行候选 | S/M | 提报建议缺池读权 | [single-transfer 9](../../server/test/rbac-db-single-transfer.spec.ts) |
| `sop.read` | 池读者 | M | 少一来源仍看详情 | [sop 2](../../server/test/rbac-db-sop.spec.ts) |
| `sop.frequency.read` | 提报人 | M | 阈值不足 | [sop 1](../../server/test/rbac-db-sop.spec.ts) |
| `sop.promote` | 提报人 | M | 同一来源重复提报 | [sop 4](../../server/test/rbac-db-sop.spec.ts) |
| `sop.review` | 复核人 | M | 借用他人职责 | [sop 6](../../server/test/rbac-db-sop.spec.ts) |
| `sop.export` | 导出人 | M | 收缩范围后沿用旧链接 | [files 4](../../server/test/rbac-db-files.spec.ts) |
| `memo.ai.retry` | 作者 | S | 旧批次迟到 | [ai 1](../../server/test/rbac-db-ai.spec.ts) |
| `inspection.ai.retry` | 当前负责人 | S | 已撤权仍重试 | [ai 2](../../server/test/rbac-db-ai.spec.ts) |
| `loss.alert.read` | 预警接收人 | S | 缺来源读权 | [session 2](../../server/test/rbac-db-session.spec.ts) |
| `notification.read` | 接收人 | S/M | 已撤权来源计入未读 | [notifications 2](../../server/test/rbac-db-notifications.spec.ts) |
| `notification.mark` | 接收人 | S/M | 标记无权来源 | [notifications 2](../../server/test/rbac-db-notifications.spec.ts) |
