import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Universal, h } = require("koishi");

export function preserveSandboxQuotes(app) {
  const listener = app.console.listeners["sandbox/send-message"];
  const original = listener.callback;
  // Sandbox 3.4.2 先赋 quote 再赋 content，后者会清空引用。转成标准元素保留 ID。
  // 保留原 listener 的权限配置；用户普通文本仍由官方网页转义。
  listener.callback = function (platform, user, channel, content, quote) {
    const message = quote ? h("quote", { id: quote.id }).toString() + content : content;
    return original.call(this, platform, user, channel, message, quote);
  };
}

export function forwardSandboxReplies(app) {
  app.on("bot-added", (bot) => {
    if (bot.adapterName !== "sandbox") return;
    const original = bot.createMessage;
    bot.createMessage = async function (channel, ...args) {
      const messages = await original.call(this, channel, ...args);
      // Sandbox 3.4.2 只把出站消息推给网页，未向 Satori 广播。正式接收方通过
      // message.create 成功发送后，用平台返回的真实 ID 补齐事件，让 Kairos 看到自身背景。
      // 这里不生成回复内容，也不根据消息文本决定 wake/skip。
      for (const message of messages) {
        this.dispatch(
          this.session({
            type: "message-created",
            timestamp: Date.now(),
            user: { ...this.user, id: this.selfId },
            channel: {
              id: channel,
              type: channel.startsWith("@")
                ? Universal.Channel.Type.DIRECT
                : Universal.Channel.Type.TEXT,
            },
            message,
          }),
        );
      }
      return messages;
    };
  });
}
