# Koishi 沙盒联调

Sandbox 只替代真实聊天平台。你在官方网页里切换用户、自由发送消息，后续经过 server-satori 和正式的 Kairos 主程序，使用你配置的模型、提示词、摘要、存储和通知接收方。

```text
你输入群聊消息 → Koishi Sandbox → server-satori → Kairos 正式服务
                                               ├─ 普通消息 → 观察模型 → wake / skip
                                               ├─ 直接 @ / 引用机器人 → 直接触发
                                               ├─ 历史压缩 → 摘要模型
                                               └─ 唤醒通知 → 配置中的回调接收方
```

没有内置模拟模型、预设唤醒词或固定回执。`[wake]` 只是普通文本。离线使用预设结果的演示仍是独立的 `npm run replay`，不能用于评估模型质量。

## 配置与启动

需要 Node.js 24。在仓库根目录执行：

```bash
npm ci
npm run sandbox:install
cp kairos.config.example.json kairos.config.json
cp .env.example .env
```

如果已有配置和 `.env`，直接编辑现有文件，不必复制。启动前填写：

- `observer`、`summarizer`：实际供应商、模型名称、`apiKeyEnv`；兼容接口还需要 `baseURL`。密钥放在根目录 `.env` 或进程环境中。示例模型名称需要换成账户可用、支持所需接口能力的模型。
- `callback`：实际接收方的 HTTP POST 地址，默认不使用鉴权令牌。接收方可靠保存通知后返回 2xx。
- `satori.baseURL`：本机沙盒网关地址，如 `http://127.0.0.1:5140/satori/v1`。启动器根据它监听端口并注册路径，不改写该配置。
- `satori.channels`：保留正式的白名单行为。沙盒群聊频道是 `#`，可配置 `["#"]`，或省略白名单。原平台的频道 ID 不会自动变成沙盒频道。
- `botName`、`participation`、`prompts`、`tuning` 和 `database`：都使用配置中的值。要隔离实验数据，请显式选择另一个数据库路径。

默认模板使用 OpenAI Responses 接口：观察模型为 `gpt-6-luna`，`reasoningEffort` 为 `low`；摘要模型为 `gpt-6-sol`，`reasoningEffort` 为 `medium`。两者共用 `KAIROS_MODEL_API_KEY`，API 基础地址为 `https://api.openai.com/v1`。模型 ID 和推理强度分别配置，不要把 `low` 或 `medium` 拼进模型名称。GPT-6 Luna 在开启推理时的工具调用需要 Responses 接口，因此这里使用 `openai` provider。

更换模型服务时修改 `provider`、`model`、`baseURL`，并确认其支持对应的推理强度和工具调用。`openai-compatible` 使用 Chat Completions 兼容接口；基础地址通常到 `/v1`，不要填写到 `/chat/completions`。

默认只需在云环境配置页的「环境变量 → 管理」中添加 `KAIROS_MODEL_API_KEY`，值为模型服务提供的真实 API Key；也可以在根目录 `.env` 中填写。观察与摘要使用不同密钥时，分别设置各自 `apiKeyEnv` 指定的变量。

Satori 令牌固定读取 `SATORI_TOKEN`。变量未设置或为空时，使用固定的本机联调默认值 `kairos-local-token`。启动器把同一个值传给 Koishi 和 Kairos，不生成随机令牌，不修改环境变量或配置文件，也不打印令牌。根目录 `.env.example` 已包含默认值。

当前配置和模板已省略 `callback.tokenEnv`，无需设置回调令牌。`callback.url` 必须指向实际接收方；模板中的 `http://127.0.0.1:3000/kairos/wake` 仅在接收方确实运行于同一台机器的该地址时可用。云端的「额外允许的域名」需要包含实际模型 API 和外部回调的域名。环境变量生效后重新运行启动命令。

然后运行：

```bash
npm run sandbox
# 或指定另一份正式格式的配置；相对路径从仓库根目录解析
npm run sandbox -- path/to/config.json
```

该命令加载根目录 `.env`，先检查配置、模型／回调凭证和提示词，再读取 Satori 令牌，启动本地 Koishi/Satori 和 `src/service.ts` 中的 `startKairos()`。正式命令也调用这个共用服务函数，但只连接独立运行的 Koishi。消息仍经过完整的 Satori HTTP/WebSocket 接口，使用正式模型、存储与通知流程。观察失败按正式流程重试，通知失败保留在 outbox 中重试。

按 Ctrl+C 会关闭本次启动的 Kairos 和 Koishi。此命令已包含 Kairos，不要再对同一数据库运行 `npm run dev` 或 `npm start`。换回真实平台时，独立启动 Koishi，在它的 `server-satori.token` 中配置相同令牌，更新 Kairos 的 Satori 地址，再运行正式启动命令即可。

## 访问网页

使用示例配置时，网页端口是 **5140**。在运行服务的机器上打开 `http://127.0.0.1:5140/sandbox`。云端的 localhost 不对应你电脑上的 localhost；从自己的电脑访问，需要环境实际提供以下入口之一：

- **HTTP Previews**：添加对应端口并应用到当前会话，使用环境返回的私有预览链接。
- **SSH 端口转发**：建立连接后，将本机端口映射到云端服务端口，再通过本机浏览器访问。
- **桌面 / Desktop**：在可用的云端桌面浏览器里打开上述地址。

部分客户端没有这些入口。“公网访问”控制云端向外访问网站，开启它不会建立网页预览或端口转发。云端访问模型 API 和回调域名时，也需允许对应的出站连接。

## 自由试聊与查看结果

在「沙盒」页面添加 Alice、Bob 等用户，切换到「群聊模式」，用左侧用户列表切换发言者。直接发送你想测试的自然对话，不需要加任何标记。

- 普通消息的结果看 Kairos 日志中的 `observation.completed` 和 `action`。模型会依据当前提示词和上下文判断，没有预定答案。
- 模型异常看 `observation.retry`；不会被伪装成 `wake` 或 `skip`。
- 通知是否被接收看 `notification.accepted`；`notification.retry` 表示接收方尚未确认。
- 摘要模型在正式的历史压缩条件满足时调用，不会为每条消息生成摘要。
- 直接 @ 或引用机器人仍按正式设计直接触发通知，不经过观察模型。

**Kairos 是观察与通知服务，不生成聊天回复。** 独立运行的回调接收方或主 Agent 使用相同的 Satori 地址和令牌读取群聊，通过 `message.create` 发出实际回复。HTTP 请求携带 `Authorization: Bearer <token>`，WebSocket 在 Identify 消息中携带 token；采用默认值时令牌为 `kairos-local-token`。没有接收方回复时，网页里不会出现自动回执。Sandbox 的消息历史依赖网页会话，调试期间保持页面打开。不要把观察模型的 `wake` 误认为主 Agent 已完成处理。

收到真正的机器人回复后，可以右键选择「引用回复」测试直接触发。Sandbox 文本框会转义标签，手动输入 `<at id="koishi"/>` 或 `@koishi` 只是普通文本，不能代替平台结构化的 @ 事件。

## 文件与兼容处理

- `start.mjs`：命令入口，读取配置、输出启动信息并处理退出信号。
- `config.mjs`：复用正式配置校验，检查模型／回调凭证，读取 Satori 环境变量或默认值。
- `runtime.mjs`：启动沙盒网关与正式 Kairos 服务，协调资源关闭。
- `koishi.mjs`：加载官方 Koishi、Console、内存数据库、Sandbox 和 Satori 插件。
- `compatibility.mjs`：处理固定版本 Sandbox 的引用和出站事件差异。
- `test/`：入口与协议回归测试；其中的可控 HTTP 响应仅用于自动化测试。

沙盒依赖在此目录单独安装和锁定：Koishi 4.18.11、Sandbox 3.4.2、server-satori 2.9.1。正式 Kairos 不依赖 Koishi 包。Sandbox 在赋消息正文时会清空引用字段，因此入口保留原引用 ID；它也不广播自己发出的消息，因此接收方通过 `message.create` 成功发送后，入口使用平台返回的消息 ID 和内容补发 Satori 事件。这些处理只补齐平台消息，没有生成回复或改变 Kairos 判断。

```bash
npm run sandbox:test
```

测试验证配置透传、真实 Koishi/Satori 接口、调用配置中的模型 HTTP 地址、通知投递、引用与机器人背景、缺少凭证和模型故障。测试通过不代表真实模型的语义效果已验证。
