// <script> で読み込むサイト向けに、window.BtcFiatRate を作る版を btc-fiat-rate.js から生成する。
import { readFile, writeFile } from "node:fs/promises";

const source = await readFile(new URL("../btc-fiat-rate.js", import.meta.url), "utf8");
const names = [...source.matchAll(/^export (?:async )?(?:function|class) (\w+)/gm)].map(([, name]) => name);
const body = source.replace(/^export /gm, "");
const output = `// btc-fiat-rate.js から自動生成。直接編集しない（npm run build）\nwindow.BtcFiatRate = (() => {\n${body}\nreturn { ${names.join(", ")} };\n})();\n`;
const target = new URL("../dist/btc-fiat-rate.global.js", import.meta.url);

if (process.argv.includes("--check")) {
  if ((await readFile(target, "utf8")) !== output) throw new Error("dist が古いです。npm run build を実行してください");
} else {
  await writeFile(target, output);
}
