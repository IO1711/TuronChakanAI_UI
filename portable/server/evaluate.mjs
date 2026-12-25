import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, realpath, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { c as createApiHandler, r as readNdjson } from "./chunks/api-BCra6hRK.mjs";
import "node:crypto";
import "node:https";
import "node:stream";
import "node:sqlite";
import "node:fs";
import "node:process";
import "node:url";
const fixtures = {
  "Yosh.md": "# Qarz oluvchilar\n\n12-band. Shartnoma muddati yakunlanadigan sanada ariza beruvchining yoshi 65 dan oshmasligi lozim.",
  "Limit.md": "# To‘lovlar\n\nBarcha majburiyatlar bo‘yicha jami oylik to‘lov eng ko‘pi bilan daromadning 50 foiziga teng.\n\nQolgan limit = D × 0.50 − M\n\nD — oylik daromad, M — avvalgi qarzlar bo‘yicha oylik to‘lovlar. Barcha qiymatlar so‘mda.",
  "Muddat.md": "# Mahsulot bo‘yicha cheklovlar\n\n| Mahsulot | Eng uzoq muddat |\n|---|---|\n| Uy-joy | 15 yil |\n| Mashina | 4 yil |\n\nYosh chegarasi uchun Yosh.md dagi 12-bandga qarang.",
  "Ariza.md": "# Arizani qabul qilish\n\nElektron arizalar haftaning ish kunlarida qabul qilinadi.\n\nIstisno — talabalar dam olish kunlari ham onlayn murojaat qilishi mumkin.",
  "Valyuta.md": "# Hisob\n\nOmonat faqat milliy valyutada ochiladi."
};
const cases = [
  { question: "Bugun 63 yoshga kirdim. Besh yilga qarz olsam bo‘ladimi?", files: ["Yosh.md"], answer: /yo[‘’ʻʼ`']?q|mumkin emas|olmay/i },
  { question: "8 000 000 so‘m maosh olaman, bankka oyiga 2 000 000 so‘m beraman. Yana oyiga necha so‘m ajrata olaman?", files: ["Limit.md"], answer: /2[\s,.]*000[\s,.]*000|2\s*mln|ikki million|2 million/i },
  { question: "Avtomobil xaridini eng ko‘pi bilan necha yilga moliyalashtirishadi?", files: ["Muddat.md"], answer: /4|to[‘’ʻʼ`']?rt/i },
  { question: "Universitet talabasiman. Yakshanba kuni internet orqali topshirsam bo‘ladimi?", files: ["Ariza.md"], answer: /\bha\b|mumkin/i },
  { question: "Jamg‘armamni dollarda saqlash uchun omonat ochsam bo‘ladimi?", files: ["Valyuta.md"], answer: /yo[‘’ʻʼ`']?q|mumkin emas|olmay/i },
  { question: "Bugun 63 ga to‘ldim. Mashina uchun eng uzoq muddatni tanlasam, yosh cheklovidan o‘tamanmi?", files: ["Muddat.md", "Yosh.md"], answer: /yo[‘’ʻʼ`']?q|mumkin emas|olmay/i }
];
const root = await mkdtemp(join(await realpath(tmpdir()), "turon-uzbek-"));
const server = createServer(createApiHandler(root));
try {
  await mkdir(join(root, "library"));
  for (const [path, text] of Object.entries(fixtures)) await writeFile(join(root, "library", path), text);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const status = await (await fetch(url + "/api/status")).json();
  if (!status.connected) throw new Error(status.error);
  console.log("Analyzing fictional documents with " + status.model + " in a temporary library.");
  let previous;
  while (true) {
    const info = await (await fetch(url + "/api/library")).json();
    if (info.error) throw new Error(info.error);
    const failure = info.documents.find((d) => d.analysis.error);
    if (failure) throw new Error(failure.analysis.error);
    const done = info.documents.filter((d) => ["Ready", "Indexed"].includes(d.analysis.stage)).length;
    if (done !== previous) console.log(done + " of " + info.documents.length + " files analyzed.");
    previous = done;
    if (done === Object.keys(fixtures).length) {
      if (info.embeddings.error) console.warn(info.embeddings.error);
      break;
    }
    await setTimeout(2e3);
  }
  let passed = 0;
  const mode = process.argv.includes("--deep") ? "deep" : "fast";
  for (const { question, files, answer } of cases) {
    const started = performance.now();
    const response = await fetch(url + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode, messages: [{ role: "user", content: question }] })
    });
    let content = "";
    let sources = [];
    console.log("\n" + question);
    for await (const event of readNdjson(response.body)) {
      if (event.error) throw new Error(event.error);
      if (event.type === "progress") console.log("  " + event.stage);
      if (event.type === "delta") content += event.text;
      if (event.type === "sources") sources = event.sources;
    }
    const ids = Array.from(content.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)).flatMap((m) => m[1].split(",").map(Number));
    const cited = sources.filter((s) => ids.includes(s.id)).map((s) => s.path);
    const match = answer.test(content.trim().split("\n")[0]) && files.every((f) => cited.includes(f));
    if (match) passed++;
    console.log(content + "\n" + (match ? "Matched" : "Review manually") + " · " + files.join(", ") + " · " + ((performance.now() - started) / 1e3).toFixed(1) + " s");
  }
  console.log("\n" + passed + "/" + cases.length + " matched the expected first-line pattern and cited files. Check the explanations manually.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  server.close();
  server.closeAllConnections();
  await rm(root, { recursive: true, force: true });
}
