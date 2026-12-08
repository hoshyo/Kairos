import { constants } from "node:fs";
import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = [
  [".env.example", ".env"],
  ["kairos.config.example.json", "kairos.config.json"],
  ["koishi.config.example.json", "koishi.config.json"],
];

try {
  for (const [template, filename] of files) {
    try {
      await copyFile(
        resolve(root, "templates", template),
        resolve(root, filename),
        constants.COPYFILE_EXCL,
      );
      console.log(`[Kairos] 已创建 ${filename}`);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      console.log(`[Kairos] 已保留 ${filename}`);
    }
  }
  console.log("[Kairos] 请在 .env 中填写 KAIROS_MODEL_API_KEY，保存后执行 npm start。");
} catch (error) {
  console.error(`[Kairos] 初始化失败：${error.message}`);
  process.exitCode = 1;
}
