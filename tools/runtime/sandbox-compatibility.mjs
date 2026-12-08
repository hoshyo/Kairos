import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Universal, h } = require("koishi");

export function expandSandboxMentions(content, botId) {
  if (!content.includes("@bot")) return content;
  function expand(elements) {
    return elements.flatMap((element) => {
      if (element.type === "text") {
        const text = String(element.attrs.content ?? "");
        const fragments = [];
        let offset = 0;
        // 中文可直接接在 @bot 两侧；邮箱和 @bot123 等其他名字不算提及。
        for (const match of text.matchAll(/(?<![\w@])@bot(?![\w@]|[.-]\w)/g)) {
          fragments.push(
            h.text(text.slice(offset, match.index)),
            h("at", { id: botId, name: "bot" }),
          );
          offset = match.index + match[0].length;
        }
        fragments.push(h.text(text.slice(offset)));
        return fragments;
      }
      // 引用和转发里的 @ 属于原消息；属性和已有提及也不能当作新输入处理。
      if (
        !["quote", "message", "at", "img", "image", "audio", "video", "file"].includes(element.type)
      ) {
        element.children = expand(element.children);
      }
      return [element];
    });
  }
  return expand(h.parse(content)).join("");
}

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

export function configureSandboxBots(app) {
  app.on("bot-added", (bot) => {
    if (bot.adapterName !== "sandbox") return;
    const dispatch = bot.dispatch;
    bot.dispatch = function (session) {
      if (session.type === "message" && session.userId !== this.selfId) {
        const content = expandSandboxMentions(session.content, this.selfId);
        if (content !== session.content) session.content = content;
      }
      return dispatch.call(this, session);
    };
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
