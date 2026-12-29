# 09　Store 测试与回归门禁

本页是后续执行说明，M0 未实施目标模型、接口或用例。原项目历史进度与已跑的旧契约检查均不代表以下测试通过。

## 1. 任务卡的可执行命令

从 Store Copilot 根目录执行。三端 Node ≥22.18、各自 lockfile、已安装依赖和仓库内 Prisma 6。Python 环境须有 PyYAML、jsonschema、openapi-spec-validator、openapi-schema-validator。D 组只在确认可丢弃且隔离的 PostgreSQL 16 新库与测试 Redis 执行；数据库地址用测试环境注入，避免自动读取本地运行库。先 D 再 S，S 组专库单独按 D 组的空库校验及 deploy 步骤准备，两个数据库必须给不同库名。S、D 的连接使用测试专用账号并核对实际主机、库名及 Redis 实例，禁止使用日常库，涉及同一业务域的多卡并行验证各用独立库和 Redis 命名空间。涉及开发环境服务仅关闭自己启动的进程。

**S · 服务端**

```sh
(
  set -e
  export DATABASE_URL="${RBAC_SUITE_DATABASE_URL:?须为独立已部署的隔离测试库}"
  test "$DATABASE_URL" != "${RBAC_TEST_DATABASE_URL:-}"
  export REDIS_HOST="${RBAC_SUITE_REDIS_HOST:?请设置隔离测试参数}"
  export REDIS_PORT="${RBAC_SUITE_REDIS_PORT:?请设置隔离测试参数}"
  export REDIS_DB="${RBAC_SUITE_REDIS_DB:?请设置隔离测试参数}"
  export REDIS_KEY_PREFIX="${RBAC_SUITE_REDIS_KEY_PREFIX:?请设置隔离测试参数}"
  export REDIS_PASSWORD="${RBAC_SUITE_REDIS_PASSWORD?请显式设置密码或空值}"
  export IAM_REDIS_URL="${RBAC_SUITE_IAM_REDIS_URL:?请设置隔离只读IAM测试连接}"
  cd server
  npm run prisma:generate
  npm run typecheck
  npm run lint
  npm test -- --runInBand
  npm run build
)
```

**W · 后台**

```sh
(cd admin-web && npm run typecheck && npm run lint && npm test && npm run build)
```

**M · 微信小程序**

```sh
(cd miniapp && npm run typecheck && npm run lint && npm test && npm run build:mp-weixin)
```

**D · 空库和真实事务**

```sh
(
  set -e
  export REDIS_HOST="${RBAC_TEST_REDIS_HOST:?请设置隔离测试参数}"
  export REDIS_PORT="${RBAC_TEST_REDIS_PORT:?请设置隔离测试参数}"
  export REDIS_DB="${RBAC_TEST_REDIS_DB:?请设置隔离测试参数}"
  export REDIS_KEY_PREFIX="${RBAC_TEST_REDIS_KEY_PREFIX:?请设置隔离测试参数}"
  export REDIS_PASSWORD="${RBAC_TEST_REDIS_PASSWORD?请显式设置密码或空值}"
  export IAM_REDIS_URL="${RBAC_TEST_IAM_REDIS_URL:?请设置隔离只读IAM测试连接}"
  export DATABASE_URL="${RBAC_MIGRATION_DATABASE_URL:?请先指定可丢弃新库的部署连接}"
  : "${RBAC_TEST_DATABASE_URL:?请先指定同一测试库的受限应用连接}"
  test "$(psql "$DATABASE_URL" -Atc 'select current_database()')" = "$(psql "$RBAC_TEST_DATABASE_URL" -Atc 'select current_database()')"
  test "$(psql "$DATABASE_URL" -Atc 'select current_user')" != "$(psql "$RBAC_TEST_DATABASE_URL" -Atc 'select current_user')"
  test "$(psql "$DATABASE_URL" -Atc "select count(*) from pg_tables where schemaname='public'")" = 0
  cmp docs/contracts/schema.prisma server/prisma/schema.prisma
  server/node_modules/.bin/prisma validate --schema server/prisma/schema.prisma
  (cd server && npm run prisma:deploy && npm run prisma:generate)
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/contracts/test.sql
  psql "$DATABASE_URL" -c "select indexname,indexdef from pg_indexes where schemaname='public' order by indexname"
  export DATABASE_URL="$RBAC_TEST_DATABASE_URL"
  (cd server && npm test -- --runInBand rbac-db)
)
```

D 组部署和运行连接指向同一隔离实例同一数据库，使用不同账号，部署账号只执行基线及 SQL 测试夹具，rbac-db 必须使用受限应用账号验证种子调用与直写拒绝。M3-S01 同步改造 test.sql、约束和快照的测试数据，新增 `server/test/rbac-db.spec.ts` 作为上述真实连接测试入口，必须硬性要求 DATABASE_URL 等于本次显式注入的专用测试 URL（D 用 RBAC_TEST_DATABASE_URL，S 用 RBAC_SUITE_DATABASE_URL），拒绝连接其他库或使用默认值。M3-S02 起包含种子重跑验证。后续每个标 D 的任务将相应并发或数据库断言纳入 rbac-db 系列。S 运行时同样显式提供测试 URL 并与 D 的数据隔离。额外用第二个空库执行 [现有说明](../contracts/README.md) 中的 Prisma migrate diff、constraints.sql、test.sql 路径，与 deploy 后的表、索引、触发器清单逐项比对。两条路径各执行一次约束，禁止叠加。

**K · 接口与指纹**

```sh
python3 -B -m openapi_spec_validator docs/contracts/base-platform.yaml docs/contracts/openapi.yaml
python3 -B -m unittest discover -s docs/contracts -p 'test_contracts.py'
python3 -B -m unittest discover -s docs/contracts -p 'test_iam_v1.py'
shasum -a 256 -c docs/contracts/SHA256SUMS
```

M0 已按专项补充指示同步 `base-platform.yaml` 中受邀产品说明并保留原指纹，预期该项不符，详见[跨仓变更清单](../../../integration/docs/iam-store-rbac/03-contract-changes.md)。M4-S01 前单独记录这项差异及 IAM 提供方先行改版造成的相邻仓比对差异，不能标绿，也不要求 M3 提前修改消费契约。M3 的 K 门禁只验本卡所改的表、约束、测试、种子和对应指纹。M4-S01 在获准的开发阶段统一更新消费契约、样例、版本和指纹，之后所有 K 组命令需全通过。缺少相邻 IAM 仓导致的 skip 不算联验。`integration/check_contracts.py` 中历史微信与切企样例不符合当前协议，不得以其旧退出码代替新版校验。

## 2. 测试夹具与断言

- 企业甲、乙，产品 P、Q，甲有订阅与停订两个时间段。甲区域 R 下有子区 R1 和门店 A，另一区 R2 有门店 B，另备停用店 C；两企业可以同名。个人甲员在甲有旧任职 m1、新任职 m2，在乙有 m3，分别保留同版本号的样例。另准备两位产品管理员、普通受邀成员、仅有区域委派的成员、临时禁用成员、未订阅微信成员。
- 五个预置角色各复制一个同权异名副本，再建同名零权限角色。设置甲角色在 A 具执行权、乙角色在 B 只有查看权、丙角色同时覆盖 A/B。给同一人任意两种角色。用不同浏览器会话与小程序各自选角。默认人样例包括空值、部分合格、同人双责、已失效和核验超时。
- 每种动作除成功外，至少覆盖缺操作、越店、授权缩小、流程前置不符和跨租户 ID。对拒绝写比较前后 revision、任务、日志、确认回执、通知和审计。按 requestId 和关系关联证据，禁止记录票据或真实个人信息。可见性同时比列表主键集合、总数、分页、详情、缩略图、附件和导出，防止只隐藏按钮。

| 验证项 | 自动化入口与操作 | 必须观察 | 任务与验收 |
|---|---|---|---|
| T01 目标库与种子 | rbac-db 以实际应用账号双连接同时初始化，再尝试直接写内置定义、修改权限边及回退种子版本，手改词条、阈值后重跑；构造重复活跃授权、错租户关联和不合法范围 | 一份系统定义，不覆盖租户改名，非法 FK/唯一性拒绝，双店长合法，首位管理员能建区建店 | M3-S01–M3-S04、M5-S03，AC01、AC29 |
| T02 统一鉴权 | 新增矩阵参数化测试，遍历所有码及预置向量，逐行复制改名，分别删权限和范围；执行同一资源的 Prisma 与固定 SQL | 角色名无影响，业务条件和完整范围始终必要。201 人核验分两批且无逐人查询 | M3-S03、M6-S05，AC02、AC07、AC24、AC36 |
| T03 五态与消费 | 扩展 iam-state、iam-internal、iam-v1、iam-cache-timeout、test-phone，注入 BLOCKED、REVOKED、乱码、缺项、证书失败、同版本新关系、晚到旧快照 | 按 C03–C06 拒绝或回源，UNKNOWN 不清授权；断订保留原记录，恢复不复活旧会话 | M4-S01、M4-S02，AC11、AC17–AC20、AC23、AC35 |
| T04 登录与会话 | bff-callback、bff-session、bff-rotation、bff-storage、admin-web/tests/iam.test.mjs、miniapp/test/auth.test.cjs，重复读取不变版，控制两次响应释放次序并切换角色 A→B→A，IAM 切企成功后断开关闭确认再重试，旧 AT 直提必须失败 | 旧版本即使同权限也拒绝，旧成功不能覆盖先到的禁用，同 AT 的明确撤销仍清理，其他端和账号正常 | M4-S03–M4-S05，AC03、AC07、AC27 |
| T05 角色委派和管理 | admin-access、organization-boundaries 加 Web 路由测试。直接调用所有管理端点，尝试夹带权限、授权本人、改跨区共享定义、转委派，另一个事务改持有人，比较同样仅展示 A 店的完整授权与跨界裁剪授权的只读动作和直接提交结果，检查只读字段不可写，比较仅自身 MANAGE 和另有引用的软删 | 仅允许集合内修改，不泄漏其他分支，撤权后旧预览无效，管理员不能从产品内授予 IAM 身份 | M5-S01–M5-S06，AC08、AC24–AC26、AC29 |
| T06 人选与确认 | memo-review、memo-concurrent-replay、inspection-review、inspection-claim 及新增四类创建测试。对每个字段分别令缺配、不适用、无候选、提交前失效，再双击提交；仅写无读验证回执和重放不泄露详情，分别只授评价或派单直查人选 | 预览无单，只有确认成功才写，重复一份，失败不替换人或覆盖配置。归档不生成任务。语音或文本明确指定与页面选择同效，改选后刷新、重进保留，已提取但无资格或失效须重选。未提取到人选时按原适用规则预选。核对刷新、重进、改选保存、无候选和二次确认拦截。直接手选、已有甲改乙、接受默认、保留 AI 人选分别确认，按卡核对任务与卡片的任职、账号、姓名一致。首次 AI 快照不变，刷新或重进显示确认时人选，字典失败和后续转派不影响显示。第二卡写入失败整批回滚 | M6-S01–M6-S04、M6-S07、M8-S01，AC04–AC06、AC12、AC30–AC33、AC36–AC38 |
| T07 任务与交接 | report-lists、report-history、report-outcomes、transfers 加 PG 两连接。201 项最后一项改 revision，重放旧预览、强制门店锁冲突；交接后执行、复核、打回、延期 | 整批回滚，NOWAIT 冲突可恢复；证据、原截止、最新提交和打回标志正确，原关系失权 | M6-S05–M6-S07、M7-S01，AC06、AC16、AC24、AC32、AC33 |
| T07a 单条转派 | 按下方专项用例复核目标矩阵、迁移、业务 API 和小程序 | 列表、详情、预览和写入条件一致。转出后按当前职责和提交结果更新页面，不影响 PC 交接、巡查接任、复核及延期 | M6-S07 增量，AC39–AC44 |
| T08 生命周期 | 新增 departures 集成测试，离职开始与派入双向抢锁，IAM 核验后移除，补办前重入，原关系查快照，停用店和处理中巡查阻塞 | 无遗漏余项；办理离职后不再新增派入，旧关系清理不会停新关系。无成员扫描和催办提醒 | M7-S02–M7-S04，AC09–AC23 |
| T09 多来源与周边 | 新增 SOP 端到端，跨店建议按权限缩减，再从通用详情、日志、转派、PC 交接和导出链接读取 | 每条路径都要求覆盖全部来源。巡查直生与提报区分，单店提报也验池读权。撤销后重复下载拒绝 | M7-S01、M8-S01、M8-S03，AC07、AC24、AC38 |
| T10 异步与离线 | ai-context、ai-output、ai-batch、ai-worker、ai-watchdog、voice-gateway、queue-correction、voice-offline。核对无评价或派单权限时 AI 入参不带对应候选，验证 AI 仅提取明确指定的人选，不猜测。模拟断线、超时、迟到轮次、撤后重授、换企业 | 无越权落库、重放或误出队；保留原文、既有快照、重试预算和清图约束 | M8-S02–M8-S04，AC07、AC21、AC28、AC30 |
| T11 通知 | 新增通知数据库与模拟发送测试。去掉评价资格、订阅意愿，模拟 08:59、09:00、09:30、跨日、并发领取、重投及 43101 | 无权者不入选；收件箱与未读一致；仅三类微信，免扰、真实发送日去重与共享 QPS 生效 | M8-S05、M8-S06，AC21、AC34 |
| T12 回归 | 运行 S/W/M/D/K，检查控制器、Fastify WebSocket、Worker、SQL、配置、部署样例及旧契约引用。重测历史计划第 7 节对应的语音、AI、隔离、任务、提醒 | 指纹与两份 schema 一致；历史业务行为除明确替代部分外均保持；M3-AC01 至 M3-AC06 按历史命名空间单列 | M9-S01、M9-S02、M9-I01，AC01–AC44 |

### T07a 单条转派专项用例

按[需求验收场景](../store-rbac-requirements.md#单条转派验收)执行。见[升级夹具](../../server/prisma/test-transfer-upgrade.sql)、[单条转派事务测试](../../server/test/rbac-db-single-transfer.spec.ts)、[小程序页面测试](../../miniapp/test/tasks.test.cjs)及[逐项结果](../../roadmap.md)。

- **AC39**　比较空库与存量升级，检查 83 项、163 条关联及预置角色向量。覆盖仅旧权、仅新权、两者都有及两者皆无的自定义角色和委派集合，验证不自动换授、原有新权保留、旧会话重验、迁移失败回滚和历史日志可查。验证 Web 读取依赖提示。
- **AC40**　四类任务逐一交叉四个状态和参与关系，分别去掉读权、转派权、门店范围，验证按钮和直接请求。包含无交接记录的执行总监、获权的自定义店长、同人兼任、仅创建人、已追加进展和到复盘日的计划。复测打回后再转派及同人分步验收。
- **AC41**　巡查直接建议、单店提报和多店提报分别核验双方。拆分两角色的权限或门店、缺池读权、关联不符均拒绝。核对空候选、排除当前执行人、转给合格复核人、复核人自留、连续转派与转回历史执行人。预览后停用、离职中或失去执行资格须阻止提交。
- **AC42**　两连接竞争同版转派、提交验收和 PC 交接，另测撤权、切换角色、空白原因与大整数版本。核对无旧版覆盖、无部分写入，每次成功一条 ASSIGNEE 转派日志，前后人员、操作人、原因和原版本准确，复核人、原始与当前期限、延期次数、进展、证据、打回标志及巡查卡不变。
- **AC43**　分别模拟完整详情、失权或读回故障的最小回执、响应丢失后回读 403、直达详情无返回页。核对复核人留页刷新、仅创建人退出但仍可读、转出人清理旧详情、列表刷新及未知结果不自动重发。
- **AC44**　新执行人的个人待办可见。无转派通知、订阅申请或红线派单重发，旧事件不改投，下次提醒按最新职责判断。无期限任务无超期提醒。

## 3. 退出标准与留证

M9 须将矩阵每个操作映射到测试 ID、身份、目标范围和至少一个流程反例。列出预置与副本差异、测试遗漏、剩余固定码与合理用途。下列静态扫描结果只用于定位，需人工核销每个命中和间接引用。

```sh
rg -n 'ORG_ADMIN_BINDINGS|WORK_ADMIN_BINDINGS|TAG_ADMIN_BINDINGS|userStoreRole|supervisorScope|isSupervisor|roleCode|PART_TIME|STAFF|MANAGER|SUPERVISOR|DIRECTOR' server/src server/prisma admin-web/src miniapp/src server/docker-compose.yml
rg -n 'creator_user_id|supervisor_user_id|assignee_user_id|reviewer_user_id|user_store_roles|supervisor_scopes|one_active_manager' server/src server/prisma docs/contracts
```

在同一隔离环境运行 [联合验收](../../../integration/docs/iam-store-rbac/05-integration-acceptance.md)。工单 01、09、16、22–25 的登记、真实 IAM 计时、mTLS、ACL、Outbox 延迟单列环境证据。OQ-11 由 Store 后台直发，三类模板和真实收件在 WX-05 单独联验，受控模拟不得当真发。每次记录环境、版本、实际状态码、任务与关系 ID 的脱敏标识、操作前后对照和未通过原因。

## 微信专项 · WX-03、WX-04

- **SW1**　无任务员工、五类预置业务角色和自定义角色均可一次申请三模板。在线记事提交、巡查确认并提交、合规整改提交验收每次有效提交均尝试申请一次。覆盖同日多次提交、拒绝或取消后的下一次独立提交、手动申请后再提交。模拟微信已记住两项允许、一项拒绝，无弹窗直接返回。两次独立提交应有两次调用和两个不同申请标识，分别上报逐项结果。复用同一回执不得产生新申请。模拟不证明微信实际余量。「我的」可手动再申请。核对无模板、部分模板、同意、部分拒绝、关闭、调用失败、重复点击与迟到、切角切企、重绑、同人多租户、历史无快照会话。业务先完成、同单多份预览或预览删除不影响本人有效回执，离线补传不调起。校验申请序号、会话、意愿版本、绑定与模板均匹配，拒绝优先，业务操作不等待授权。
- **SW2**　新 RBAC 空库完整迁移及带站内夹具的专项升级，模型与隔离查询对照。核对预置、自定义角色、委派均清理三项旧权限，其他授权、任务、历史审计、站内已读未读和旧模拟行保留。验证重复初始化、受保护直写拒绝、异常回滚、旧缓存失效、跨角色跨店禁止拼接、微信与站内读权独立、同人去重和非白名单不发。API 调 C07 必须拒绝，Worker 两种解析报文分别校验。验证两开关四种组合、无模型配置单跑通知、关闭真发时站内可用、无真实来源积压不外发。
- **SW3**　复跑 T11 和 J12，双租户双进程跨日、领取冲突、待验收重提、限速后撤权、闭环、交接、重绑及离企。按错误表注入未发、明确拒绝、401/403、429、503、断连、回写失败、进程退出及迟到回执。查实际 HTTP 次数，未知不重发，Token 仅补发一次，43101 不覆盖新意愿。
- **SW4**　模型和微信分别超时、熔断、半开，晨间扫描叠加 AI 回写，验证总速率、连接等待、事件循环、锁续期、队列恢复及下游故障隔离。检查日志、队列、数据库无敏感凭据，演练开关回退。按[专项验收](../../../integration/docs/iam-store-rbac/05-integration-acceptance.md)交接 W01–W06。
