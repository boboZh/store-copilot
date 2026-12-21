# 零售语音离线评测语料 v1

[多卡拆解评测、人工审核及指标](#多卡拆解离线评测) · 当前 50 份候选均未经人工审核。纯文本工具不依赖下方 ASR 环境。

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

依据项目 `plan.md` 的工作流 A/B 场景整理，共 50 条模拟口述文本，A、B 各 25 条。拆卡标准答案经 AI 逐条复核，未经人工复核。

## 文件与格式选择

- `samples.jsonl`：UTF-8 编码，每行一个独立 JSON 对象，共 50 行。适合逐条调用模型、流式读取和按 ID 重跑失败样本；文件整体不是 JSON 数组。
- `contexts.json`：普通 JSON，保存版本、固定时间、门店、人员与场景上下文，避免在每条样本中重复维护。
- `audio/`：录音完成后自行放入此目录，文件名与样本 ID 一致，例如 `audio/A01.wav`。目前这些路径只是约定，文件尚不存在。

JSONL 比 Markdown 表格更适合脚本读取，也避免 CSV 中逗号、引号、换行转义造成的人工编辑问题。新增样本直接追加一行；修改已有样本时保留 ID，并在后续冻结评测集时更新版本。

## 样本字段

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `id` | string | 唯一编号，沿用原编号，允许跳号；关联录音、标注和运行结果 |
| `workflow` | `"A"` / `"B"` | 工作流，由测试脚本选定，不要求模型从原文猜测 |
| `scenario` | string | 人工阅读的场景说明，用于筛选和分组统计，不输入模型 |
| `transcript` | string | 朗读原文，同时作为纯文本拆卡评测的输入基准 |
| `context_id` | string | 引用 `contexts.json` 中的 `contexts` 键 |
| `audio_path` | string | 相对本目录的录音路径；不代表文件已录制 |
| `expected` | object / null | 预期拆卡结果，原始 AI 草稿，评测读取独立 annotations 目录 |
| `annotation_status` | string | `pending` 待审核，`reviewed` 为本批历史 AI 复核标记，不作为人工审核凭据 |

不要把 `expected: null` 解读为“应该没有卡片”。它表示尚未标注；脚本应跳过准确率评分，仍可进行响应格式、转写和延迟测试。`scenario` 也不能代替标准答案。

### 本批拆卡标准答案

50 条样本共 79 张卡，A 轨 28 张，B 轨 51 张。全部标记为 `reviewed`。评分使用独立标注和 `dictionary.json`。原始 samples.jsonl 的历史答案不随复核改写。按可独立跟进的事项拆分，同一事项的补充、纠正合并到原卡，以最终口述为准。评测按事项匹配，忽略顺序，按语义核对摘要。

- `expected.cards[]` 使用 `category`、`tags`、`risk_level`、`summary` 和 `free_keywords` 表示一级分类、二级标签数组、风险、关键事实与自由词。A 轨默认不派单。仅使用“其他”标签时保留 `free_keywords`，缺省等同于空数组。
- B 轨的 `expected.inspect_mode` 按整段口述判断。卡片用 `generate_action`、`suggested_action_type`、`assignee_ref` 和 `deadline_at` 描述待办建议。7 张仅归档，后三项为空。44 张建议跟进，责任人短编号取自上下文，无法匹配时留空。
- `deadline_at` 对经营行动计划表示复盘时间，另用 `execution_due_at` 记录明确到日期的执行要求。其他待办使用最终交付期限。日期按东八区当天 23:59:59 补齐，各日“下班前”统一按 21:00 处理。B16 未定复盘日，B23 清纸箱的责任人、冷柜维修的期限分别留空。
- 复核时请关注风险和类型的判断。本批将 A05 过期及疑似变质原料标为食安红线，A09 冷柜故障未确认原料受损，标为一般异常。B20 的流程建议归入“标准与食安 / 其他”，B25 的交班建议归入“其他巡查事项 / 其他”，待办类型均为 `SOP_SUGGESTION`。B25 的偏甜反馈归入“产品与库存 / 产品口味/品质”。

## 上下文加载规则

1. 读取 `defaults`，再读取样本对应的 `contexts[context_id]`。
2. 如果 `reference_time_overrides[id]` 存在，用它覆盖默认 `reference_time`。
3. 根据工作流组装实际模型输入：A 注入时间、门店、生命周期和 A 标签字典，不注入门店花名册；B 再注入门店花名册、当前督导身份、手选巡查方式和 B 标签字典。
4. 标签字典应使用与待测 Prompt 配套的启用版本，并在运行结果中记录版本；本数据集不复制业务标签配置。
5. 不将 `scenario`、`expected`、`annotation_status` 或完整样本对象传给模型。

固定基准时间为东八区 2026-12-16（星期三）上午十点；“明天”为 12 月 17 日，“周五”为 12 月 18 日，“下周三”为 12 月 23 日。为使叙述时间合理，A05 的闭店记录基准时间改为当日 22:00，A07、A18、B14 涉及当日午间情况，基准时间均设为当日 14:00；朗读原文保持不变。不得用运行脚本当天的系统时间替代这些时间。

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
- 准确率：仅统计独立标注中 标记为 reviewed的样本。初始正式分母为 0，探索模式可评分 50 条。

运行结果建议另存为 `results/<run_id>.jsonl`，每条至少记录 `run_id`、`sample_id`、`input_mode`（text/audio）、`provider`、`model`、`prompt_version`、`dictionary_version`、`latency_ms`、`parse_success`、`output`、`error`。发生重试/切备时额外保存每次尝试和路由总耗时。不要将模型输出回写为人工标准答案。

统一延迟口径：模型耗时从发起请求到完整响应接收结束，包含完整输出传输与消费；同时报告结构校验成功率和超时/错误数量，不要通过删除慢请求美化结果。全链路耗时另外计量，并明确起止点、ASR、排队、重试和切备是否计入。若采用最近秩法，P95 为升序耗时中第 `ceil(0.95 × N)` 项；50 个成功完成请求对应第 48 项，存在超时则同时报告，不能仅凭成功子集声称整体达标。50 条只适合初步 PoC，还需通过重复运行和真实语料检查稳定性。

本批没有专门的 Prompt 注入样本、主备故障注入或真实噪声音频，这些专项不能仅凭本数据集宣称通过。

## 多卡拆解离线评测

### 安装与离线复现

在项目根目录进入语料目录。使用 Python 3.9+，只需独立虚拟环境，不用启动服务、数据库或 ASR。

```bash
cd docs/poc/retail-voice-eval
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements-eval.txt
python evaluate.py --dry-run --model all
python -m unittest -v
python evaluate.py --mock --model all --repeat 3 --concurrency 2 --exploratory
```

dry-run 校验输入、所有标注、Prompt 占位符、标签及价格，列出缺失的真实配置，缺少凭据仍可做离线检查。Mock 不加载密钥，固定将整段归入一张兜底卡，模拟提供 100/50 个输入/输出 Token，故意产生错分与漏拆，用于验证链路。运行目录打印到终端，打开其中的 report.md。Mock 性能、用量和分数均不代表模型能力。

### 人工审核及版本

1. 逐个打开 [annotations](annotations/) 下的 ID.json，例如 [B18](annotations/B18.json)。原始 samples.jsonl 已含上一批 AI 复核结果，工具忽略其中的 expected 与 reviewed。候选沿用这些事实和拆分，补齐空数组、时间键与被评价人，source 标明初稿来源。
2. 对照原文、[上下文](contexts.json)、[字典](dictionary.json) 和下方清单，编辑 expected。cards 长度就是预期卡数，确无事项用空数组。摘要要保留事实、否定、数量与纠正。不要修改 transcript 或 input_hash。新增语料尚无对应文件时跳过准确率。输入变化后需按 dataset() 返回的 input_hash 重建该项并重新审核。
3. 复核无误后，只需将该文件的 `"annotation_status": "pending"` 改为 `"annotation_status": "reviewed"` 并保存。有争议的保留 pending。
4. 默认只测试已复核样本，先筛选再应用 --limit。没有已复核样本时不调用模型。显式 --exploratory 合并已审与候选，整份报告标为探索。审核后用 --rescore RUN_ID --no-exploratory 重算正式口径，无需重新付费。

Schema cards-v1 由 [dataset.py](dataset.py) 按工作流及人员生成，实例保存在 inputs.json。所有字段必须出现，禁止额外键。A/B 都有 category、tags、risk_level、summary、free_keywords。标签非空且属于该类，其他须附自由词。A 不派单。B 顶层 inspect_mode，每卡增加 generate_action、suggested_action_type、assignee_ref、target_refs、deadline_at、execution_due_at。target_refs 是被评价人集合，和单个执行人分开。归档不派单，类型、执行人和时间为 null。行动计划用 deadline_at 表示复盘，execution_due_at 为 PoC 对 extracted_entities 中执行要求的显式表达。日期用带秒的东八区 ISO 时间。按原话评测 AI 建议，不执行确认下发。

[工作流 A](prompts/v1/A.md) 和 [工作流 B](prompts/v1/B.md) 可复制到 prompts/v2 后用 --prompt v2 回归，保留三个双花括号占位符。plan-v2 在 plan-v1 的基础上将 A 轨「下架品余量」移至「报损与库存」。A15 同步调整。旧快照的标签归属不同，不能直接用旧字典验证新标注。上下文只按白名单注入，原文转义后单独放 user。后续 ASR 可在 dataset() 组装前替换 transcript，另建数据集版本与标注，保持原稿独立。

### 拆卡粒度与用户确认

- A20 保留两张。已到设备待验收和未到设备待补送有不同的跟进结果。A22 将同一批新员工到岗和培训情况合成一张进度备忘，保留缺员异常及未培训内容。B09 无人时设备常开归能耗，风幕机异响报修归「标准与食安 / 设备维保」。
- v0.1 以 AI 首次输出计分，用户手动修订不回填模型分数。用户可编辑、补卡、剔除。A20 若只生成一张，用户可保留验收内容，另加补送卡。若希望合并，先把两项事实写入保留卡，再剔除另一张。成功出卡后不提供 AI 重新生成，技术失败重试另计。
- v0.2 候选功能允许针对选中草稿补充拆卡要求，例如「验收和明天补送分开记」。结合原文和当前草稿预览新结果，用户确认后仅替换选中草稿。取消或失败保留原稿，已确认卡和已派待办不变。

### 待确认清单

- plan.md 文字称 A 有 24 个预置标签，逐项列出的是 23 个，当前按列出的名称，另加各类“其他”。需确认是否少列一项。
- A01 的成组交接如何划分，B14 同一人的两项正向表现是否分卡。B24 已处理事项目前不另建历史卡。
- A05 已隔离的过期原料与 A09 冷柜异常的红线边界，B20 流程优化选“标准与食安 / 其他”，B21 协调类跟进暂用合规整改，均待确认。
- B15 训练对象与带教者的评价归属，B22 复核人是否需独立提取。无唯一执行人暂留空，多人分工按独立交付拆分。未点名暂不套用确认页店长/筹备期督导兜底，B23 未匹配姓名保持空。
- 明天或周五下班前暂沿用 21:00，周五前按周五当天结束。B03、B15 多节点取最终交付，经营行动计划分执行和复盘。需确认门店营业时间和是否另记中间节点。

### 真实模型配置与运行

同名进程变量优先于项目 server/.env。主模型、备模型 1、备模型 2 分别使用 EVAL_PRIMARY_、EVAL_BACKUP_、EVAL_BACKUP2_ 前缀，以下为配置表。选用自己的可信 HTTPS 业务空间，只填基础路径，程序追加 /chat/completions。不要在地址、模型名或命令行放凭据。不同供应商务必显式分配各自密钥，避免共用回退配置。

|后缀|取值与缺省行为|
|---|---|
|MODEL|primary 读取 TEXT_MODEL_MAJOR，backup 读取 TEXT_MODEL_FALLBACK_1（兼容 TEXT_MODEL_FALLBACK），backup2 读取 TEXT_MODEL_FALLBACK_2，不把 TEXT_MODEL_AGGREGATION 当备用|
|BASE_URL|回退 TEXT_BASE_URL，例如百炼业务空间的 OpenAI 兼容地址，末尾为 /compatible-mode/v1|
|API_KEY|回退 TEXT_API_KEY，再回退 DASHSCOPE_API_KEY，不复用 ASR 凭据|
|FORMAT|默认 json_schema 严格模式，确认模型只支持 JSON 对象时可设 json_object|

参照百炼[结构化输出](https://help.aliyun.com/zh/model-studio/qwen-structured-output)。文本拆卡固定发送 `stream: false`，一次接收完整 JSON 后再校验和计分，旧的 `EVAL_*_STREAM` 配置不再生效。模型、地域、思考模式与 JSON Schema 子集的兼容性需按实际部署确认。其他生成参数使用服务端默认值，不自动降级或切备。以下除 dry-run 外会发送文本和上下文，可能计费。请先完成人工审核和 Prompt 检查。

```bash
python evaluate.py --dry-run --model all
python evaluate.py --model primary --ids A25,B22 --retries 0
python evaluate.py --model backup --workflow B --limit 5
python evaluate.py --model backup2 --workflow B --limit 5
# 诊断完整响应耗时，单次最多等 60 秒，保持业务目标不变
python evaluate.py --model all --ids A01,A25,B16,B22,B25 --timeout 60 --retries 0
python evaluate.py --model all --repeat 3 --concurrency 2 --timeout 10 --retries 1
```

`--model all` 独立评测主模型与备模型 1，配置了备模型 2 时一并评测。Mock 的 all 固定模拟三路。三路各跑 50 条一轮共 150 次业务请求，重试另计。

默认 primary、全量、一轮、总并发 1、单次超时 10 秒、最多重试一次。超时、网络错误、429 和 5xx 采用指数退避，最多可配 5 次重试。格式错误保留原文，单独重跑。

```bash
python evaluate.py --resume RUN_ID
python evaluate.py --failed-only RUN_ID
python evaluate.py --rescore RUN_ID --no-exploratory
python evaluate.py --compare RUN_ID_1 RUN_ID_2
```

用实际目录名替换 RUN_ID。旧流式任务可离线重评分，或用 `--failed-only` 在新目录非流式重跑失败项。为避免混合计时，旧流式任务不支持原地续跑。其余历史模式继承源任务的模型、Mock 标记、参数、输入、价格和范围。resume 沿用原标注，按角色、轮次、ID 跳过已写完的记录，勿并行恢复同一目录。failed-only 仅重跑已落盘的 API/JSON/Schema 失败项，新建目录。两者针对真实运行可能付费。进程被杀时尚未收到完整响应的请求可能重复计费。rescore 使用当前独立标注与历史输入，新建目录，不访问 API。compare 离线按相同角色展示两次大类准确率、P95、成本及共同任务的新增/修复错误。禁止跨 Mock/API 或探索/人工口径比较。不同标注、卡片编号或任务集会影响差异判断。

### 报告与指标

results/ 已忽略。metadata.json 记录参数、版本与哈希，inputs.json 和 answers.json 独立保存请求输入及标注快照，records/ 每次尝试后原子替换单任务文件，结束时汇集 predictions.jsonl、scores.jsonl、errors.jsonl、summary.json、report.md。结果含原文和花名册，按内部数据保管。明细中的卡片编号从 0 开始。先看各模型总表，再看 A/B 和各分类，按 ID 复查 errors.jsonl。

- 所有请求按角色分开，每次重复独立计分，审核样本数按 ID 去重。API、JSON、Schema 分别为最终请求成功、能解析 JSON、通过结构及业务校验的次数除以业务请求数。必填完整率为实际存在键数除以顶层及返回卡片应有键数，可空键存在即计。非法枚举按白名单错误次数统计。零分母记未知。失败或非法输出按无可用卡计，数量判断必错。正式模式排除未复核样本，结构与性能也只统计入选请求。
- 摘要小写去标点后取连续双字符集合，Dice = 2 × 交集大小 / 两集合大小之和。低于 0.20 无边，用 SciPy 最大权一对一匹配，不使用类别、标签、人员或日期。低于 0.35 或比同行/列其他候选优势小于 0.08 的配对仍计分并标 uncertain。未配对双方分别为漏拆、多拆，多拆与已配对或更早多拆摘要相似度 ≥ 0.85 另计疑似重复。以上是可调整的启发式参数，非验收门槛。复查 matrix、pairs、missing、extra 和原文，特别注意同义改写、合卡、数字、否定、事实遗漏与幻觉。摘要及自由词语义不自动判分。
- 数量完全正确率为卡数相同的有效输出次数 / 计分请求数。卡片 P、R 分别为配对数除以预测、标准卡数。标签以每对卡的标签集合交集累计命中，分母分别累计预测、标准标签数。F1 = 2 × 命中 / (预测数 + 标准数)。overall 标签含多拆、漏拆，matched 仅配对。均微平均。
- 分类、风险、B 轨生单判断/类型/执行人/执行截止 due/复盘 review_at/评价对象的准确率为完全一致数 / 适用数。双方皆空跳过，单边为空计错，false 是有效判断。matched 只计配对，overall 另将漏卡非空字段计错，多拆由 Precision 反映。各类按标准类别分母。巡查方式按 B 轨计分请求逐段比较。
- 单调时钟记录每次请求至完整接收的 attempt_ms，新任务的 first_ms 固定为空。latency_ms 为业务总耗时，含重试、退避，排除并发排队，恢复时累加已存尝试耗时，不计停机。失败与超时仍参与，分位点用最近秩法。failed 为最终失败，failed_attempts 包含重试前失败。

### 关闭思考的对照评测

新建评测默认沿用服务端思考设置。追加 `--no-thinking` 会在非流式请求体中发送 `enable_thinking: false`。根据[百炼思考模式说明](https://help.aliyun.com/zh/model-studio/deep-thinking)，当前两款 Qwen 支持关闭，glm-5.4 仅支持思考模式，all 会跳过它，单独指定时会提示不支持。历史任务继承快照中的思考设置。未返回推理 Token 时记为未知。

```bash
python evaluate.py --model all --ids A01,A25,B16,B22,B25 --timeout 60 --retries 0 --no-thinking
```

### 完整响应诊断

上面的五样本诊断命令只将本次超时调到 60 秒，关闭重试。项目目标见 [plan.md](../../../plan.md#L320)。每个模型单独用最近秩法计算业务 P95，只有 5 条时取最大值。超时记录反映客户端等待时间，无法据此推算模型最终完成时间。response_ms 只统计成功收到完整响应的尝试。

真实请求发出前，运行目录中的 prompts.json 按「角色_轮次_样本 ID」保存完整请求体，包括展开后的 system、user 消息及实际 response_format，不含鉴权头。重试共用同一份提示词。提示词可能包含门店上下文和原文，请按原始数据管理。报告的逐次诊断表列出耗时和输入、输出、推理 Token。reasoning_tokens 优先读取 completion_tokens_details 中的值，兼容 usage 下的同名字段。缺失时记为未知，返回 0 时保留 0。推理用量不重复计费，不记录思维链正文。

### 模型价格与成本估算

按 2026-12-21 提供的模型广场截图，`prices.json` 采用在线调用原价，单位为人民币元 / 百万 Token。Qwen3.7-Plus 只提供了输入 ≤ 256K 的档位，按 256 × 1024 Token 计算，超出后成本未知。

| 模型 | 输入 | 缓存命中输入 | 输出 |
| --- | ---: | ---: | ---: |
| qwen3.8-flash | 0.8 | 0.1 | 2.7 |
| qwen3.7-plus | 2 | 0.4 | 8 |
| glm-5.4 | 8 | 2 | 28 |

截图中 Plus 在线限时八折对应 1.6 / 0.32 / 6.4，未标明到期时间，默认不套用。以下特殊价格仅供参考，Batch 两列按输入 / 输出列示。

| 模型 | Batch File | Batch Chat 限时五折后 | 5 分钟显式缓存创建原价 | 显式缓存命中原价 |
| --- | ---: | ---: | ---: | ---: |
| qwen3.8-flash | 0.4 / 1.35 | 0.4 / 1.35 | 1.25 | 0.1 |
| qwen3.7-plus | 1 / 4 | 1 / 4 | 2.5 | 0.2 |

Plus 显式缓存创建与命中限时八折后为 2 和 0.16。GLM 的 Web Search 为 4 元 / 千次，Code Interpreter、Web Extractor 和 Web Fetch 限时免费。评测未使用这些工具。

按模型名配置 currency 与 tiers，每档按 max_input 上限递增，最后可用 null 表示无限制。按完整输入量选首个命中档，fixed 为可选单次固定费。仅对 usage.prompt_tokens_details.cached_tokens 指明的输入部分使用 cached_input，缺少命中明细或缓存单价时按普通输入价估算。输出按 output 计费。

Token 总量和均值按全部尝试，coverage 给出有用量的次数及总次数，observed 为已知小计。缺用量或价格则对应总成本未知。平均费用为总成本 / 尝试次数，每千次预估为总成本 / 业务请求数 × 1000，另列分轮成本。

只观察 overall.category ≥ 95% 与业务 P95 ≤ 8 秒。M0 为模拟文本，未完成审核、请求失败、配对存疑或覆盖不足时不判通过。真实验收另需 50～100 条真实业务语料，不能外推到 ASR 或完整链路。
