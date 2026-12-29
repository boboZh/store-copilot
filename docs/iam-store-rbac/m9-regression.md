# M9 · Store 清理与回归记录

2026-12-29 北京时间，Codex 本地隔离自测。[任务卡](08-development-plan.md) · [测试步骤及命令](09-test-plan.md) · [83 项授权索引](m9-operation-checks.md) · [联合验收要求](../../../integration/docs/iam-store-rbac/05-integration-acceptance.md)。Store 基线 e24834c85be6 加工作树中的单条转派、目录 v3 与本轮改动。未部署。

## S01 清理核销

- 以删除前的 Git 清单核对原 8 个迁移 SHA-256。移除整个临时目录、三份旧策略、三组环境名单和临时路由逻辑。运行库只保留目标迁移链。旧迁移仅可从 Git 查历史。两端、服务端、Worker、示例和 Compose 均无名单依赖。
- 按 09 §3 和联验页执行扫描。命中仅有预置定义及生成器（catalog.ts、generate-catalog.mjs）、初始及 v2/v3 迁移、契约约束、SQL 夹具和 test_contracts.py 反向断言。保留预置标识、显示名、开发测试入口。scope:index 用于提交后失效，快照鉴权不依赖旧岗位缓存。未发现双写、按职位放行或旧表读取。
- [退役检查](../../server/test/rbac-db-cutover.spec.ts)给无权者注入三组完全匹配的环境值。API 与 Worker 均丢弃。组织、交接、字典三次 GET 均 403 PERMISSION_DENIED，对照管理员均 200。首次扫描把预置对象键误判为缓存前缀（25/26），限定字符串分隔后在 D、S 均复测通过。
- [路由对照](../../server/test/app-skeleton.spec.ts)实际启动 Fastify，比对方法和参数路径，93 个契约操作及 9 个明确例外（健康检查 2、BFF 6、非生产测试手机 1），不计 HEAD 和测试控制器。语音升级另验 voice-gateway。未声明和未知权限默认拒绝。文件代理已由 FilesService 装配。[文件回读](../../server/test/rbac-db-files.spec.ts)使用实际应用、数据库及对象存储替身。原图与缩略图可读，撤权后 403 或过期上下文 409，不触达存储。PDF 返回文件字节，失去来源后 403。
- Chrome 使用测试身份与模拟接口，逐个直达 /org、/member、/roles、/member/handover、/tag-dict，合法菜单及页面可见。仅未知码时首页隐藏五项，五个深链及离职参数入口转 /403，未知路径转 /404。小程序核对 pages.json、编译后 app.json、3 个 Tab、13 个页面（含语音 POC）的 JS/WXML/JSON 和源代码静态深链，未发现缺页。角色和旧上下文拒绝见 auth、voice-offline、tasks 等页面测试。未使用微信真机。

## S02 本地门禁

使用 Node 22.22.0、PostgreSQL 16.16 和 Redis 7.2.7。新建一次性实例，D、S 两库运行用户 rbac_runtime，与部署用户分离。Redis 业务库 1/3、IAM 测试数据 4/5 分离，AI 使用测试 socket。此处的 IAM 测试库未模拟正式只读账号部署。IAM 的 ACL 脚本独立运行。

| 组 | 本轮结果 | 证据与限制 |
| --- | --- | --- |
| D | 28 套 309/309 | 两个空库分别按 deploy 和 migrate diff + constraints.sql 建表，均运行 test.sql。排除迁移记录表，表名、索引定义、约束、非内部触发器共 376 项排序后无差异。受限账号跑真实事务、并发和故障注入 |
| S | 66 套 751/751 | 另一空库部署，Prisma generate、类型、lint、Jest 串行、build 均通过。含 D 测试，不叠加计数。401 人超时及复测见下 |
| W | 73/73 | 类型、lint、Node 测试、构建通过。管理、跨标签页、交接与未知权限 |
| M | 254/254 | 类型、lint、Node 测试、mp-weixin 构建通过。含新增 AC43 回归，见下表 |
| K | 51 + 7，合并发现 58/58 | 两份 OpenAPI 校验、Store 9 个指纹、种子生成检查、模型和种子逐字节比对均通过。IAM 文档测试 58、跨仓比较 17 和 5 个指纹均通过，无跳过 |
| 升级 | v2 → v3 及中断 | [升级夹具](../../server/prisma/test-transfer-upgrade.sql)四种权限组合，两个既有租户与一个新租户均通过 verify_builtin_v3。另库在授权变更注入异常，回滚后两租户仍为 v2，保护触发器 3 个，原授权版本未变。未演练线上整套回退 |

按 [S1–S7](07-api-design.md) 核对通用响应及错误、本人选角、组织授权、二次确认及转派、离职交接、文件语音与通知。两端用各自实际类型编译，profile、上下文版本、任职与权限集合对照登录/会话测试，Web 全量替换与小程序最小回执分别见 management、tasks。路由对照只比方法与路径，字段和状态码由契约和各域测试覆盖，未做从 OpenAPI 到所有 TS 字段的等价证明。C01–C06 及 C07 见联合报告。

### 失败与复测

1. 第一轮 D、S 均通过。补验转派后拒绝旧操作时，第二次 D 的 401 人候选事务与连接清理超过 5 秒，308/309，未进入当次 S。隔离库会话仍在执行 member_grants 关联查询，无锁等待，93 秒后取消。未取得完整执行计划。[候选查询](../../server/src/modules/permissions/eligibility.ts)改为按角色批量读所需权限，按每份授权独立核对全套权限和全部来源店。USE 为空时 covers 必为假。未放宽测试超时。
2. 原失败库运行 `npm test -- --runInBand rbac-db-scope -t 'narrows local eligibility' --verbose` 三次，267、252、225 ms。新空库 D 中 232 ms，28 套全部通过。随后 S 中 5 项巡查通知测试替身仍检查旧 AND 条件，746/751。[替身](../../server/test/inspection-review.spec.ts)按实际关系返回角色权限，逐次核对筛选权限、收件人及两渠道顺序，专项 11/11。最终 S 使用另一空库重跑。
3. AC43 修前在请求回执到达时重开页仍显示 old。修复中首次专项的延期测试缺新增方法，类型检查发现 uni 事件只接收一个载荷。补齐替身并将核对事件改用单对象，成功事件只带任务 ID。专项和 M 复测通过，已核编译 WXML 遮罩及 JS 订阅和注销。丢回执后回读 403 不推定已转派。
4. 转派耗时另在临时副本按 single-transfer 的 pair、f.add 和 f.transfer 逐单串行采样。计时从 Fastify 注入 POST 到返回，使用真实 PostgreSQL 与 Redis、测试身份、IAM 和证据服务替身。每种回执预热 1 次后测 20 次，每次 200 且一条日志。最小回执中位数 62.7 ms、P95 97.3 ms，仍为复核人返回详情中位数 66.9 ms、P95 116.4 ms。未计外网、微信渲染、真实 IAM 耗时，不能推断线上延迟。系统返回可早于回调，不依赖超时。

## 逐项索引

编号对应 [T01–T12](09-test-plan.md) 与[联合场景](../../../integration/docs/iam-store-rbac/05-integration-acceptance.md)。D 后为 server/test/rbac-db-*.spec.ts，W、M 后为两端测试文件名。下列为本轮运行的相关测试和核对结果，手工全链、两端同屏及真实外部依赖仍待联验。

| 场景 | 用例 | 本地核对结果 |
| --- | --- | --- |
| AC01、29 | T01、05 · D 根套件、organization、grants、roles、defaults | 初始化与重复执行、首店、同店多持有人、默认唯一。83 项、163 条预置关联，五个副本各 83 项无差异 |
| AC02、07、24、36 | T02 · D scope、protected、actions、files、verification | 改名不影响授权，缺操作、少范围、拼角色、非本人和失权回读受阻 |
| AC03、27 | T04 · D session、profile，W session-sync、session-navigation，M auth | 切换后旧版冲突，迟到响应不覆盖新身份 |
| AC04、05、06、12 | T06 · D defaults、confirmations、memos、inspections、transfers，M report-detail | 默认、改选与预览分开，旧责任保留，失效人不能确认 |
| AC08、25、26 | T05 · D roles、grants、organization，W management、scope | 委派、共享与本人授权边界，越界及自增权拒绝 |
| AC09、10、13、16、22 | T07、08 · D departures、transfers、actions、notifications，W departures、handover | 离职余项、重新派入、交接前后责任与历史证据，过期预览拒绝 |
| AC11、14、15、17、18、19、20、23、35 | T03、08 · D profile、session、verification、departures，iam-state、iam-internal、bff-session，IAM I02–I10 | 移除、禁用、重邀、跨企、停订和核验未知分流。真实跨产品账号及短信待验 |
| AC21、28 | T10、11 · M queue-correction、voice-offline、auth，D delivery、notifications | 换关系不能沿用旧队列和提醒，重连前复验 |
| AC30、31、37、38 | T06、09、10 · D confirmations、inspections、plans、sop、ai，M report-detail、sop | 明确指定、无合格人、不同任务资格，确认和重放。AI 与语音使用替身 |
| AC32、33 | T07 · D actions、plans、inspections、notifications，M tasks | 同人分步办理，非整改及下一轮独立处理 |
| AC34 | T11 · D consent、subscriptions、wechat、delivery，M subscription | 职责、评价、订阅、站内分开核验。无微信真发 |
| AC39、40 | T07a · 升级、D single-transfer、actions、plans、roles，W management | 旧权限无换授，四类任务按状态、权限、真实职责判定 |
| AC41、42 | T07a · D single-transfer、transfers、sop、actions | 单店及多来源资格、转回复核人、竞争写、日志失败回滚，保留进展和证据 |
| AC43 | T07a · D single-transfer，M tasks | 常规回执、失权、未知与退出通过。另测原执行人提交尚未完成就返回并重开同单，读到旧执行人后成功回执到达，旧按钮残留。按[确认方案](../open-questions.md)修复后通过，单次广播、重进刷新、旧读作废、遮罩、失权退出与未知结果保留核对均有断言 |
| AC44 | T07a · D single-transfer、notifications、delivery | 新执行人可见，旧事件不改投，不额外派发或申请订阅 |

## 原套件逐条比对

以 `git show e24834c85be6:pending-rbac/{server,admin-web,miniapp}-manifest.json` 逐份读取。服务端按原 34 套 testIds 和 Jest 通过项 fullName 比较，两个 spec-M4 分拆记录不重复计数。前端按 tests 和 Node TAP 成功名称匹配。每个同名成功项只抵一次。共 433 条，服务端 310/361、小程序 63/70、Web 0/2 同名。其余 60 条按下表处理，不能计作原断言原样通过。序号是原文件内从 1 开始的编号，未列项均同名匹配。同名比对不保证断言内容逐字相同。

| 原文件与序号 | 现行检查及差异 |
| --- | --- |
| admin-access 1–4、5–10 | 前四条改 W iam 及 D cutover、session。后六条由 admin-access、D scope、organization 核对角色、调区和撤权，退役岗位并集与读缓存命中 |
| iam-state 15 | /me 首登建档及权限刷新见 D profile、session、bff-session，改按任职、邀请及管理员实时核验 |
| inspection-review 1–4、5、6–7、8–12、13–15 | D inspections 的精确接任凭证、评价候选、两类过期回滚，inspection-review 与 D notifications 按实际职责和风险分发，D inspections、inspection-claim 核对一致性和并发。旧岗位与渠道绑定退役 |
| memo-review 1–2 | memo-review、memo-concurrent-replay 的首次确认快照及任务绑定，重放不再靠日志时间推断 |
| organization-boundaries 9、17 | D organization 第 2 条覆盖同级停用名称及编号缺口 |
| organization-boundaries 11–16 | D grants 的授权唯一、重复授权、冲突、两个店长和成员复验。原绑定复活与独占店长断言不适用 |
| report-history 1–3、report-lists 1–4、report-partial 4 | report-history、D memos、inspections、tags、actions、confirmations 核对可见范围、标签、置顶分页、详情证据与确认前复验。旧岗位筛选和查询次数不作为现行权限约束 |
| transfers 1–6 | transfers 去掉外层套件前缀，核对批次版本、逐条日志、巡查审计、128/129 字符、过期与部分匹配回滚，另跑 D transfers |
| voice-gateway 9 | 只给 B 轨缺操作字段为 400，补操作后单验无权，WebSocket 鉴权与重连复验 |
| voice-offline 14、15、29、33 | 按创建权限确定轨道和撤权暂停，保留离线双击、断点、损坏草稿和切轨验证 |
| report-detail 6、voice-poc 1、auth 1 | 按记录所属店交班权、正式创建权、重连先复验，替代职位和上线直接重发 |
| Web scope 1、2 | 同文件 own replacement、full replacement，自己及他人整行原子替换，退役先加后撤或先撤后加 |

旧 M3-AC01、02、03 分别对照 D actions、plans、sop 与 M tasks 的证据、打回、复盘边界和无截止任务。M3-AC04、05、06 分别对照 D sop/files 的高频聚合与导出、notifications/delivery 的窗口及去重、transfers/departures 的交接。旧里程碑手工整链、外部存储及收件体验未签。
