# Kairos

Kairos 持续观察群聊，识别需要机器人关注的新内容，再通知接入方查看这个会话。直接 @、引用机器人立即触发；普通消息合批后由模型判断 `wake` 或 `skip`。主 Agent 自行读取群消息、决定怎样处理。

实现依据：[Kairos 设计 v2.8](docs/design-v2.8.md)。这是单实例服务，使用 Node.js 24、TypeScript、AI SDK 7 和 SQLite。开发时特别保留了重试的原始上下文、消息与恢复进度的保存顺序，以及结果与通知的事务边界。

## 本地运行

需要 Node.js 24。在项目根目录执行：

```bash
npm i
npm run setup
# 在 .env 中填写 KAIROS_MODEL_API_KEY
npm start
```

`setup` 从 `templates/` 复制模板，在根目录创建 `.env`、`kairos.config.json` 和 `koishi.config.json`；重复执行不会覆盖已有文件。Satori 令牌使用默认值，由 Koishi 和 Kairos 共用。所有模式共用根目录依赖；已有依赖可省略安装，启动不会自动安装。

`npm start` 同时启动 Kairos 和 Koishi，控制台为 `http://127.0.0.1:5140/`。要模拟聊天，将最后一步换成 `npm run sandbox`；连接已有独立网关用 `npm run observer`。按 Ctrl+C 停止。

模型、回调和平台的详细配置：

1. **聊天接入**：共用网关的监听端口和 Satori 路径来自 `satori.baseURL`，例如 `http://127.0.0.1:5140/satori/v1`。先用沙盒，或安装并配置实际平台的适配器。`satori.channels` 是频道 ID 白名单，省略时接收所有可见频道；真实适配器需具备接收普通群消息的权限。连接已有远端网关时使用 `npm run observer`，该模式不启动或关闭 Koishi。
2. **观察和摘要模型**：分别配置 `observer` 与 `summarizer`。支持 `openai`、`anthropic` 和 `openai-compatible`；兼容服务必须提供 `baseURL`。可选 `reasoningEffort` 设置推理强度，省略时使用供应商默认值。示例均使用 OpenAI Responses 接口：观察为 `gpt-6-luna`、`low`，摘要为 `gpt-6-sol`、`medium`。GPT-6 Luna 在开启推理时需要 Responses 接口才能使用工具。供应商统一接口不保证每个模型都支持所需能力。
3. **回调接收方**：提供 HTTP POST 接口，将通知可靠保存后返回 2xx。接收方还需有独立的群消息来源；Kairos 不提供主 Agent 的消息缓存。

在受限网络环境中，上述实际服务域名也需要可访问。自动化测试使用可控的测试接口响应；真实模型的判断质量需要接入自己的模型账户验证。

Satori 令牌固定从 `SATORI_TOKEN` 环境变量读取；未设置或为空时，使用固定的本机联调默认值 `kairos-local-token`。统一入口把同一个值交给 Koishi 和 Kairos，不写入插件配置。独立 Koishi 的 `server-satori.token` 和主 Agent 也应使用相同的值；重启不会自动更换令牌。

同机的独立主 Agent 可连接相同的 `satori.baseURL`：HTTP 请求携带 `Authorization: Bearer <token>`，WebSocket 连接在 Identify 消息中携带 token。回调默认不使用令牌，只有接收方要求时才配置可选的 `callback.tokenEnv`。

## 安装与配置平台插件

使用示例地址时，打开 `http://127.0.0.1:5140/` 即可使用网页「插件市场」和「插件配置」。`npm run setup` 从模板创建本地 `koishi.config.json`；网页修改会保存并重载对应插件。也可以手工编辑，或用 `npm start -- --koishi path/to/koishi.config.json` 指定另一份插件配置。

选定平台后，在网页市场主动安装适配器，或在根目录执行：

```bash
npm install <平台适配器包名>
```

安装好的适配器在「插件配置」的 `platforms` 分组中添加、填写平台凭证并启用；手工配置时对应 `plugins["group:platforms"]`。该分组只在普通模式加载。沙盒模式只加载 `simulation` 分组；HTTP、Satori、控制台等根级组件在两种模式共用。需要两种模式都启用的插件可放在根级。

插件市场也使用根目录的依赖文件，只有主动安装或更新插件才执行 npm 安装。市场搜索默认使用 [Koishi 官方索引](https://koishi.chat/zh-CN/plugins/console/market)，下载源跟随本机 npm 配置。已通过其他方式安装的插件可直接配置启用，不需要补跑批量安装命令。

`koishi.config.json`、`kairos.config.json`、`.env` 和 `data/` 已忽略，不会随普通 Git 提交加入仓库。Kairos 数据仍保存在 `database` 指定的 SQLite 文件中；两种模式不会自动切换数据库，要隔离试聊记录请指定另一份 Kairos 配置。

## 用 Koishi 沙盒模拟群聊

Koishi 官方的 [Sandbox](https://koishi.chat/zh-CN/manual/usage/adapter#在沙盒中模拟对话) 提供网页聊天界面。在控制台启用 `sandbox` 后，可以添加多个虚拟用户，切换到「群聊模式」，轮流扮演不同成员发送消息，无需真实平台账号。

Sandbox 模拟聊天平台，模型和 Kairos 仍使用共用的运行依赖。先按上面的步骤准备 `kairos.config.json` 和 `.env`，填写模型密钥，再启动：

```bash
npm run sandbox
```

沙盒启动后会打开同一种终端的两个窗口：`Kairos Sandbox` 显示时间、发送者、内容、判定和通知状态；`Kairos Callback` 显示回调请求。消息已有记录只在启动时显示一次，之后仅追加新消息或状态有变化的那一条；没有 20 条限制，不重刷整表，重复重试也不刷屏。普通消息的 `wake` 是整批判断，直接触发则对应具体消息。

沙盒中输入 `@bot 你好` 就是直接 @ 当前机器人，不经过观察模型判断。这个输入简写只在沙盒生效；真实平台通过平台自己的 @ 操作选中机器人，程序会把提及的账号 ID 与当前登录机器人的 ID 比较，昵称和 `botName` 不参与身份匹配。

双窗口由共用的 JS 启动器管理：Windows 优先使用 PowerShell 7，macOS 使用 Terminal，Linux 使用已安装的桌面终端；两个窗口共用同一次选择。回调服务按 `callback.url` 监听本机端口和路径，显示请求方法、路径和正文，保存到数据库同目录的 `sandbox-callbacks.jsonl`（默认在 `data/`）后返回 `202`。退出时两项服务一起关闭；接收服务只记录通知，不生成聊天回复。已有实际接收方时使用 `npm run sandbox -- --external-callback`。服务器、SSH、CI 或未找到桌面终端时自动在当前终端运行，也可显式使用 `npm run sandbox -- --stdio`。

入口原样读取正式配置，不替换模型、提示词、摘要、数据库、频道白名单或回调。Sandbox 读取相同的 Satori 环境变量或默认值，同时交给本地 Koishi 和 Kairos。Koishi 的监听端口和 Satori 路径来自 `satori.baseURL`，示例为 `http://127.0.0.1:5140/satori/v1`，对应网页 `http://127.0.0.1:5140/sandbox`。已有其他配置时可用 `npm run sandbox -- path/to/config.json` 指定。

你可以自由发送群聊消息，普通消息交给配置的模型判断。这里没有 `[wake]` 开关、模拟模型或自动聊天回复；缺少配置或密钥会报错。Kairos 只通知接收方，实际聊天回复由主 Agent 通过 Satori 发送。操作步骤、云端访问方式和沙盒兼容处理见 [沙盒联调说明](docs/sandbox.md)。

沙盒群聊频道 ID 为 `#`，需要时调整白名单。切换回真实平台时，停止沙盒，配置 `platforms` 分组和实际频道白名单，执行 `npm start` 即可。两种模式共用根目录依赖，不存在沙盒专属安装步骤。

无需模型密钥的离线演示仍可执行 `npm run replay`。它重放“周末去公园”场景，使用预设模型结果验证合批、直接触发和通知边界，不能证明真实模型的漏接率或准确率。

## 项目提交身份

项目约定作者和提交者均使用 `UR <58138234+hoshyo@users.noreply.github.com>`。`npm ci` / `npm install` 会通过 `prepare` 自动安装 `.githooks/`，将身份写入仓库本地配置；更换环境后也可以执行 `npm run hooks:install` 恢复。该操作不会改动全局 Git 配置或已有提交。

`pre-commit` 会检查实际作者、提交者并修复本地配置；`prepare-commit-msg` 同样检查，覆盖跳过 `pre-commit` 的提交路径。Git 在 hook 前已读取本次身份，因此遇到错误身份会中止这次提交，修复后重新提交即可。环境变量、`git -c`、`--author` 等显式覆盖需要移除；`--amend` 若沿用了错误的旧作者，需要显式加 `--reset-author`。

这些 hooks 需要 Git 正常加载；如果禁用安装脚本或覆盖 `core.hooksPath`，先重新安装项目 hooks。已有其他 `core.hooksPath` 时安装器会提示整合，不直接覆盖。GitHub 推送认证仍由 Git 凭证配置决定。

## 回调契约

```json
{
  "delivery_id": "stable-notification-id",
  "conversation_id": "gateway/qq/bot-account/channel",
  "observation_window_end_message_id": "last-observed-message-id"
}
```

正文只包含这三个字段。`delivery_id` 用于重复投递去重；接收方先可靠保存，再返回 202 或其他 2xx。超时、断线、非 2xx 都会重发同一条通知，不重新判断语义，也不更换任何字段。可选鉴权令牌放在 `Authorization: Bearer ...` 请求头。

`observation_window_end_message_id` 表示本批实际观察到的末条消息。它不指定回复对象，不限定接入方读取范围，也不代表此前所有消息已处理。真实消息 ID 不一定可比较大小。

嵌入已有 Node.js 程序时，可以使用 `src/index.ts` 导出的 `Kairos`，传入 `onTrigger(notification, signal)` 函数。成功返回表示可靠受理；仍需按 `delivery_id` 去重。`examples/replay.ts` 展示了构造引擎、传入统一消息和关闭资源的方式；生产环境使用 `AIObserver`、`AISummarizer` 和持久化数据库。

平台不推送机器人自身回复时，发送程序应在发送成功后调用 `receive()`，提供真实消息 ID、正文、引用和机器人作者。历史补齐使用 `background_only: true`；它优先于 `force_trigger`。这些标记只能由可信接入代码设置。

## 代码怎么读

| 路径                       | 主要职责                                               |
| -------------------------- | ------------------------------------------------------ |
| `scripts/start.mjs`        | 统一启动入口，检查已有依赖，监督运行进程与重载         |
| `tools/runtime/`           | 配置校验、Koishi 插件加载、模式切换和资源关闭          |
| `src/service.ts`           | 所有接入方式共用的 Kairos 服务组装、启动和关闭         |
| `src/engine.ts`            | 接收消息，协调普通观察与独立通知流程                   |
| `src/satori/normalize.ts`  | 平台事件转为统一消息，解析真实提及、引用、附件         |
| `src/satori/client.ts`     | WebSocket 鉴权、心跳、串行保存、恢复序号与重连         |
| `src/satori/references.ts` | 异步补查引用作者与原文，不阻塞直接 @                   |
| `src/scheduling.ts`        | 按群计算热度、合并窗口与积压批次时机                   |
| `src/context/`             | 消息视图、输入预算、分段摘要、受批次边界限制的历史读取 |
| `src/model/`               | AI SDK Provider、两步观察循环、严格输出与独立摘要      |
| `src/storage/`             | SQLite 表结构、消息、批次、摘要与事务                  |
| `src/notifications.ts`     | HTTP / 函数回调、确认、超时与原通知重试                |
| `prompts/`                 | 观察和摘要提示词；启动加载，修改后重启生效             |

建议先读 `receive → tick → run`，再根据关注点进入对应模块。容易造成漏消息或误判的地方有注释说明约束；调度、模型和存储不依赖接入方任务状态。

## 持久化与上下文

- 接收消息、分段和接收恢复序号在一个 SQLite 事务中保存。普通模型调用不会阻塞消息接收。
- 普通批次在输入预算检查后冻结，保存末条 ID、实际输入和已取得的工具结果。重试只使用这份副本；后来产生的摘要或发言不会被插入旧批次。
- `wake` 结果与通知一起提交；直接触发标记与通知一起提交。回调在提交成功后执行。
- 长消息保留完整原文和按 Unicode 码点计数的分段范围；附件保存引用。不会只截取首尾后标记整条已完成。
- 摘要按连续、已完成的旧历史推进。已保存的纯背景和机器人自身消息也可以摘要，未完成的普通消息不会提前摘要。近期原话、机器人最近发言和必要引用保留。
- 历史工具只能读取同一会话、截至冻结窗口的资料。取不到或超出单次读取预算时明确返回缺口。一次判断最多两次模型调用，默认十秒；失败继续待处理，不当作 `skip`。
- SQLite 使用 WAL 和 FULL 同步。只运行一个 Kairos 实例连接同一数据库；停止服务后可以复制数据库文件备份。

本版本保留原始消息和审计记录，不自动清理历史。磁盘容量、保留时长以及后续清理策略需要结合部署规模配置；这项实施选择在设计中也尚未确定。

## 参数与验证范围

`tuning` 中可以覆盖默认窗口以外的运行参数，包括每批消息数、输入/摘要预算、超时、重试、并发和积压告警阈值，字段见 `src/config.ts`。默认热度时间表见 `src/scheduling.ts`；默认调度、十秒判断预算和 token 阈值都需要用真实回放校准。

默认未知模型采用 UTF-8 字节计数，较保守；确定模型分词器后可选 `o200k_base` 或 `cl100k_base`。有界分段计数和协议预留会增加安全余量，因此这里的预算统计不是账单 token。整包检查包括固定指令、群聊资料、工具定义、输出约束和工具结果，观察与摘要均受输入硬上限约束。

```bash
npm run check         # 类型检查、全部行为测试（含网关与沙盒）、构建
npm run format:check  # 格式检查
npm run replay        # 离线连续群聊回放
npm run runtime:test  # 单独检查统一启动、网页配置、市场与沙盒链路
```

测试覆盖合批与热态、模型期间继续收消息、旧批次重试、长消息、摘要失败、SQLite 保存中断、重启恢复、晚确认引用、AI SDK 工具接续与严格输出，以及真实本地 WebSocket / HTTP 连接的重连与重试。模型质量、真实平台权限、供应商结构化输出兼容性和线上延迟仍需实际接入后测量。

运行入口测试还覆盖缺少依赖时不安装、手工安装依赖可直接使用、普通与沙盒模式切换、网页市场索引与插件配置保存，以及 Windows 上的关闭与重载。CI 在 Windows 和 Ubuntu 各执行一次根目录 `npm ci` 后运行全部检查。

服务事件日志按 JSON 输出，分别记录合批等待、准备、观察、摘要与回调受理耗时；不输出群聊正文或密钥。沙盒模式另有只读判定表，会显示消息原文。`satori.history_gap` 表示观察到序号跳跃或回退，不能据此声称历史已经补齐。
