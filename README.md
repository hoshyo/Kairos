# Kairos

Kairos 持续观察群聊，识别需要机器人关注的新内容，再通知接入方查看这个会话。直接 @、引用机器人立即触发；普通消息合批后由模型判断 `wake` 或 `skip`。主 Agent 自行读取群消息、决定怎样处理。

实现依据：[Kairos 设计 v2.8](docs/design-v2.8.md)。这是单实例服务，使用 Node.js 24、TypeScript、AI SDK 7 和 SQLite。开发时特别保留了重试的原始上下文、消息与恢复进度的保存顺序，以及结果与通知的事务边界。

## 本地运行

```bash
npm ci
npm run check
npm run replay
```

`replay` 不需要模型密钥，也不连接聊天平台。它重放设计文档中的“周末去公园”场景，使用明确标注的预设模型结果验证合批、直接触发和通知边界。它不能证明真实模型的漏接率或准确率。

连接真实服务前，准备配置：

```bash
cp kairos.config.example.json kairos.config.json
cp .env.example .env
npm run build
npm start
```

配置中的模型名称只是示例，请选择账户可用、同时支持工具调用与结构化输出的模型。`.env` 中填写自己的密钥；凭证不会进入提示词。配置文件中的 `apiKeyEnv`、`tokenEnv` 是环境变量名称。如果网关或回调无需鉴权，删除相应 `tokenEnv` 配置即可。也可用 `npm start -- /absolute/path/to/config.json` 指定配置文件。

需要连接的三个服务：

1. **Koishi 的 Satori 服务端**：安装平台适配器和 `server-satori`，设置 `satori.baseURL`，例如 `http://127.0.0.1:5500/v1`。配置必须允许接收普通群消息。`channels` 是频道 ID 白名单；省略时接收该网关所有可见频道的消息。
2. **观察和摘要模型**：分别配置 `observer` 与 `summarizer`。支持 `openai`、`anthropic` 和 `openai-compatible`；兼容服务必须提供 `baseURL`。供应商统一接口不保证每个模型都支持所需能力。
3. **回调接收方**：提供 HTTP POST 接口，将通知可靠保存后返回 2xx。接收方还需有独立的群消息来源；Kairos 不提供主 Agent 的消息缓存。

在受限网络环境中，上述实际服务域名也需要可访问。当前自动化验证使用本地模拟网关与模型，未连接真实 QQ、飞书账号或付费模型服务。

## 用 Koishi 沙盒模拟群聊

Koishi 官方的 [Sandbox](https://koishi.chat/zh-CN/manual/usage/adapter#在沙盒中模拟对话) 提供网页聊天界面。在控制台启用 `sandbox` 后，可以添加多个虚拟用户，切换到「群聊模式」，轮流扮演不同成员发送消息，无需真实平台账号。

用于 Kairos 联调时，还需启用 [server-satori](https://koishi.chat/zh-CN/plugins/develop/server-satori)，将 `satori.baseURL` 指向该实例实际提供的 Satori API 地址；若配置了 `channels` 白名单，要改为沙盒频道 ID。模型服务和回调接收方仍需另外配置。沙盒模拟聊天平台，模型的实际判断效果需要真实模型验证；当前自动化测试使用的是项目内的模拟网关，尚未实测 Koishi Sandbox 联调。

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
| `src/main.ts`              | 加载配置、提示词和模型，组装服务，处理关闭             |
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
- 历史工具只能读取同一会话、截至冻结窗口的资料。取不到或超出单次读取预算时明确返回缺口。一次判断最多两次模型调用，默认两秒；失败继续待处理，不当作 `skip`。
- SQLite 使用 WAL 和 FULL 同步。只运行一个 Kairos 实例连接同一数据库；停止服务后可以复制数据库文件备份。

本版本保留原始消息和审计记录，不自动清理历史。磁盘容量、保留时长以及后续清理策略需要结合部署规模配置；这项实施选择在设计中也尚未确定。

## 参数与验证范围

`tuning` 中可以覆盖默认窗口以外的运行参数，包括每批消息数、输入/摘要预算、超时、重试、并发和积压告警阈值，字段见 `src/config.ts`。默认热度时间表见 `src/scheduling.ts`；默认调度、两秒判断预算和 token 阈值都需要用真实回放校准。

默认未知模型采用 UTF-8 字节计数，较保守；确定模型分词器后可选 `o200k_base` 或 `cl100k_base`。有界分段计数和协议预留会增加安全余量，因此这里的预算统计不是账单 token。整包检查包括固定指令、群聊资料、工具定义、输出约束和工具结果，观察与摘要均受输入硬上限约束。

```bash
npm run check         # 类型检查、行为测试、构建
npm run format:check  # 格式检查
npm run replay        # 离线连续群聊回放
```

测试覆盖合批与热态、模型期间继续收消息、旧批次重试、长消息、摘要失败、SQLite 保存中断、重启恢复、晚确认引用、AI SDK 工具接续与严格输出，以及真实本地 WebSocket / HTTP 连接的重连与重试。模型质量、真实平台权限、供应商结构化输出兼容性和线上延迟仍需实际接入后测量。

运行日志按事件输出 JSON，分别记录合批等待、准备、观察、摘要与回调受理耗时；不输出群聊正文或密钥。`satori.history_gap` 表示观察到序号跳跃或回退，不能据此声称历史已经补齐。
