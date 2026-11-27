import { getEncoding, type Tiktoken } from "js-tiktoken";
import type { Fragment, Message } from "../domain.js";

export class BudgetExceeded extends Error {}
const encodings = new Map<string, Tiktoken>();
export class Tokens {
  private readonly encoding?: Tiktoken;
  constructor(name: "utf8-bytes" | "o200k_base" | "cl100k_base" = "utf8-bytes") {
    if (name !== "utf8-bytes") {
      this.encoding = encodings.get(name) ?? getEncoding(name);
      encodings.set(name, this.encoding);
    }
  }
  text(text: string): number {
    // Unknown providers use a deliberately conservative byte count. Select a known
    // tokenizer only when it matches the deployed model; never estimate Chinese as chars/4.
    const bytes = Buffer.byteLength(text, "utf8");
    if (!this.encoding || bytes > 65_536) return bytes;
    // BPE on one enormous repeated run can be quadratic. Bounded pieces avoid a
    // CPU stall; boundary overhead deliberately overestimates rather than undercounts.
    const characters = Array.from(text);
    let count = 0;
    for (let i = 0; i < characters.length; i += 64) {
      count += this.encoding.encode(characters.slice(i, i + 64).join(""), [], []).length;
      if (i > 0) count += 2;
    }
    return count;
  }
  value(value: unknown): number {
    return this.text(JSON.stringify(value));
  }
  request(instructions: string, messages: unknown, contracts: unknown = {}): number {
    return this.text(instructions) + this.value(messages) + this.value(contracts) + 256;
  }
}

function splitText(
  text: string,
  limit: number,
): Array<{ text: string; start: number; end: number }> {
  const chars = Array.from(text);
  const result: Array<{ text: string; start: number; end: number }> = [];
  let offset = 0;
  let bytes = 0;
  for (let i = 0; i < chars.length; i++) {
    const size = Buffer.byteLength(chars[i]!);
    if (bytes + size > limit && i > offset) {
      result.push({ text: chars.slice(offset, i).join(""), start: offset, end: i });
      offset = i;
      bytes = 0;
    }
    bytes += size;
  }
  if (offset < chars.length)
    result.push({ text: chars.slice(offset).join(""), start: offset, end: chars.length });
  return result;
}

export function fragmentMessage(message: Message, target: number): Fragment[] {
  // 接收阶段只做线性字节分段，避免大段重复文本的分词耗时阻塞直接 @。
  // 字节数是保守上界；模型请求前再用配置的分词器统计整个请求。
  const chunks: Omit<Fragment, "index" | "total">[] = splitText(
    message.content.text,
    Math.max(32, target - 200),
  ).map((piece) => ({ ...piece, attachments: [] }));
  // Attachments stay as references. No download, OCR or transcription delays a direct wake.
  for (const attachment of message.content.attachments) {
    chunks.push({ text: "", attachments: [attachment], start: 0, end: 0 });
  }
  if (!chunks.length) chunks.push({ text: "", attachments: [], start: 0, end: 0 });
  return chunks.map((chunk, index) => ({ ...chunk, index: index + 1, total: chunks.length }));
}
