# Kairos

Kairos 是一个面向聊天机器人的群聊观察服务。它持续接收消息，结合上下文判断什么时候需要机器人介入，再通知接入的 AI 助手处理。

## 怎么运行

```mermaid
flowchart TD
    Chat["聊天平台 / 网页沙盒"] --> Gateway["Koishi / Satori：统一接入"]
    Gateway --> Kairos["Kairos：接收消息、准备上下文"]
    Kairos <--> Store[("SQLite：消息、摘要、处理进度")]
    Kairos -->|普通消息合批| Observer["观察模型"]
    Observer -->|skip：等待新消息| Kairos
    Kairos -->|@ 或引用机器人| Callback["HTTP 回调通知"]
    Observer -->|wake| Callback
    Store -->|可压缩的旧历史| Summarizer["摘要模型"]
    Summarizer -->|更新摘要| Store
    Callback --> Agent["接入方 Agent：读取会话、决定如何处理"]
    Agent -->|通过 Satori 读消息、发回复| Gateway
```

1. **接收消息**：Koishi 连接聊天平台或沙盒，通过 Satori 把消息送给 Kairos，按群保存到本地 SQLite。
2. **判断是否关注**：@ 或引用机器人会直接触发；普通消息先合批，再结合摘要和近期原话交给观察模型。`wake` 表示通知接入方，`skip` 表示继续观察。
3. **通知接入方**：Kairos 向配置的 HTTP 地址发送通知，接入方 Agent 自行读取会话、执行任务或回复。沙盒自带的回调接收器只展示通知，方便检查触发效果。

## 模型如何理解上下文

**不同批次的判断会独立请求模型，Kairos 不复用模型端的长期会话。** 历史由 Kairos 按群保存在本地，每批判断都会重新携带「固定规则 + 旧摘要 + 近期原话 + 本轮新消息」，因此仍能理解前后文。

需要补查历史或引用时，模型可以调用只读工具，再由程序把工具调用和结果一起放进下一次请求；每次观察尝试最多调用模型两次。失败重试沿用该批冻结的上下文和已保存的工具结果，不混入后来收到的新消息。

## 什么时候压缩历史

压缩是把「旧摘要 + 一段旧消息」交给摘要模型，生成新的背景摘要，减少后续请求的长度。默认有两个触发条件：

- **请求前压缩**：完整输入的估算大小达到 `4900` 时，尝试压缩旧历史，目标降到 `3000` 左右。
- **后台压缩**：当前没有到期的观察任务，距离上次摘要尝试至少 `20 秒`，且可压缩旧历史累计达到 `2000` 时，也会生成摘要。

上述大小是内部预算，默认按 UTF-8 字节保守估算，不等同于供应商计费 token；可在 `kairos.config.json` 的 `tuning` 中调整阈值。只压缩连续、已处理的旧历史，保留近期原话、最近一条机器人发言和必要引用；更早已保存的机器人回复也可以进入摘要。原始消息仍保留在 SQLite 中。

## 请求内容示例

观察请求包含固定提示词、机器人身份与接话策略、一条 `user` 消息，以及历史读取工具和输出格式约束。下面是 `user` 消息内容的精简示例；发送时会序列化为 JSON 字符串，具体 HTTP 字段由模型供应商适配：

```json
{
  "summary": "u1 正在请机器人安排周末活动。",
  "recent": [{ "number": 1, "author": "bot", "text": "周末可以去公园。", "status": "background" }],
  "new": [{ "number": 2, "author": "u1", "text": "那下雨呢？" }]
}
```

`summary` 是较早历史的摘要，`recent` 是近期原话，`new` 是本批待判断消息；`bot` 代表机器人，`u1` 等是群成员的稳定别名。观察模型最终返回 `{"action":"wake"}` 或 `{"action":"skip"}`。摘要模型则独立接收 `old_summary` 和 `history_segment`，返回新的摘要文本。

直接触发或判断为 `wake` 后，Kairos 向 `callback.url` 发送 HTTP POST，正文如下。接收方按 `delivery_id` 去重，可靠保存后返回 2xx；投递失败会重发同一条通知。

```json
{
  "delivery_id": "notification-1",
  "conversation_id": "gateway/platform/bot/channel",
  "observation_window_end_message_id": "message-2"
}
```

## 快速开始

需要 Node.js 24。在项目根目录依次执行：

```bash
npm i
npm run setup
# 在 .env 中填写 KAIROS_MODEL_API_KEY 后启动
npm start
```

想先模拟群聊，将最后一条命令换成 `npm run sandbox`，启动后打开 [网页控制台](http://127.0.0.1:5140/)。

详细说明：[使用与配置](docs/usage.md) · [沙盒联调](docs/sandbox.md) · [设计文档](docs/design-v2.8.md)。
