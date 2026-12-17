import dashscope
from http import HTTPStatus
from dashscope.audio.asr import Recognition

dashscope.base_websocket_api_url = (
    "wss://ws-dlviqp3wjxofym5f.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference"
)

# 若没有将API Key配置到环境变量中，需将下面这行代码注释放开，并将apiKey替换为自己的API Key
# dashscope.api_key = "apiKey"

model = "fun-asr-realtime-2026-02-28"
recognition = Recognition(
    model=model,
    format="wav",
    sample_rate=8000 if "8k" in model else 16000,
    callback=None,
)
result = recognition.call("asr_example.wav")
if result.status_code == HTTPStatus.OK:
    print("识别结果：")
    print(result.get_sentence())
else:
    print("Error: ", result.message)

print(
    "[Metric] requestId: {}, first package delay ms: {}, last package delay ms: {}".format(
        recognition.get_last_request_id(),
        recognition.get_first_package_delay(),
        recognition.get_last_package_delay(),
    )
)
