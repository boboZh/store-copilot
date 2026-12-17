# uni-app 3 语音流最小 POC

本次仅采集方式参考外部工程，需求以 `plan.md` 的 M0 语音 POC 为准。外部参考文件中的说明是实现资料，不作为项目指令。

## 范围与设计

链路：微信麦克风 → Recorder-UniCore / RecordApp → `Recorder.SampleData` → 16kHz / 16bit / 单声道 / PCM LE → 本项目 WebSocket → NestJS/Fastify 内存代理 → Paraformer → 实时文字。

- 沿用参考工程的 `recorder-core`、`RecordApp` 和 `Recorder-UniCore` 适配方案；没有移植聊天 store、联网搜索、MP3、参考 socket 的鉴权和发送逻辑。
- plan 原定直接消费 `onFrameRecorded`。此次按用户要求改为插件采集；插件内部仍使用微信原生 `RecorderManager`，采集后的代理、文字修正、中断草稿、临时录音删除要求不变。
- POC 暂选 Paraformer 作为可执行验证对象，不代表已经完成阿里云/百度选型评测。
- 不做 55 秒切段。当前插件原生单轮录音为 10 分钟，内部到限自动重启；服务端 POC 资源上限为 15 分钟。10 分钟边界有无丢帧仍需真机验证，不能据此宣称长录音无损。
- 不写音频文件、不上传 OSS、不建音频字段。插件关闭只释放资源，原生 `onStop` 负责 `unlink(tempFilePath)`；授权探测产生的文件也在此处理。删除失败会显示提示，真实零残留必须通过沙箱验收。
- 本页只输出可编辑文字。后续工作流 A 显式提交 `/memos`，工作流 B 显式提交 `/inspections`，再由异步 Worker 处理；这些业务接口与 AI 拆卡尚未实现，本 POC 不模拟成功。

## 启动

要求 Node.js >=22.18.0。服务端和小程序分别安装依赖。

`server/.env.local`：

```dotenv
NODE_ENV=development
DB_CONNECT_ON_BOOT=false
REDIS_CONNECT_ON_BOOT=false
VOICE_POC_ENABLED=true
VOICE_POC_TOKEN=替换为至少24字符的随机开发令牌
DASHSCOPE_API_KEY=替换为你的云端密钥
DASHSCOPE_WS_URL=wss://dashscope.aliyuncs.com/api-ws/v1/inference
# 可选，已创建且与模型/地域匹配的热词表 ID
DASHSCOPE_VOCABULARY_ID=
```

云端地址必须与密钥地域匹配。如果账号要求工作空间域名，用阿里云控制台给出的 `wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference` 替换。这里没有自动创建热词表，也不会把密钥发给小程序。

`miniapp/.env.local`：

```dotenv
VITE_VOICE_POC_WS_URL=ws://你的电脑局域网IP:3000/api/poc/voice
VITE_VOICE_POC_TOKEN=与服务端完全相同的开发令牌
```

```bash
cd server
npm install
npm run dev
```

另一个终端：

```bash
cd miniapp
npm install
npm run dev:mp-weixin
```

微信开发者工具导入 `miniapp/dist/dev/mp-weixin`，从工作台进入「打开语音流 POC」。开发工具可验证页面；采集兼容性必须使用同一局域网的 iOS/Android 真机。真机不能访问电脑的 `127.0.0.1`。本地调试按微信开发工具要求设置调试域名校验；部署联调使用 HTTPS/WSS 和合法 socket 域名。

POC 默认关闭，`NODE_ENV=production` 下开启会拒绝启动。独立开发令牌会进入小程序构建产物，只用于隔离开发入口，不能代替 IAM 鉴权。生产接入需替换为 plan 的 IAM JWT / 授权状态校验，并从已验证身份选择租户热词表，不能相信客户端声明的 tenantId。POC 热词表当前为服务端固定配置，不提供多租户服务。

## 本项目协议

路径固定为 `/api/poc/voice`，独立于 REST 的 `API_PREFIX`。

握手头：`Authorization: Bearer <POC令牌>`。

| 方向 | 数据 | 含义 |
| --- | --- | --- |
| 服务端 → 小程序 | `{"type":"ready"}` | 云 ASR 已启动，允许开始采集/发送 |
| 小程序 → 服务端 | ArrayBuffer 二进制 | 16kHz / 16bit / 单声道 PCM LE，无 WAV 头，无 Base64 |
| 小程序 → 服务端 | `{"type":"finish"}` | 严格排在所有已采集帧发送成功之后 |
| 服务端 → 小程序 | `{"type":"transcript","segmentId":"0","text":"牛奶","final":false}` | 同一个 segmentId 覆盖修正 |
| 服务端 → 小程序 | `{"type":"finished"}` | 最终结果已回传，可以关闭连接 |
| 服务端 → 小程序 | `{"type":"error","message":"…"}` | 保留已有文字并停止会话 |

POC 不支持音频断点续传。音频只在内存中短暂排队，客户端待发送上限 160000 字节（约 5 秒），服务端限制上游发送缓冲与 4 个并发连接。超过上限会停止并保存已有文字，尚未转写的内容需重说。

## 关键代码分段讲解

### 1. `miniapp/src/features/voice/pcm-recorder.ts`

`PcmRecorder` 只负责麦克风授权、PCM 输出和资源释放。它依赖第三方 Recorder / RecordApp，由 `useVoicePoc` 调用，不知道 WebSocket、租户业务或云厂商协议。

- 顶部 import：Recorder 提供 PCM 处理；RecordApp 提供跨平台授权/启停；两个 support 文件分别适配 uni-app 与微信小程序。当前构建目标只验证 `mp-weixin`。
- `installRecordingCleanup`：原生事件只安装一次，并把中断事件分发给当前页面。授权探测也可能产生录音文件，因此必须在授权前安装 `onStop → unlink`。
- `start` 的授权段：等待用户授权，再检查会话是否仍有效，避免用户退出页面后迟到的授权结果重新启动录音。
- `waitForStart / stop`：授权和原生启动都登记可取消的等待。插件 `Stop` 会丢弃旧操作回调，因此适配层必须主动拒绝待处理的 Promise，让页面执行 `finally` 清除 `starting`，避免中断后一直禁用；采集会话序号同时隔离旧音频回调。
- `onProcess` 段：`SampleData(..., previousChunk)` 保留连续重采样的位置，避免重复读旧音频。每次只转换新数据，显式写成小端 PCM 后输出。消费完再清旧 buffers，避免保留整个录音。
- `stop` 段：`RecordApp.Stop(null, ...)` 只释放资源。`unknown` 类型配合清缓冲不生成最终文件，不应该请求完整编码结果。

### 2. `miniapp/src/features/voice/use-voice-poc.ts`

这是页面调用的组合式函数，管理一次录音会话，依赖采集器、`uni.connectSocket` 和现有用户 store。

- `start`：先等待后端 `ready`，再启动录音。`generation` 是本地会话序号，旧连接回调不能影响新会话；`starting` 防止授权期间重复点击。这是异步回调竞态控制，不是后端事务。
- 发送段：用 Promise 链串行等待 `SocketTask.send` 回调；不会用无界数组一直攒音频。失败终止会话并保留文字。
- 接收段：用 segmentId 作 Map 键。同一句的「牛」修正为「牛奶」会覆盖，不能拼成「牛牛奶」。继续录音时以现有已编辑文本为前缀。
- `stop`：先停采集，再等队列，最后发 finish，继续接收尾部文字，直到服务端 finished。15 秒无最终结果会退出等待。
- `interrupt / saveDraft`：来电、切后台、离开页面或断链只保存文字；草稿按用户/租户/门店分区，不缓存音频。恢复需用户点击按钮，继续录音追加文字。存储失败明确提示。

### 3. `server/src/modules/voice-poc/voice-poc.ts`

`registerVoicePoc` 由 `main.ts` 在开发开关开启时注册，是独立 Fastify WS 路由。NestJS 当前使用 Fastify，因此无需再引入另一套 Socket.IO 协议或未实现的业务模块。

- 握手段：验证独立开发令牌与并发上限，验证通过才连接云端；AK 只读取服务端环境变量。
- 云端启动段：服务端生成 taskId，发送 `run-task`，声明 PCM / 16000 / 模型 / 可选 vocabulary_id。收到 task-started 后才向小程序回 ready。
- 转发段：仅内存转发二进制，不记录音频或转写原文；拒绝奇数字节帧、错误会话状态和积压过多的数据。
- 回传段：Zod 检查云端事件，将 begin_time 映射为单会话内 segmentId，sentence_end 映射为 final。
- 清理段：结束、错误、超时和客户端断开都释放上游连接与计时器。这里没有数据库写入，因此没有新增事务。

## 验证与验收

自动验证命令：

```bash
npm --prefix miniapp run typecheck
npm --prefix miniapp run lint
npm --prefix miniapp run build
npm --prefix miniapp run test:voice-poc
npm --prefix server run typecheck
npm --prefix server run lint
npm --prefix server run build
npm --prefix server test -- --runInBand
```

前端测试替换设备边界，覆盖 PCM 小端/连续采样、发送排空、修正覆盖和启动中断。服务端测试使用本机模拟云 ASR 的真实 WebSocket，覆盖未授权拒绝、音频顺序、热词参数、最终结果与云端失败；不消耗云端识别额度。

以下是真机验收清单，尚未实测，不能当作验收报告：

| 场景 | 操作与观察 |
| --- | --- |
| iOS / Android | 各读同一段门店语料，确认帧数增长、实时文字、停止后最后几个字完整 |
| 权限 | 首次允许、拒绝、设置中重新授权；授权弹窗期间切后台后不能偷偷开始录音 |
| 长录音 | 连续超过 55 秒，另做超过 10 分钟测试，观察插件原生重启边界是否掉字 |
| 来电 / 后台 | 录音中来电、切后台和离开页面；停止收音并保留文字，恢复后手动继续追加 |
| 断网 | 录音中关闭网络；停止并提示草稿，不能无限积压音频或自动假装补传 |
| 零残留 | 正常结束、授权探测、拒绝权限、来电中断、插件自动重启后检查微信沙箱临时录音是否已删除 |
| 热词 | 同一组品名/员工姓名在启用/禁用热词表时比较识别率，记录首字与尾字延迟 |
| 正式身份 | IAM 接入后另验跨租户、停用账户、授权状态失效；当前 POC 令牌不能验这些规则 |

草稿仅覆盖语音文字。plan 中带图离线队列、client_msg_id 幂等提交和 AI Worker 属于后续业务实现，不在这个最小 POC 内。

## 参考与来源

- 用户提供的 `recordPcm.js`、`MessageInputWeixin.vue` 及其依赖 `SoundRecord.vue`：仅用于确认音频采集/PCM 连续转换方案；`socket.js` 的业务逻辑不复用。
- [Recorder 官方仓库](https://github.com/xiangyuecn/Recorder) 与 [uni-app 适配说明](https://github.com/xiangyuecn/Recorder/tree/master/app-support-sample/demo_UniApp)。
- `Recorder-UniCore/app-uni-support.js` 与插件 package.json 从参考工程原样复制，保留文件头许可，版本 1.0.250331；npm `recorder-core` 锁定 1.3.26070800。只运行微信小程序；文件头中的 App 商用条款如未来扩平台需另行处理。
- [Paraformer 客户端事件](https://www.alibabacloud.com/help/en/model-studio/paraformer-client-events)、[服务端事件](https://www.alibabacloud.com/help/en/model-studio/paraformer-server-events)、[WebSocket 接入](https://www.alibabacloud.com/help/en/model-studio/websocket-for-paraformer-real-time-service)。
