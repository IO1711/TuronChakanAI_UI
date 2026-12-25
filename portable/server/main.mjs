import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { realpath, mkdir, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join, extname } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { c as createApiHandler, a as createSettings } from "./chunks/api-BCra6hRK.mjs";
import "node:https";
import "node:stream";
import "node:sqlite";
import "node:fs";
import "node:process";
import "node:url";
const root = await realpath(process.cwd());
const instance = createHash("sha256").update(root).digest("hex");
const open = promisify(execFile);
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".jpg": "image/jpeg"
};
async function loadWebApp() {
  const web = join(root, "portable", "web");
  const files = /* @__PURE__ */ new Map([["/", await readFile(join(web, "index.html"))]]);
  for (const item of await readdir(join(web, "assets"), { withFileTypes: true })) {
    if (!item.isFile() || !Object.hasOwn(types, extname(item.name))) continue;
    files.set("/assets/" + item.name, await readFile(join(web, "assets", item.name)));
  }
  return files;
}
async function startOllama() {
  const { endpoint } = await createSettings(root).get();
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):11434$/.test(endpoint)) return;
  const online = () => fetch(endpoint + "/api/version", { signal: AbortSignal.timeout(700) }).then((response) => response.ok).catch(() => false);
  if (await online()) return;
  console.log("Opening Ollama…");
  await open("/usr/bin/open", ["-g", "-a", "Ollama"]);
  for (let i = 0; i < 15; i++) {
    await setTimeout(500);
    if (await online()) return;
  }
  console.log("Ollama is still starting. Check the connection in Turon settings when it is ready.");
}
async function start() {
  await mkdir(join(root, "library"), { recursive: true });
  const files = await loadWebApp();
  const handleApi = createApiHandler(root);
  const server = createServer((req, res) => {
    handleApi(req, res, () => {
      const path = new URL(req.url, "http://127.0.0.1").pathname;
      const file = files.get(path);
      if (!file || !["GET", "HEAD"].includes(req.method)) return res.writeHead(404).end();
      res.writeHead(200, {
        "Content-Type": types[path === "/" ? ".html" : extname(path)],
        "Cache-Control": "no-cache",
        "X-Turon-Instance": instance
      });
      res.end(file);
    }).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  const port = Number(process.env.TURON_PORT ?? 5173);
  const address = "http://127.0.0.1:";
  const interactive = process.env.TURON_NO_OPEN !== "1";
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    console.log("Keep this window open. Press Control+C here to stop Turon Library.\n");
    if (interactive) {
      await startOllama().catch(() => console.log("Please open Ollama, then check the connection in Turon settings."));
    }
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    const check = await fetch(address + port, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(1500) }).catch(() => null);
    if (check?.headers.get("X-Turon-Instance") !== instance) {
      throw new Error("Another app is using port " + port + ". Close it and open Turon Library again.");
    }
    console.log("Turon Library is already running. You can close this second window.");
  }
  const url = address + (server.address()?.port ?? port);
  console.log("Turon Library  " + url);
  if (interactive) await open("/usr/bin/open", [url]).catch(() => console.log("Open the address above in your browser."));
}
start().catch((error) => {
  console.error("Could not start Turon Library. " + error.message);
  process.exitCode = 1;
});
