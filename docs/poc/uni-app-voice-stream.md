# uni-app 3 语音流最小 POC

对应 `plan.md` 的 M0 语音流验证。开发入口与转写会话分离，识别服务采用项目现有百炼工作空间。

## 范围与设计

链路：微信麦克风 → Recorder-UniCore / RecordApp → `Recorder.SampleData` → 16kHz / 16bit / 单声道 / PCM LE → 本项目 WebSocket → NestJS/Fastify 内存代理 → 百炼语音识别 → 实时文字。

- 沿用参考工程的 `recorder-core`、`RecordApp` 和 `Recorder-UniCore` 适配方案；没有移植聊天 store、联网搜索、MP3、参考 socket 的鉴权和发送逻辑。
- 微信适配器内部使用原生 `RecorderManager.onFrameRecorded`。采集 48 kHz 单声道 PCM，再用连续重采样转换至 16 kHz。
- 每次优先使用 `ASR_MODEL_MAJOR` 和 `MAJOR_VOCABULARY_ID`，不可用时切换一次至 `ASR_MODEL_FALLBACK` 和 `FALLBACK_VOCABULARY_ID`。两者共用服务端 `ASR_API_KEY`。
- 不做 55 秒切段。当前插件原生单轮录音为 10 分钟，内部到限自动重启；服务端 POC 资源上限为 15 分钟。10 分钟边界有无丢帧仍需真机验证，不能据此宣称长录音无损。
- 不写音频文件、不上传 OSS、不建音频字段。插件关闭只释放资源，原生 `onStop` 负责 `unlink(tempFilePath)`；授权探测产生的文件也在此处理。删除失败会显示提示，真实零残留必须通过沙箱验收。
- 本页只输出可编辑文字。后续工作流 A 显式提交 `/memos`，工作流 B 显式提交 `/inspections`，再由异步 Worker 处理；这些业务接口与 AI 拆卡尚未实现，本 POC 不模拟成功。

## 实时上屏与真机验收

对 `qwen-audio-3.1-asr-flash-message` 启用 [中间结果](https://help.aliyun.com/zh/model-studio/qwen-asr-message-client-events)；Fun-ASR 沿用原参数。同一句的预览可修订，返回粒度由模型决定。热词表需与各自模型匹配。

真机连续说话、停顿再说、长句及追加录音时，观察以下本次录音指标（单位 ms）。目标值用于验收，尚未实测。

- 首字：首个振幅绝对值达到 512 的 PCM 帧入队至收到首个非空文本，目标 ≤ 800。环境噪音可能提前触发，未计入采集和屏幕绘制时间。
- 预览间隔：同句最近两次不同中间文本的接收间隔，连续讲话时目标 ≤ 300。没有足够样本时显示“—”。
- 待发送及峰值：按每毫秒 32 字节折算尚未收到发送成功回调的音频时长，包含正在发送的帧。持续增长提示发送积压。
- 收尾：点击停止至收到 finished，包含队列排空时间，目标 ≤ 1000。自然停顿至定稿另用真机录屏核对。

## 启动

要求 Node.js >=22.18.0。服务端和小程序分别安装依赖。

从 `server/.env` 读取已有配置。以下是字段示意，请保留实际密钥和两份已创建的热词表 ID。

```dotenv
ASR_API_KEY=替换为工作空间密钥
ASR_MODEL_MAJOR=qwen-audio-3.1-asr-flash-message
ASR_MODEL_FALLBACK=fun-asr-realtime
MAJOR_VOCABULARY_ID=主模型热词表ID
FALLBACK_VOCABULARY_ID=备模型热词表ID
```

`server/.env.local` 只补充开发开关、网关令牌和工作空间地址。可用 `openssl rand -hex 24` 生成网关令牌，同一值配置到两端。仅验证语音时可以关闭 DB、Redis 的启动连接和 Swagger UI。

```dotenv
NODE_ENV=development
DB_CONNECT_ON_BOOT=false
REDIS_CONNECT_ON_BOOT=false
SWAGGER_ENABLED=false
VOICE_POC_ENABLED=true
VOICE_POC_TOKEN=替换为至少24字符的随机开发令牌
DASHSCOPE_WS_URL=wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference
```

请替换 `{WorkspaceId}`，可参考项目 `docs/poc/retail-voice-eval/stream-asr.py` 的 `DEFAULT_URL`。启用网关时缺少密钥、任意一个模型名或热词 ID 会拒绝启动。

`miniapp/.env.development.local` 只放网关信息，修改后重新运行开发编译。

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

微信开发者工具导入 `miniapp/dist/dev/mp-weixin`，从工作台「语音录入」或登录页「开发调试 · 语音录入」进入。也可将编译页面指定为 `pages/voice-poc/index`。开发工具可验证页面；采集兼容性必须使用同一局域网的 iOS/Android 真机。真机不能访问电脑的 `127.0.0.1`。本地调试按微信开发工具要求设置调试域名校验；部署联调使用 HTTPS/WSS 和合法 socket 域名。

POC 默认关闭，`NODE_ENV=production` 下开启会拒绝启动。独立开发令牌只进入小程序开发构建产物，只用于隔离开发入口，不能代替 IAM 鉴权。生产接入需替换为 plan 的 IAM JWT / 授权状态校验，并从已验证身份选择租户热词表，不能相信客户端声明的 tenantId。POC 热词表当前为服务端固定配置，不提供多租户服务。

## 本项目协议

路径固定为 `/api/poc/voice`，独立于 REST 的 `API_PREFIX`。

握手头：`Authorization: Bearer <POC令牌>`。

| 方向 | 数据 | 含义 |
| --- | --- | --- |
| 服务端 → 小程序 | `{"type":"ready"}` | 云 ASR 已启动，允许开始采集/发送 |
| 小程序 → 服务端 | ArrayBuffer 二进制 | 16kHz / 16bit / 单声道 PCM LE，无 WAV 头，无 Base64 |
| 小程序 → 服务端 | `{"type":"finish"}` | 严格排在所有已采集帧发送成功之后 |
| 服务端 → 小程序 | `{"type":"transcript","segmentId":"0","text":"牛奶","final":false}` | 同一个 segmentId 覆盖修正 |
| 服务端 → 小程序 | `{"type":"fallback","gap":false}` | 正在切换备用模型。gap 表示不能完整补发，请核对原文 |
| 服务端 → 小程序 | `{"type":"finished"}` | 最终结果已回传，可以关闭连接 |
| 服务端 → 小程序 | `{"type":"error","message":"…"}` | 保留已有文字并停止会话 |

小程序与网关断链后不续传音频。音频只在内存中短暂排队，客户端待发送上限 160000 字节（约 5 秒），服务端限制上游发送缓冲与 4 个并发连接。超过上限会停止并保存已有文字，尚未转写的内容需重说。

## 关键代码分段讲解

### 1. `miniapp/src/features/voice/pcm-recorder.ts`

`PcmRecorder` 只负责麦克风授权、PCM 输出和资源释放。它依赖第三方 Recorder / RecordApp，由 `useVoicePoc` 调用，不知道 WebSocket、租户业务或云厂商协议。

- 顶部 import：Recorder 提供 PCM 处理；RecordApp 提供跨平台授权/启停；两个 support 文件分别适配 uni-app 与微信小程序。当前构建目标只验证 `mp-weixin`。
- `installRecordingCleanup`：原生事件只安装一次，并把中断事件分发给当前页面。授权探测也可能产生录音文件，因此必须在授权前安装 `onStop → unlink`。
- `start` 的授权段：等待用户授权，再检查会话是否仍有效，避免用户退出页面后迟到的授权结果重新启动录音。
- `waitForStart / stop`：授权和原生启动都登记可取消的等待。插件 `Stop` 会丢弃旧操作回调，因此适配层必须主动拒绝待处理的 Promise，让页面退出连接状态，避免中断后一直禁用；采集会话序号同时隔离旧音频回调。
- `onProcess` 段：`SampleData(..., previousChunk)` 保留连续重采样的位置，避免重复读旧音频。每次只转换新数据，显式写成小端 PCM 后输出。消费完再清旧 buffers，避免保留整个录音。
- `stop` 段：`RecordApp.Stop(null, ...)` 只释放资源。`unknown` 类型配合清缓冲不生成最终文件，不应该请求完整编码结果。

### 2. 小程序会话与文字草稿

- `use-voice-input.ts` 接收网关地址、授权头获取函数和草稿键。`use-voice-poc.ts` 提供开发令牌与按用户、租户、门店分区的草稿键。正式业务可注入对应的用户凭证和业务草稿键。
- 收到 `ready` 后才启动录音。发送队列串行等待回调，停止后排空队列再发 `finish`，保持接收尾部修正。会话序号隔离旧连接与迟到的录音回调。
- 同一段按 `segmentId` 覆盖。切换时先保留已显示的中间稿，收到补识别结果后才替换未定稿部分。继续录音以手工修改后的全文为前缀。
- 定稿、编辑失焦、来电、应用切后台、离页、断链时保存文字。再次打开页面先提示恢复或明确丢弃草稿。仍在当前页面时可直接核对并继续追加。临时录音始终由原生 `onStop` 清理。

### 3. 服务端网关与识别会话

- `server/src/modules/voice-poc/voice-poc.ts` 处理开发令牌、并发上限、客户端指令和会话时限。`server/src/modules/voice/dashscope-stream.ts` 单独处理上游协议，不依赖 POC 路由、数据库和身份来源。
- 云端任务使用独立 task ID，发送 `run-task` 时固定传入 PCM、16000 Hz、`heartbeat: true` 及该模型的 `vocabulary_id`。按 `sentence_id` 识别同句修订，无序号时回退至 `begin_time`。备模型使用独立的句子 ID 前缀。
- 每次建连及启动限时 6 秒，收尾限时 8 秒。PCM 峰值达到 512 时启动 18 秒识别响应计时，收到中间文字时重新计时。弱信号也照常发送。WebSocket 每 8 秒检查心跳，避免把纯静音当作识别故障。
- 收到 `fallback` 仅表示开始尝试切换。启动阶段等待 `ready`，录音中切换等待首条备用转写，再显示正在使用备用模型。若一直未收到 `ready` 就失败，页面显示主备启动失败分类，不回显上游原始错误。此时尚未启动麦克风，帧数为零。
- 连接失败、超时、上游异常关闭或任务失败时切换一次。按已确认句尾 `end_time` 释放帧，最多保留 30 秒尚未确认的 PCM。切换中继续接收新帧，按顺序补发并处理已经收到的结束指令。缺失句尾时间或超过重放窗口时，保留原有文字，从切换处继续并显示补录提示。主备均失败时关闭连接，保留本机文字草稿。
- 两个模型使用同一工作空间，无法规避整条网络、空间权限或共同额度故障。服务端不记录录音和转写原文。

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

### 2026-12-17 联调记录

- 将同一段约 2.87 秒的中文合成语音以 100 ms 为单位通过网关分别送入两个真实模型，两次均携带各自的热词表 ID，最终均返回“今天门店需要补货两箱牛奶。”。这验证了调用成功，热词提升幅度还需要门店语料对照。
- 通过实际 NestJS 入口按实时速率发送同一句话、54 秒静音和重复语句。首次发现静音误触发超时。将连接保活与识别超时分开后复测，第二句首字在第 57.19 秒返回，最终句在第 59.95 秒返回，随后收到 `finished`，全程未切备用。时间从网关 `ready` 开始计算。
- 故障切换使用本地 WebSocket 模拟上游，覆盖建连后无启动响应、识别或收尾超时、流中断链、补发窗口截断、主备均失败和客户端离开。尚未验证真实供应商故障下的恢复耗时。

### 待真机验收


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
- 阿里云 Fun-ASR [WebSocket 接入](https://help.aliyun.com/zh/model-studio/fun-asr-realtime-websocket-api)、[客户端参数](https://help.aliyun.com/zh/model-studio/fun-asr-client-events)、[服务端事件](https://help.aliyun.com/zh/model-studio/fun-asr-server-events)。
