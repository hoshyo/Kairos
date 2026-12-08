# Koishi 沙盒联调

Sandbox 模拟真实聊天平台。你在官方网页里切换用户、自由发送消息，后续经过 server-satori 和正式的 Kairos 主程序，使用你配置的模型、提示词、摘要和存储。沙盒命令还会启动独立回调接收服务，用于查看唤醒通知。

```text
你输入群聊消息 → Koishi Sandbox → server-satori → Kairos 正式服务
                                               ├─ 普通消息 → 观察模型 → wake / skip
                                               ├─ 直接 @ / 引用机器人 → 直接触发
                                               ├─ 历史压缩 → 摘要模型
                                               └─ 唤醒通知 → 独立回调接收终端 → 保存并返回 202
```

没有内置模拟模型、预设唤醒词或固定聊天回复。回调接收终端只确认收到通知。`[wake]` 只是普通文本。离线使用预设结果的演示仍是独立的 `npm run replay`，不能用于评估模型质量。

## 配置与启动

需要 Node.js 24。在仓库根目录执行：

```bash
npm i
npm run setup
# 在 .env 中填写 KAIROS_MODEL_API_KEY
npm run sandbox
```

初始化保留已有配置，Satori 默认令牌由 Koishi 和 Kairos 共用。按需调整 `kairos.config.json`：

- `observer`、`summarizer`：实际供应商、模型名称、`apiKeyEnv`；兼容接口还需要 `baseURL`。密钥放在根目录 `.env` 或进程环境中。示例模型名称需要换成账户可用、支持所需接口能力的模型。
- `callback`：HTTP POST 地址，沙盒默认按此地址启动本机接收服务；默认不使用鉴权令牌，配置了 `tokenEnv` 时双方共用该环境变量。
- `satori.baseURL`：本机沙盒网关地址，如 `http://127.0.0.1:5140/satori/v1`。启动器根据它监听端口并注册路径，不改写该配置。
- `satori.channels`：保留正式的白名单行为。沙盒群聊频道是 `#`，可配置 `["#"]`，或省略白名单。原平台的频道 ID 不会自动变成沙盒频道。
- `botName`、`participation`、`prompts`、`tuning` 和 `database`：都使用配置中的值。要隔离实验数据，请显式选择另一个数据库路径。

默认模板使用 OpenAI Responses 接口：观察模型为 `gpt-6-luna`，`reasoningEffort` 为 `low`；摘要模型为 `gpt-6-sol`，`reasoningEffort` 为 `medium`。两者共用 `KAIROS_MODEL_API_KEY`，API 基础地址为 `https://api.openai.com/v1`。模型 ID 和推理强度分别配置，不要把 `low` 或 `medium` 拼进模型名称。GPT-6 Luna 在开启推理时的工具调用需要 Responses 接口，因此这里使用 `openai` provider。

更换模型服务时修改 `provider`、`model`、`baseURL`，并确认其支持对应的推理强度和工具调用。`openai-compatible` 使用 Chat Completions 兼容接口；基础地址通常到 `/v1`，不要填写到 `/chat/completions`。

默认只需在云环境配置页的「环境变量 → 管理」中添加 `KAIROS_MODEL_API_KEY`，值为模型服务提供的真实 API Key；也可以在根目录 `.env` 中填写。观察与摘要使用不同密钥时，分别设置各自 `apiKeyEnv` 指定的变量。

Satori 令牌固定读取 `SATORI_TOKEN`。变量未设置或为空时，使用固定的本机联调默认值 `kairos-local-token`。启动器把同一个值传给 Koishi 和 Kairos，不生成随机令牌，不修改环境变量或配置文件，也不打印令牌。`templates/.env.example` 已包含默认值。

当前配置和模板已省略 `callback.tokenEnv`，无需设置回调令牌。默认 `callback.url` 为 `http://127.0.0.1:3000/kairos/wake`，沙盒会在启动 Kairos 前监听此端口。自动接收服务支持本机 HTTP 地址（`127.0.0.1`、`localhost` 或 `::1`）；端口被占用会明确报错，不结束已有服务。使用实际接收方或远端地址时加 `--external-callback`，此时不启动本机接收服务，也不改写回调地址。云端的「额外允许的域名」需要包含实际模型 API 和外部回调的域名。环境变量生效后重新运行启动命令。

需要另一份 Kairos 配置时，使用 `npm run sandbox -- path/to/config.json`；相对路径从仓库根目录解析。

该命令与 `npm start -- --sandbox` 等价。它加载根目录 `.env`，检查已有依赖、配置、模型／回调凭证和提示词，再读取 Satori 令牌，启动共用的 Koishi/Satori 和 `src/service.ts` 中的 `startKairos()`。普通的 `npm start` 走同一个入口，启用 `platforms` 分组；沙盒模式启用 `simulation` 分组。消息仍经过完整的 Satori HTTP/WebSocket 接口，使用正式模型、存储与通知流程。观察失败按正式流程重试，通知失败保留在 outbox 中重试。

桌面环境下，JS 启动器统一打开 `Kairos Sandbox` 和 `Kairos Callback` 两个窗口。Windows 优先选择 PowerShell 7（`pwsh`），没有安装时两个窗口都回退到系统 PowerShell；macOS 使用 Terminal；Linux 查找 GNOME Terminal、Konsole、Xfce Terminal、xterm 或系统终端。终端只负责显示，服务执行和启停仍由共用的 Node.js 代码管理。原命令保持运行，按 Ctrl+C 或关闭服务窗口会一同停止。服务器、SSH、CI 或没有可用桌面终端时自动使用当前终端；`--stdio` 可显式选择这种方式，旧的 `--callback-stdio` 仍兼容。

按 Ctrl+C 会关闭本次启动的 Kairos、Koishi 和回调接收服务；主进程异常退出也会释放回调端口。关闭回调终端会停止这次沙盒，避免留下持续投递失败的实例。此命令已包含 Kairos，不要再对同一数据库运行 `npm run dev` 或 `npm start`。换回真实平台时，停止沙盒，在共用网页管理中安装适配器并配置到 `platforms` 分组，调整实际频道白名单和回调接收方，再运行 `npm start`。普通模式不会启动这个调试接收服务。已有独立 Koishi 则使用 `npm run observer` 连接。

`npm run setup` 从 `templates/` 中的模板创建根目录的 `koishi.config.json`，插件配置和插件市场也使用这一份本地配置及根目录依赖。可以通过 `npm run sandbox -- --koishi path/to/koishi.config.json` 指定另一份插件配置；它仍从根目录解析和安装插件。已有配置不会被模板覆盖，启动不会触发依赖安装。

## 访问网页

使用示例配置时，网页端口是 **5140**。在运行服务的机器上打开 `http://127.0.0.1:5140/sandbox`。云端的 localhost 不对应你电脑上的 localhost；从自己的电脑访问，需要环境实际提供以下入口之一：

- **HTTP Previews**：添加对应端口并应用到当前会话，使用环境返回的私有预览链接。
- **SSH 端口转发**：建立连接后，将本机端口映射到云端服务端口，再通过本机浏览器访问。
- **桌面 / Desktop**：在可用的云端桌面浏览器里打开上述地址。

部分客户端没有这些入口。“公网访问”控制云端向外访问网站，开启它不会建立网页预览或端口转发。云端访问模型 API 和回调域名时，也需允许对应的出站连接。

## 自由试聊与查看结果

在「沙盒」页面添加 Alice、Bob 等用户，切换到「群聊模式」，用左侧用户列表切换发言者。直接发送你想测试的自然对话，不需要加任何标记。

标题为 `Kairos Callback` 的终端显示每次请求的时间、方法（如 `POST`）、路径、Content-Type 和正文。请求记录追加到数据库同目录的 `sandbox-callbacks.jsonl`，默认在已被 Git 忽略的 `data/` 中；不会打印鉴权请求头。符合配置路径和鉴权的 POST 在记录写入后返回 `202`，主终端的通知列随后显示“已送达”。需要在当前终端显示所有输出时使用 `npm run sandbox -- --stdio`。已有接收方使用 `npm run sandbox -- --external-callback`。

终端只用时间、发送者、内容、判定、通知这五列显示消息，按行持续追加，没有条数限制。启动时显示已有记录一次，之后只追加新消息或状态有实质变化的那一条，不重刷整表。首次判断或投递失败会显示“等待重试”，之后重试次数增加不再输出，成功后追加新状态。消息内容中的换行以 `\n` 显示，便于逐行查看。

监看只读本次配置中的数据库，随沙盒退出关闭，重载时重新启动。普通消息按批判断，`wake` 不代表其中某一句是唯一触发原因。沙盒将消息判定和通知事件合并为上述五列；服务和连接异常仍保留日志，普通启动模式仍输出完整的 JSON 事件。

- 普通消息的结果看“判定”列的 `wake` 或 `skip`。模型会依据当前提示词和上下文判断，没有预定答案。
- 模型异常显示“判断失败，等待重试”；不会被伪装成 `wake` 或 `skip`。
- 通知是否被接收看“通知”列的“已送达”；“投递失败，等待重试”表示尚未得到接收方确认。
- 摘要模型在正式的历史压缩条件满足时调用，不会为每条消息生成摘要。
- 沙盒里输入 `@bot 你好`（也支持 `@bot你好`）会生成指向当前沙盒机器人账号的真实提及，直接触发通知，不经过观察模型。`@bot123`、`@bot-helper` 和邮箱中的文本不会被当作这个简写。

**Kairos 是观察与通知服务，不生成聊天回复。** 独立运行的回调接收方或主 Agent 使用相同的 Satori 地址和令牌读取群聊，通过 `message.create` 发出实际回复。HTTP 请求携带 `Authorization: Bearer <token>`，WebSocket 在 Identify 消息中携带 token；采用默认值时令牌为 `kairos-local-token`。没有接收方回复时，网页里不会出现自动回执。Sandbox 的消息历史依赖网页会话，调试期间保持页面打开。不要把观察模型的 `wake` 误认为主 Agent 已完成处理。

收到真正的机器人回复后，可以右键选择「引用回复」测试直接触发。引用或转发原文里的 `@bot` 不会变成本次发言的新提及。Sandbox 文本框会转义标签，手动输入 `<at id="koishi"/>` 或 `@koishi` 仍只是普通文本；请用约定的 `@bot` 简写。

真实平台不做这个文本简写转换。平台适配器将原生 @ 转为 Satori 的 `<at id="账号ID"/>`；Kairos 从事件的 `login.user.id` 取得当前机器人账号 ID，与提及 ID 比较，相等才直接触发。机器人昵称、群名片以及配置里的 `botName` 都不是这个比较依据。@ 其他人、@ 全体成员、引用原文里的 @，或仅输入看起来像 @ 的普通文字，都不会被当作直接 @ 自己；普通消息仍可由观察模型判为 `wake`。

## 文件与兼容处理

- `scripts/start.mjs`：统一命令入口，检查依赖，管理工作进程、退出与重载。
- `tools/runtime/terminal.mjs`、`desktop.mjs`、`terminal-worker.mjs`：Windows、macOS、Linux 共用的终端选择与双窗口入口。
- `tools/runtime/managed-process.mjs`：通过本机控制连接管理窗口中的 Node.js 进程，传递配置并处理退出。
- `tools/runtime/worker.mjs`：读取配置、输出启动信息并处理退出信号。
- `tools/runtime/config.mjs`：复用正式配置校验，检查模型／回调凭证，读取 Satori 令牌。
- `tools/runtime/runtime.mjs`：启动共用网关与 Kairos 服务，协调资源关闭。
- `tools/runtime/gateway.mjs`：使用 Koishi Loader 加载本地插件配置，支持网页编辑与插件市场。
- `tools/runtime/sandbox-compatibility.mjs`：仅在沙盒模式处理 `@bot` 提及简写、引用和出站事件差异。
- `tools/runtime/observations.mjs`：沙盒自动启用的只读消息判定监看；也可用 `node scripts/show-observations.mjs --watch` 单独查看。
- `tools/runtime/callback.mjs`、`callback-worker.mjs`、`callback-server.mjs`：回调接收窗口、独立进程及 HTTP 请求记录，随沙盒启动、重载和退出。
- `test/runtime/`：统一运行入口与协议回归测试；可控模型响应仅用于自动化测试。

所有依赖在项目根目录统一声明和锁定，包括 Koishi 4.18.11、Sandbox 3.4.2、server-satori 2.9.1，不再有沙盒专属的 `package.json`、锁文件或安装命令。入口在沙盒发言中把 `@bot` 转成包含实际机器人账号 ID 的提及元素。Sandbox 在赋消息正文时会清空引用字段，因此入口保留原引用 ID；它也不广播自己发出的消息，因此接收方通过 `message.create` 成功发送后，入口使用平台返回的消息 ID 和内容补发 Satori 事件。转换后的消息仍走共用的提及、引用和模型判定流程，没有生成聊天回复。

```bash
npm run runtime:test
# npm run sandbox:test 保留为兼容别名；npm run check 已包含这些测试
```

测试验证配置透传、真实 Koishi/Satori 接口、调用配置中的模型 HTTP 地址、通知投递、引用与机器人背景、缺少凭证和模型故障。测试通过不代表真实模型的语义效果已验证。
