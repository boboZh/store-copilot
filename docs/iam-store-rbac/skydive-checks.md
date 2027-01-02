# 哪些联调可以交给 Skydive

[本轮执行报告](evidence-1231/README.md) · [截图图册](evidence-1231/index.html) · [仅本人和真机待验](manual-pending.md)

配合[人工联调单](manual-integration.md)使用。**第一批建议跑 00、06–08、10 的取消、11 的双标签**。只读检查可先做，建店和授权需要独立测试甲。第二批在模拟器跑图文记事、巡查和整改。最后才在可复位的甲做交接和停订。

按[官方说明](https://openai.com/index/meet-skydive/)，Skydive 可以根据屏幕内容跨应用点击、输入和导航。下表按本机浏览器和微信开发者工具可见界面评估。它能协助操作模拟器，不能凭模拟器画面判定手机实际收件、后台写入次数或精确并发结果。

| 28 步按主要执行环境分组 | 步数 | 编号 | 交接点 |
|---|---:|---|---|
| Web 为主 | 6 | 01–03、06–08 | 测试登录、凭证和邀请分发单独处理。06–08 最适合在独立测试企业连续执行 |
| 小程序为主 | 11 | 09、12–17、19–21、25 | 可用开发者工具做界面回归。本人微信、实际语音、相机、设备断网和系统返回另验 |
| 多账号、跨端或外部验证 | 11 | 04–05、10–11、18、22–24、26–28 | 需要独立会话、可重现的起始数据和指定的操作顺序。移除和停订只对隔离甲执行 |

按执行方式再分，10 步可代跑页面断言，14 步需要协作，4 步以真机为主。这些数字是工作分组，不能当成通过率。**没有把任何一步记为已由 Skydive 全程通过。** 下面的「可代跑」指在已登录、数据齐全的环境中能完成所列页面断言。「协作」表示另需人工或测试程序补足步骤。「真机」表示模拟只能提供部分证据。

## 可以直接交给 Skydive 的指令

先打开[操作单](manual-integration.md)和相应窗口。每次复制一段，先将括号中的测试代号替换为本轮已核实的名称。不要把密码、验证码、邀请链接或手机号放进指令。输出只保留代号和脱敏信息。

**A　现在可跑，只读**

> 按屏幕上的《IAM × 青楚巡店人工联调单》做 00 和 U1 的只读部分。用空白测试浏览器会话打开 https://admin.iam.test:8443/ 核对两个管理入口，再开 https://admin.store.test:8444/ 点击「使用个人账号登录」，看到统一登录页就停，不发验证码。到微信开发者工具的门店智能协同模拟器，打开「我的」，记录有无角色、门店、企业切换按钮。若可切企业，只打开候选列表再取消，确认当前企业未变。不要切换身份、退出、改数据或改开发者工具配置。遇到未登录或需要授权时记录阻塞。逐项返回编号、实际界面、结果、未验证部分。

**B　已完成 05 的空白隔离甲，可写**

> 只操作测试企业〔甲名称和编码〕，用林已登录的产品管理员窗口，按操作单 06–08 新增两区两店、复制督导、新建只读角色、按账号表授权并设 A 店默认责任人。先核企业、四名成员和现有记录，出现同名无法区分、已有冲突、非测试数据或会话失效就停。每次保存后刷新核对，超时先读回，不盲目重提。按编号列出店码、角色与范围、默认人和差异。不要改预置角色、动已有授权或发送邀请。只截取脱敏后的相关区域。

**C　已有两角色，查旧页保护**

> 只在〔隔离甲〕执行 11 的 Web 部分。同一浏览器会话开两个巡店标签，产品管理员身份下第二页编辑 A 店名，保留原名记录，不保存。第一页切到杭州巡查，再看第二页。若表单已失效，记录界面即可。若仍能提交，只尝试一次保存「旧页不应保存」。回第一页切回产品管理员，刷新查原名。若新名称真的写入，记录失败并在同一测试店恢复原名。报告两页的提示、最终店名和当前角色。没有看到旧请求响应就不要声称返回了 409。若模拟器已登录林，再核对 A 店仍可见。

**D　已有测试账号和图片，模拟器验业务**

> 按操作单在〔隔离甲 A 店〕执行 12–16 和 21。使用本轮前缀〔批次〕、预先提供的三张测试图和文字输入。先让陈核对预览无单，确认后保留冷柜单。再让李明与周使用同一纸箱单，先试缺图，再做提交、打回、重提、通过，在两次状态变化时穿插查铃铛。每次先核身份、门店和单号，缺会话就停在对应编号，等本人切好再继续。不要代替微信授权、不要动旧单、不要把文字输入记为语音成功。输出两张单的代号、各阶段可见份数、操作人、照片和意见、未读数变化。只汇报界面结果。

## 逐项核对

「已有测试」列是可以复用或扩展的断言来源。不同套件各有夹具，不能把分散的测试拼成同一串联账号已通过。测试名按下列目录省略前后缀。

- **I** 为 [IAM Java 测试](../../../iam-center/server/src/test/java/com/iam/)中的类名，**P** 为 [IAM 管理页面](../../../iam-center/web/apps/admin/tests/)的 `.cjs` 文件。
- **W** 为 [巡店后台](../../admin-web/tests/)的 `.test.mjs`，**M** 为[小程序](../../miniapp/test/)的 `.test.cjs`。
- **D** 为[巡店数据库集成](../../server/test/)中的 `rbac-db-名称.spec.ts`，**S** 为同目录的 `名称.spec.ts`。

| 编号 | Skydive 可操作的部分 | 已有测试 | 还要核对的结果或条件 |
|---|---|---|---|
| 01 | 协作 · 建租、跳过、重码、列表回读 | I PortalBrowserE2E、TenantServiceIT，P journey | 专人保管初始凭证，页面含密码时不截图。并发唯一性查库 |
| 02 | 协作 · 管理入口、重登、产品列表 | I PortalBrowserE2E，P journey | 甲管本人完成初始改密，另核专用账号隔离 |
| 03 | 协作 · 开通、产品可选、邀请记录 | I SubscriptionServiceIT，P subscriptions、invitation | 仅授权测试号码，邀请分享另行操作，检查四份目标一致 |
| 04 | 协作 · 预览、错号、接受后跳转、名单 | I InvitationIT，D profile | 本人短信与同号重开。并发接受、建档唯一性看接口与库 |
| 05 | 协作 · 配名单、两人后台菜单、模拟器无巡查入口 | I ProductAdminApiIT、InternalMembersIT，P subscribed-products | 先备两个人的会话，实际短信与设密由本人处理 |
| 06 | 可代跑 · 建区建店、刷新看归属和数量 | W scope，D organization | 核对同名店编码，越区访问另跑接口 |
| 07 | 可代跑 · 复制、新建、勾选树、四人范围回读 | W management，D roles、grants | 副本不影响原版，权限不能跨角色拼接 |
| 08 | 可代跑 · 选择默认人、重开、核对候选 | W default-people，D defaults | 候选资格和并发覆盖由接口与库验证 |
| 09 | 真机 · 代查模拟器登录后角色、切店和巡查入口 | I WechatLoginIT，M auth | 未绑定微信的首次拒绝、授权和再次登录 |
| 10 | 可代跑 · 双端取消和往返、核对同名店 | I SwitchTenantIT，W tenant，M auth | 要有双企业授权，关键信息按编码和记录对照 |
| 11 | 可代跑 · 两标签编辑、切角、旧表单拦截及模拟器对照 | W session-sync，D session | 浏览器可主动关闭旧表单。精确 409 和库内原值另核 |
| 12 | 协作 · 输入文字、选测试图、预览取消、陈查无单 | M report-detail，D memos、confirmations | 手机拍摄与实际解析，确认前零写入查库 |
| 13 | 可代跑 · 确认、刷新、陈查同单 | M report-recovery，D memos | 保留同一单到 25，并发只写一次查库 |
| 14 | 协作 · 改选、保存重进、预览、确认、对照收件人 | M report-detail，D inspections | 真机口述与实拍。保存卡片核执行人，预览再核复核人 |
| 15 | 可代跑 · 缺图阻止、补图提交、周打回 | M tasks，D verification | 需两个身份和测试图片，及时穿插 21 |
| 16 | 可代跑 · 重提、林无验收权、周通过、回看 | D verification、files | 证据是否清晰、手势查看另看手机，审计查库 |
| 17 | 真机 · 代输四句文字作对照，记录原文与卡片 | S ai-output，D ai，M report-detail | 逐句真人实录。结构测试不证明模型理解正确 |
| 18 | 协作 · 保持预览、另一窗口撤权、拦截再重选 | M report-detail，D confirmations、inspections | 旧预览零创建、恢复后仅一条，用服务端核实 |
| 19 | 真机 · 可查离线提示、按钮、草稿及队列数 | M voice-offline，S voice-session | 真实中断、相机与持久化。离线新录音按 Q01 单列 |
| 20 | 真机 · 代查不同角色的提示、补传后列表 | M voice-offline、auth、queue-correction | 测试程序控制网络时序，真机核重启与清理，查库计数 |
| 21 | 可代跑 · 铃铛、跳转、两次已读、换角色 | M report-recovery，D notifications | 先确认通知处理程序可用，A 与 B 角色分开核对 |
| 22 | 协作 · 撤管理权、查旧页和保留的巡查权 | I InternalMembersIT，D session | 只动甲的产品管理员，另一管理员须可用 |
| 23 | 协作 · 开始办理、余项、禁派入、完成受阻 | W departures，D departures | 需独立测试员工和真实余项，预览过期及并发另测 |
| 24 | 协作 · 分批交接、改默认、办结、IAM 仍在职 | W handover、departures，D transfers、departures | 核旧证据和接任资格，办结后才进 25 |
| 25 | 可代跑 · 陈提交原单、周接手、新预览 | D transfers、verification、defaults | 复用 13 的单号，检查历史照片和林失权 |
| 26 | 协作 · 移除警告与取消、确认后甲乙对照 | P members，I MemberServiceIT、InternalMembersIT | 隔离甲才确认移除，旧凭据失效用接口另证 |
| 27 | 协作 · 新邀请、空权限、单项重授 | I InvitationIT，D profile、grants、transfers | 原号本人验证，新旧任职标识不同由两库核对 |
| 28 | 协作 · 仅甲停订、双端拒绝、恢复后重登 | I SubscriptionServiceIT，P subscriptions，M auth | 必须恢复隔离订阅，乙不受影响，旧会话失效另测 |

| 追加编号 | 桌面可做 | 代码可做 | 真机保留 |
|---|---|---|---|
| T1、T2 | 模拟器核转派、重进、遮罩和最终列表 | M tasks，D single-transfer 核竞争、未知回执与日志 | 系统返回、切后台、弱网下手感 |
| U1 | 后台窄窗、权限树、模拟器列表与筛选 | W management，M visual、auth | 大字、长列表、键盘、底栏与触控 |
| W0a、W0b、W0c | 入口和业务提交结果 | M subscription，D consent、subscriptions 核调用与回执 | 授权、记住选择、两次同意与两次独立实收 |
| W1、W2、W3 | 核任务状态、责任人与时间 | D delivery、wechat，S wechat-send 核模拟载荷、窗口、去重和故障 | 每个模板分别核实际到达、字段和打开的单据 |
| W4 | 核拒绝后的业务、失权提示 | M subscription、auth，D notifications、wechat | 拒绝、切企与交接后点历史微信消息 |

## 本次验证的边界

2026-12-31，本机 IAM `2e7d8fc`，巡店 `2c73fdc` 加工作区已有的微信模板改动。版本号是仓库快照，未证明所有运行进程来自同一构建。独立 Chrome 实测 00 的两站入口与登录跳转，微信开发者工具实测重试登录、无角色提示、企业列表和取消。没有提交邀请、变更授权或触发业务派单。

下列命令从巡店根目录执行。本次后台 75/75、小程序 267/267、IAM Web 9/9、巡店服务端选定 6 套 80/80。服务端首次因微信替身监听回环被拒，放行后原六套复跑通过。未调用微信真发。

```sh
(cd admin-web && npm test)
(cd miniapp && npm test)
(cd ../iam-center/web && node --experimental-strip-types --test apps/admin/tests/*.test.mjs apps/portal/tests/*.test.mjs)
(cd server && npm test -- --runInBand --runTestsByPath test/wechat-send.spec.ts test/inspection-claim.spec.ts test/ai-output.spec.ts test/memo-review.spec.ts test/inspection-review.spec.ts test/voice-session.spec.ts)
```

本次未重跑 I、P、D 的全量集成。其余索引可追溯到[上轮逐项结果](../../../integration/docs/iam-store-rbac/12-walkthrough-results.md)与[套件记录](../../../integration/docs/iam-store-rbac/12-suite-index.md)。需要持续回归时，优先将 06–08、11 固化为同一组浏览器测试，沿用 [IAM 浏览器测试](../../../iam-center/server/src/test/java/com/iam/auth/PortalBrowserE2E.java)的隔离会话思路。并发、定时、故障注入和数据库写入数继续按[联合验收表](../../../integration/docs/iam-store-rbac/05-integration-acceptance.md)独立验证。
