# 零售语音离线评测语料 v1

## 用本地录音模拟流式识别

`stream-asr.py` 沿用 `model-invoke-demo.py` 的 DashScope `Recognition` API，默认读取本目录的 `20261204_185839.m4a`，从 `server/.env` 加载 `ASR_API_KEY`、`ASR_MODEL_MAJOR`（已有进程环境变量优先），不输出密钥。可选配置 `ASR-WS-URL`，默认使用官网示例中的北京业务空间地址；密钥与地址应属于同一业务空间。

在项目根目录执行（Python 3.9+）：

```bash
python3 -m venv /tmp/store-copilot-asr-venv
/tmp/store-copilot-asr-venv/bin/pip install -r docs/poc/retail-voice-eval/requirements.txt

# 离线检查，不发送录音
/tmp/store-copilot-asr-venv/bin/python docs/poc/retail-voice-eval/stream-asr.py --dry-run

# 先测试前 15 秒；会把音频发送给环境变量指定的云端模型
/tmp/store-copilot-asr-venv/bin/python docs/poc/retail-voice-eval/stream-asr.py --seconds 15

# 完整录音按原速发送，约需 4 分 45 秒，再等待尾包
/tmp/store-copilot-asr-venv/bin/python docs/poc/retail-voice-eval/stream-asr.py

# 自选录音、分片大小（单位 KB）
/tmp/store-copilot-asr-venv/bin/python docs/poc/retail-voice-eval/stream-asr.py /path/to/audio.m4a --frame-kb 4
```

这是独立的模型验证脚本：文件读取循环模拟小程序产生音频分片，SDK 模拟服务端向模型发送数据，不经过现有 `/api/poc/voice`。现有服务端 POC 使用固定的 Paraformer 模型；本脚本使用 `.env` 中的模型。识别的是录音中的文字，未调用业务拆卡模型，不额外提取或推断门店问题。

### 微信小程序音频格式核对（2026-12-16）

录音文件格式与实时分片能力需要分开看：

| 环节 | 格式/约束 |
| --- | --- |
| `RecorderManager.start` 的录音格式 | `mp3`、`aac`、`wav`、`PCM` |
| `frameSize` + `onFrameRecorded` | 腾讯录音文档标注支持 MP3、PCM；单位是 **KB，不是毫秒** |
| 回调数据 | `frameBuffer` 是 `ArrayBuffer`，`isLastFrame` 表示最后分片 |
| WebSocket 发送 | `SocketTask.send({ data: frameBuffer })` 发送二进制；编码由收发双方约定 |
| 本项目已有小程序数据 | recorder-core 处理后输出 16 kHz、单声道、16 bit 小端 PCM |
| 本脚本模型输入 | 同样的裸 PCM；8k 模型自动切到 8 kHz；不发送 WAV 文件头 |

参考：[微信 start](https://developers.weixin.qq.com/miniprogram/dev/api/media/recorder/RecorderManager.start.html)、[微信分片回调](https://developers.weixin.qq.com/miniprogram/dev/api/media/recorder/RecorderManager.onFrameRecorded.html)、[腾讯录音文档](https://intl.cloud.tencent.com/jp/document/product/1219/57739)、[uni-app 录音文档](https://uniapp.dcloud.net.cn/api/media/record-manager)、[百炼流式识别说明](https://www.alibabacloud.com/help/en/model-studio/real-time-speech-recognition-user-guide)。本次微信官方页面无法直接抓取，格式信息以腾讯公开文档交叉核对；uni-app 文档仍有“暂仅支持 mp3”的表述。当前项目使用 recorder-core 适配层，不能把本脚本通过视为微信原生 PCM 分片在所有基础库和机型上均通过，需在目标 iOS/Android 真机验证。

### 关键代码说明

1. `main()` 负责参数和环境变量，路径相对脚本定位，所以从其他目录运行也能找到默认录音和配置。API Key 仅在模拟的服务端部分使用，真实小程序不应持有云端 Key。
2. `convert_audio()` 调用 FFmpeg 解码 M4A、混为单声道、重采样为 16 kHz，输出有头部的临时 WAV。优先用系统 FFmpeg，未安装时用 `imageio-ffmpeg` 提供的可执行文件。退出时自动清理临时目录。
3. `send_stream()` 用 `wave.readframes()` 只取 PCM 数据。每片 4 KB，即 `4096 / (16000 × 2) = 128 ms`；按累计采样时长等待后发送，保持录音原速。多片共享一次 `start()`/`stop()` 会话，避免逐片独立识别丢失上下文。`stop()` 等待最终结果。
4. `TranscriptCallback` 由 SDK 后台线程调用；`on_event()` 输出临时和最终句子，只有最终句子按起始时间去重后用于全文。`on_error()` 用 `threading.Event` 通知发送线程停止，避免云端失败后仍继续发送。主线程在 `stop()` 等待回调结束后才读取全文。

控制台会显示最终全文、requestId、首尾包延迟和含实时发送的总耗时。临时结果会修订，不应直接拼接为全文；总耗时包含模拟录音的等待，不能当作纯模型推理耗时。这里只观察转写效果，未提供与录音逐字核对的金标，因此不计算准确率。

实测记录（2026-12-16）：提供的 M4A 已成功转换为 284.736 秒 PCM；取前 15 秒调用环境变量中的 `fun-asr-realtime-2026-02-28`，发送 118 片，收到最终文字，总耗时 15.40 秒，尾包延迟约 352 ms。本次只执行了前 15 秒云端验证，未对完整录音进行识别或准确率评分。

依据项目 `plan.md` 的工作流 A/B 场景整理，包含 50 条模拟口述文本，A、B 各 25 条。文本保留上一轮提供的朗读内容；本目录未包含录音、模型输出或人工审核后的标准答案。

## 文件与格式选择

- `samples.jsonl`：UTF-8 编码，每行一个独立 JSON 对象，共 50 行。适合逐条调用模型、流式读取和按 ID 重跑失败样本；文件整体不是 JSON 数组。
- `contexts.json`：普通 JSON，保存版本、固定时间、门店、人员与场景上下文，避免在每条样本中重复维护。
- `audio/`：录音完成后自行放入此目录，文件名与样本 ID 一致，例如 `audio/A01.wav`。目前这些路径只是约定，文件尚不存在。

JSONL 比 Markdown 表格更适合脚本读取，也避免 CSV 中逗号、引号、换行转义造成的人工编辑问题。新增样本直接追加一行；修改已有样本时保留 ID，并在后续冻结评测集时更新版本。

## 样本字段

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `id` | string | 唯一编号，A01～A25、B01～B25；关联录音、标注和运行结果 |
| `workflow` | `"A"` / `"B"` | 工作流，由测试脚本选定，不要求模型从原文猜测 |
| `scenario` | string | 人工阅读的场景说明，用于筛选和分组统计，不输入模型 |
| `transcript` | string | 朗读原文，同时作为纯文本拆卡评测的输入基准 |
| `context_id` | string | 引用 `contexts.json` 中的 `contexts` 键 |
| `audio_path` | string | 相对本目录的录音路径；不代表文件已录制 |
| `expected` | object / null | 人工审核的预期结果，当前全部为 null |
| `annotation_status` | string | 当前为 `pending`；完成人工核对后改为 `reviewed` |

不要把 `expected: null` 解读为“应该没有卡片”。它表示尚未标注；脚本应跳过准确率评分，仍可进行响应格式、转写和延迟测试。`scenario` 也不能代替标准答案。

建议后续将 `expected` 标注为包含 `cards` 数组的对象：逐卡明确一级分类、二级标签、风险、关键事实；B 类再明确是否生成待办、待办类型、责任人和截止/复盘时间。卡片按业务事项匹配，不依赖模型输出顺序；摘要按含义核对，不要求逐字相同。存在合理拆分分歧的样本应先统一标注规则，再计入拆卡准确率。

## 上下文加载规则

1. 读取 `defaults`，再读取样本对应的 `contexts[context_id]`。
2. 如果 `reference_time_overrides[id]` 存在，用它覆盖默认 `reference_time`。
3. 根据工作流组装实际模型输入：A 注入时间、门店、生命周期和 A 标签字典，不注入门店花名册；B 再注入门店花名册、当前督导身份、手选巡查方式和 B 标签字典。
4. 标签字典应使用与待测 Prompt 配套的启用版本，并在运行结果中记录版本；本数据集不复制业务标签配置。
5. 不将 `scenario`、`expected`、`annotation_status` 或完整样本对象传给模型。

固定基准时间为东八区 2026-12-16（星期三）上午十点；“明天”为 12 月 17 日，“周五”为 12 月 18 日，“下周三”为 12 月 23 日。为使叙述时间合理，A05 的闭店记录基准时间改为当日 22:00，A18 的午间配送记录改为当日 14:00；朗读原文保持不变。不得用运行脚本当天的系统时间替代这些时间。

`preparing_without_manager` 是 B19 的独立测试场景，花名册中没有店长；其他筹备期样本使用 `preparing`。它们是互相独立的用例，不是同一门店连续发生的事件。`U1`～`U4`、`S1` 均为测试短编号，不是真实用户 UUID；S1 表示当前督导，不应被虚构成门店员工。

`inspect_mode` 默认 null，用于检查 B 类能否根据原文推断。手动选择后禁止 AI 覆盖的行为需要另建测试变体。`image_urls` 为空；语料提到“拍了照片”不代表测试已附图，模型不得编造图片或图文关联。

## 录音约定

只读 `transcript`，不念 ID、场景标题或人员表。每条单独录音，保留口头改正与自然停顿。推荐统一为 WAV、16 kHz、16 bit、单声道 PCM，方便后续转换为现有语音 POC 的音频输入；本目录不执行录音或格式转换。

若录音时说错了原文，优先重录；若决定保留实际说法，需要人工校对实际录音对应的转写基准，不能直接用不一致的朗读稿计算 ASR 错误率。多位录音者或多种噪声条件应使用独立录音清单区分，不覆盖同一个音频文件。

本目录音频路径只用于离线评测，不改变 `plan.md` 中生产业务链路不存原始录音的约定。

## 脚本读取示例（Node.js）

以下示例在项目根目录运行，只展示读取和上下文合并，不调用模型：

```js
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const datasetDir = path.resolve('docs/poc/retail-voice-eval');
const config = JSON.parse(
  await readFile(path.join(datasetDir, 'contexts.json'), 'utf8'),
);
const samples = (await readFile(path.join(datasetDir, 'samples.jsonl'), 'utf8'))
  .split(/\r?\n/)
  .filter(line => line.trim())
  .map(line => JSON.parse(line));

for (const sample of samples) {
  const context = {
    ...config.defaults,
    ...config.contexts[sample.context_id],
    reference_time:
      config.reference_time_overrides[sample.id] ?? config.defaults.reference_time,
  };
  if (sample.workflow === 'A') {
    delete context.store_roster;
    delete context.supervisor;
    delete context.inspect_mode;
  }
  const audioPath = path.resolve(datasetDir, sample.audio_path);
  // 将 sample.transcript 和按工作流筛选的 context 交给 Prompt 构建器。
  // audioPath 留给 ASR 测试使用；不存在时不能报告为已测试录音。
  console.log(sample.id, sample.workflow, context.reference_time, audioPath);
}
```

`readFile` 读取 UTF-8 文本；JSONL 按行 `JSON.parse` 即可得到样本对象。`context_id` 用于复用上下文；按 ID 覆盖时间用于保持测试可复现。路径相对数据集目录解析，避免脚本从不同目录执行时找错录音。

## 后续评测与结果约定

- 纯文本拆卡：使用 `transcript`，验证模型本身的拆卡、标签、事实、责任人与时间提取。
- ASR 与全链路：读取真实录音，保存 ASR 实际输出，再将其送入同一拆卡流程；原始朗读稿不能被当作 ASR 实际输出。
- 主、备模型：分别独立运行相同样本，再单独测试路由降级；备模型独立运行的速度不能代表主模型失败后切备的总耗时。
- 准确率：仅统计 `annotation_status = reviewed` 且 `expected` 非 null 的样本，并报告实际已标注分母。当前版本没有可评分的金标，不能据此报告准确率。

运行结果建议另存为 `results/<run_id>.jsonl`，每条至少记录 `run_id`、`sample_id`、`input_mode`（text/audio）、`provider`、`model`、`prompt_version`、`dictionary_version`、`latency_ms`、`parse_success`、`output`、`error`。发生重试/切备时额外保存每次尝试和路由总耗时。不要将模型输出回写为人工标准答案。

统一延迟口径：模型耗时从发起请求到完整响应接收结束，包含完整输出传输与消费；同时报告结构校验成功率和超时/错误数量，不要通过删除慢请求美化结果。全链路耗时另外计量，并明确起止点、ASR、排队、重试和切备是否计入。若采用最近秩法，P95 为升序耗时中第 `ceil(0.95 × N)` 项；50 个成功完成请求对应第 48 项，存在超时则同时报告，不能仅凭成功子集声称整体达标。50 条只适合初步 PoC，还需通过重复运行和真实语料检查稳定性。

本批没有专门的 Prompt 注入样本、主备故障注入或真实噪声音频，这些专项不能仅凭本数据集宣称通过。
