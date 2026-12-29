# 巡店 V2 消费锁

隔离联调版本 3.0.0-draft.3。生成和升级步骤见 [IAM 子集说明](../../../../iam-center/docs/platform-v2/contracts/README.md)。开发期与现行 2.1.0 消费子集分开，尚未切换鉴权或登录。

- publisher.json 只用于目录发布，运行时禁止使用发布证书。internal.json 为运行、后台及同步共同使用的 12 个操作清单，每种身份仍须单独限制操作。
- me.json 仅含本人 5 个操作。Cookie 写入还要核对 Origin 与 CSRF。业务请求仅按当前身份和视角授权。
- errors.json 匹配 V2 Error.code 的 HTTP 状态，OAuth 沿用原协议。400 修正输入，401 停止操作并主动重登，403 拒绝，404 不披露其他租户，409 重读并丢弃旧结果。429 和 503 按 Retry-After 或 retry_after 等待，禁止推断离企。500 按 request_id 查明结果再决定是否重试。判定接口的 HTTP 200 仍可能返回拒绝，不能仅凭状态码放行。
