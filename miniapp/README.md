# Store Copilot MiniApp

基于 **uni-app（Vue 3 + TypeScript + Vite + Pinia，CLI 模式）** 的微信小程序接入端骨架。

## 目录结构

```text
miniapp/
├── src/
│   ├── api/                # 后端 API 封装（已内置 /health/live 连通性探测）
│   ├── config/             # 运行时环境变量配置
│   ├── pages/
│   │   ├── home/           # 门店工作台、统一语音录入入口
│   │   ├── todo/           # 统一跟进待办（后续承载双端分层视图）
│   │   ├── mine/           # 个人、多店切换及待同步状态
│   │   ├── voice/          # 记事与巡查录入、图片和中断草稿
│   │   └── login/          # 微信登录、首次手机号绑定及企业选择
│   ├── stores/             # Pinia 状态管理（app 网络状态、user 会话与多店上下文）
│   ├── types/              # 与 server 对齐的响应类型与 PRD 5.4 固定枚举
│   ├── utils/              # 统一请求封装（Bearer/requestId/401）与本地存储
│   ├── App.vue
│   ├── main.ts
│   ├── manifest.json       # 微信小程序配置（发布前核对 appid）
│   ├── pages.json          # 页面路由与 3-Tab 配置
│   └── uni.scss            # 全局样式变量
├── .env.example
├── .env.development
├── .env.production
├── package.json
├── tsconfig.json
└── vite.config.ts
```

## 本地开发

```bash
# 1. 安装依赖（Node.js >= 22.18.0）
npm install

# 2. 启动微信小程序实时编译
npm run dev:mp-weixin
```

编译产物位于 `dist/dev/mp-weixin`，使用 **微信开发者工具** 导入该目录即可预览与真机调试（上线前请在 `src/manifest.json` 的 `mp-weixin.appid` 中核对正式 AppID）。

## 登录与服务地址

在 `.env.development.local` 或 `.env.production.local` 中分别配置两个前缀，修改后重新编译。真机联调请使用设备可达的地址，生产环境的 example.com 需替换为已配置的小程序合法域名。

| 变量 | 开发默认值 | 用途 |
| --- | --- | --- |
| `VITE_API_BASE_URL` | `https://admin.store.test:8444/api/v1` | 业务请求和私有图片下载，须与[后端文件代理地址](../deploy/README.md#微信小程序联调)一致 |
| `VITE_IAM_BASE_URL` | `https://auth.iam.test:8443/api` | `service: 'iam'`，微信登录追加 `/auth/wechat/login` |

构建时设置 VITE_IAM_CLIENT_ID，与服务端 IAM_MINI_CLIENT_ID 一致。正式登录、票据绑定、自动选择企业、刷新与远端退出见 [IAM 2.1.0 微信接入](../docs/微信小程序登录请求响应契约.md)。已认证用户可没有门店，按业务 /me 的当前任职、已选角色与授权范围加载视角。切换企业先查 IAM 本人候选，再用当前 AT 换取目标企业的新会话。旧请求和离线队列按原会话和任职授权分区隔离。

「我的」从上到下依次显示企业、门店、角色。每项有多个候选时，点该行可打开对应列表。门店按当前角色授权展示，角色按当前企业展示。主动切换角色时，原门店仍在新角色授权范围内则保留，否则按新范围重新选店。选定其他企业后再确认切换。测试手机号会话使用登录时返回的企业名称和标识，切企时重新输入测试号码核验。

### 测试手机号

仅开发构建可在 `.env.development.local` 设置 `VITE_TEST_PHONE_ENABLED=true`。服务端须配合[测试手机号配置](../server/README.md#iam-请求认证与个人信息)。通过登录页的开发调试入口向业务服务 `POST /auth/test-phone` 提交测试手机号，选企业时追加 tenant_id。号码只保留在当前页面，不写入会话。切换时重新输入测试号码，到期后重新登录，不调用 IAM 刷新。生产构建强制关闭该入口。

运行 `node --test test/auth.test.cjs` 验证模拟身份、门店权限、切换和刷新。登录标识及工作台插画取自青楚 V2.0 母品牌方图和小青标准半身图，位于 `src/static/brand/`。

## 常用脚本

```bash
npm run dev:mp-weixin     # 开发模式编译微信小程序
npm run build:mp-weixin   # 生产构建微信小程序（输出至 dist/build/mp-weixin）
npm test                  # 身份、语音与离线队列回归
npm run typecheck         # vue-tsc 类型检查
npm run lint              # ESLint 静态检查
npm run format            # Prettier 代码格式化
```

## 正式语音会话与中断草稿

从工作台「语音录入」进入 `pages/voice/index`。仅有 memo.create 时可录入记事，仅有 inspection.create 时可发起巡查。两项均有时可切换轨道。深链仍须满足当前操作及门店条件。

切轨时先保存当前草稿。联网进入时复核 /me，已登录用户断网或请求超时可本地编辑文字和图片。冷启动仍须核验登录身份。

- `VITE_API_BASE_URL` 的 HTTPS 前缀转换成 WSS 并追加 `/voice/stream`，仅开发构建允许本机 HTTP 对应的 WS。部署前配置微信 socket 合法域名及[服务端租户词表](../server/README.md#正式流式语音网关)。连接前复用当前 AT 和原有刷新流程，不向云端直连。
- 收到 ready 后由现有 Recorder-UniCore 微信适配器使用原生 onFrameRecorded，连续重采样为 16 kHz PCM。无 55 秒切段。停止时先排空发送队列，再等待最终修订。允许编辑和手动续录。原生 onStop 立即尝试 unlink，包括授权探测产生的文件，删除失败显示警告。
- 发生来电、切后台或离页时停止采集和连接。按 `sc_voice:<租户>:<账号>:<任职>:<角色>:<授权>:<门店>:<轨道>:<操作>` 同步保存 text、savedAt 及可选 imagePaths。路径由业务页在本地选图后提供，不保存音频和令牌。回来先确认恢复或丢弃，不自动开麦。断线时保留已有文字，未转写内容需重新口述。切换登录、门店、角色或管辖失效时，旧会话停止且不展示原草稿。
- `npm test` 覆盖模拟设备边界。iOS、Android 仍需验收录音中来电、授权中切后台、长语音跨 10 分钟插件重启、真实词表识别效果及微信沙箱零录音残留。

## 带图离线队列

- 两轨每条最多 9 张，支持相册或拍照。按实际文件大小逐级压缩到 800 KB 以内，调用 `uni.saveFile` 后只保存持久路径。移除图片或确认丢弃草稿前登记待删路径，解除引用后清理。删除失败或进程中断时，重启会先核对其他草稿和队列，仍被引用的图片不会删除。提交必须有非空文字。
- 在线、离线共用 `sc_voice_queue_v2`。离线冷启动时若已有会话且门店核验遇到网络异常，重连后自动复验。首次提交前生成 client_msg_id 并持久化原账号、企业、门店、轨道、原文及有序图片信息。用 queuedAs 标记草稿与队列交接，重启时只清除已入队的对应草稿。本机所有分区合计最多 20 条且图片不超过 30 MB，写入时为未上传图片预留对象键空间，超限保留草稿。KB 和 MB 分别按 1024 和 1024² 字节计算，设备自身可用空间可能更小。
- 「我的」按本次任职和授权显示同步状态。提交、恢复网络及重启完成身份核对后，先复核 /me 再按原顺序发送。切换当前门店不会改变目标门店。复验确认缺少原门店或巡查权限，或服务端明确返回 403 和 STORE_SCOPE_DENIED 时，只跳过该条。原件及提交标识保留在本机并占用原额度，其他有权记录继续按原顺序发送。权限恢复后下次同步仍发往原店。除下列两种专用回执外，断网、超时、其他拒绝、内容冲突或未得到原门店确认时保留记录，暂停该分区后续发送。更换企业或账号后只处理对应分区。
- 记事提交返回 400 和 30003 时，仅该条留在「我的」等待本人改选接收人或确认舍弃，其他单继续同步。巡查补发收到 409 和 30004 时，提示「巡查已移交」，结束该条同步，不打开原单。
- 用 [私有图片上传](src/api/files.ts) 取得 MEMO 或 INSPECTION 的 object_key，每成功一张就写回队列。重放保留原键、顺序和 client_msg_id。A 轨调用 POST /memos，B 轨调用 POST /inspections，未指定方式传 null。服务端确认后标记成功，使用与 `saveFile` 配套的 `removeSavedFile` 清理不再被引用的本机图片。已确认记录清图失败时继续处理后续记录，下次同步只补清理。队列不保存音频、令牌、上传签名或临时链接。
- `node --test test/voice-offline.test.cjs` 使用模拟平台和服务响应。S06、S08 实现业务写入接口后，再用真实账号和 OSS 联调。微信 iOS、Android 需验证飞行模式选图、拍照、离线提交、强退重启、重连重放、成功后本地文件释放和设备存储不足。

## 语音流最小 POC

开发版从登录页「开发调试 · 语音录入」进入。配置、协议、关键代码讲解和真机验收清单见 [语音 POC 文档](../docs/poc/uni-app-voice-stream.md)。使用第三方 RecordApp 采集 PCM，经本项目服务端代理转写；当前不提交业务记录。

### V2 隔离联调

在仓库原有目录结构中使用独立的 IAM 应用登记和网关执行 `VITE_PLATFORM_V2=true npm run build`。配置 `VITE_IAM_CLIENT_ID`、`VITE_IAM_BASE_URL` 及隔离网关的 `VITE_API_BASE_URL`（以 `/api/v1` 结尾，保留原业务路径）。本人和报损角标接口用同一网关的 `/api/v2`，不允许将任何业务请求转回旧环境。两套登录凭据使用不同存储键。

在「我的」选择角色与工作视角。新建、未结、历史分别按用途分页。进入单店后按当前页探测操作，报损角标只按实际可见门店刷新。改权后会清除本机会话并提示主动登录，原草稿按账号、租户、任职、角色、授权和门店隔离，重新核验通过才能继续。
