#!/usr/bin/env python3
"""将本地录音转换为 PCM，模拟小程序持续分片输入，打印流式 ASR 结果。"""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import wave

import dashscope
from dashscope.audio.asr import Recognition, RecognitionCallback, RecognitionResult
from dotenv import load_dotenv

HERE = Path(__file__).resolve().parent
DEFAULT_URL = (
    "wss://ws-dlviqp3wjxofym5f.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference"
)


class TranscriptCallback(RecognitionCallback):
    """SDK 接收线程调用此类；发送循环只读取错误事件，不修改识别结果。"""

    def __init__(self):
        self.failed = threading.Event()
        self.completed = threading.Event()
        self.sentences = {}
        self.error = None

    def on_event(self, result: RecognitionResult):
        sentence = result.get_sentence()
        if not sentence or sentence.get("heartbeat") or not sentence.get("text"):
            return
        final = RecognitionResult.is_sentence_end(sentence)
        begin = sentence.get("begin_time", 0)
        print(
            f"[{'最终' if final else '临时'} {begin / 1000:.2f}s] {sentence['text']}",
            flush=True,
        )
        if final:
            # 中间结果会反复修订，全文只收录最终句，并按句子起点去重。
            self.sentences[begin] = sentence["text"]

    def on_error(self, result):
        self.error = f"{getattr(result, 'code', 'ASRError')}: {result.message}"
        self.failed.set()

    def on_complete(self):
        self.completed.set()


def convert_audio(source: Path, target: Path, sample_rate: int):
    """FFmpeg 解码、混为单声道并重采样；WAV 仅作临时容器。"""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        import imageio_ffmpeg

        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    subprocess.run(
        [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-y",
            "-i",
            str(source),
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(sample_rate),
            "-c:a",
            "pcm_s16le",
            str(target),
        ],
        check=True,
    )


def send_stream(audio, args, sample_rate, model):
    callback = TranscriptCallback()
    recognition = Recognition(
        model=model,
        format="pcm",
        sample_rate=sample_rate,
        callback=callback,
    )
    chunk_samples = args.frame_kb * 1024 // 2
    limit = (
        min(audio.getnframes(), int(args.seconds * sample_rate))
        if args.seconds
        else audio.getnframes()
    )
    print(f"模型：{model}\n音频：PCM s16le / {sample_rate} Hz / 单声道", flush=True)
    print(
        f"每片 {args.frame_kb} KB，约 {chunk_samples / sample_rate * 1000:.0f} ms；本次 {limit / sample_rate:.2f} 秒",
        flush=True,
    )
    if args.dry_run:
        print("离线检查通过，未连接模型、未发送音频。")
        return

    # start 建立同一条双向会话；SDK 在后台接收，主线程按原速发送。
    started = False
    sent = 0
    chunks = 0
    start = time.monotonic()
    try:
        recognition.start()
        started = True
        stream_start = time.monotonic()
        while sent < limit:
            frame = audio.readframes(min(chunk_samples, limit - sent))
            if not frame:
                raise RuntimeError("音频提前结束")
            # 等待该片音频采集完成，模拟 onFrameRecorded，而非瞬间上传全文件。
            sent += len(frame) // 2
            delay = stream_start + sent / sample_rate - time.monotonic()
            if callback.failed.wait(max(0, delay)):
                raise RuntimeError(callback.error)
            recognition.send_audio_frame(frame)
            chunks += 1
        print(f"音频发送完成：{chunks} 片；等待模型返回最后结果……", flush=True)
    finally:
        if started:
            # stop 发送结束信号并等待最终回调；不能在最后一片后立即关闭。
            try:
                recognition.stop()
            except Exception:
                # SDK 在云端错误时已停止；保留原始错误，避免被“已停止”覆盖。
                if not callback.failed.is_set():
                    raise
    if callback.failed.is_set():
        raise RuntimeError(callback.error)
    if not callback.completed.is_set():
        raise RuntimeError("识别连接结束但未收到任务完成事件，结果可能不完整")
    if not callback.sentences:
        raise RuntimeError("模型未返回最终文字，请检查音频内容和模型配置")
    print("\n===== 最终识别全文 =====")
    print("\n".join(callback.sentences[key] for key in sorted(callback.sentences)))
    print(f"\n总耗时（含实时发送）：{time.monotonic() - start:.2f}s")
    print(f"requestId: {recognition.get_last_request_id()}")
    print(
        f"首包延迟：{recognition.get_first_package_delay()} ms；尾包延迟：{recognition.get_last_package_delay()} ms"
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "audio", nargs="?", type=Path, default=HERE / "20261204_185839.m4a"
    )
    parser.add_argument(
        "--env-file", type=Path, default=HERE.parents[2] / "server" / ".env"
    )
    parser.add_argument("--ws-url", help="覆盖示例中的北京业务空间 WebSocket 地址")
    parser.add_argument(
        "--frame-kb", type=int, default=4, help="模拟微信 frameSize，单位 KB，默认 4"
    )
    parser.add_argument(
        "--seconds", type=float, help="只发送开头指定秒数，便于快速验证"
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="仅转换和检查格式，不调用模型"
    )
    args = parser.parse_args()
    if not 1 <= args.frame_kb <= 16:
        parser.error("--frame-kb 必须为 1～16")
    if args.seconds is not None and (not 0 < args.seconds < float("inf")):
        parser.error("--seconds 必须是有限正数")
    if not args.audio.is_file():
        parser.error(f"录音文件不存在：{args.audio}")
    if not args.env_file.is_file():
        parser.error(f"环境变量文件不存在：{args.env_file}")
    load_dotenv(args.env_file, override=False)
    model = os.getenv("ASR_MODEL_MAJOR", "").strip()
    key = os.getenv("ASR_API_KEY", "").strip()
    if not model or (not key and not args.dry_run):
        parser.error("请配置 ASR_MODEL_MAJOR 和 ASR_API_KEY")
    dashscope.api_key = key
    dashscope.base_websocket_api_url = (
        args.ws_url or os.getenv("ASR-WS-URL") or DEFAULT_URL
    )
    sample_rate = 8000 if "8k" in model.lower() else 16000
    with tempfile.TemporaryDirectory(prefix="store-asr-") as tmp:
        target = Path(tmp) / "audio.wav"
        convert_audio(args.audio.resolve(), target, sample_rate)
        with wave.open(str(target), "rb") as audio:
            if (
                audio.getnchannels(),
                audio.getsampwidth(),
                audio.getframerate(),
                audio.getcomptype(),
            ) != (1, 2, sample_rate, "NONE"):
                raise RuntimeError("转换结果不是要求的单声道 16 bit PCM")
            # readframes 只读取 PCM 数据，不将 WAV 文件头当音频发送。
            send_stream(audio, args, sample_rate, model)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n已中止识别。", file=sys.stderr)
        sys.exit(130)
    except Exception as exc:
        print(f"识别失败：{exc}", file=sys.stderr)
        sys.exit(1)
