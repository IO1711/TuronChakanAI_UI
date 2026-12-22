# Turon Library

A local React and Vite chat for asking `gpt-oss:20b` questions about the text documents in this project.

## Run on the Mac with Ollama

1. Copy this project folder to the Mac and start Ollama.
2. In Terminal, change to the project folder and run the following with Node.js 20.19+ on the Node 20 line, or Node.js 22.12+.

   ```sh
   npm ci
   npm run dev
   ```

3. Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The app connects to [Ollama’s default local address](https://docs.ollama.com/faq#how-can-i-expose-ollama-on-my-network), `http://127.0.0.1:11434`. Both Ollama and the app should stay running while you chat. Use **Settings** if Ollama uses a different address.

For a built copy, run `npm run build` and then `npm start` instead of `npm run dev`. Both modes use the same address and the same on-disk library.

Check Ollama directly with `curl http://127.0.0.1:11434/api/version`. If the model is missing on that Mac, run `ollama pull gpt-oss:20b`.

## Create a public link

On the Mac running Ollama, install [Cloudflare Tunnel](https://formulae.brew.sh/formula/cloudflared) once with `brew install cloudflared`. Then run:

```sh
npm run share
```

The command builds the app and prints a temporary HTTPS link, the username `visitor`, and a generated password. Keep Ollama and this command running while people use the link. Press **Ctrl+C** to stop sharing. Each run creates a new URL and generates a fresh password by default. You can set `TURON_SHARE_PASSWORD` before starting to use your own password of at least 12 characters. [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)

Visitors who sign in can ask questions and browse the shared library documents. Each browser gets its own chat history. Public chats are stored separately under `.turon/shared/` and are available to that browser while the link is active. The link provides no access to your local chats or Ollama settings.

## Use the document library

Put UTF-8 files in [library/](./library/). Subfolders are supported. Supported extensions are `.txt`, `.text`, `.md`, `.markdown`, `.csv`, `.tsv`, `.json`, `.jsonl`, `.log`, and `.rst`. The app reads changes when you send a question or open or refresh **Document library**.

When the library has no readable documents, you can still chat with Ollama and ask general questions. The assistant explains that the library is empty when a question requires your documents.

You can refer to a document by part of its filename, without the extension. “What is this document about?” can use the only readable file, a document you just viewed, or a single document referenced in the conversation. When several files fit, choose the intended one in the reply. You can also open a file in **Document library** and select **Ask about this document**.

When the documents fit, the app can pass all passages to Ollama. For larger libraries, it ranks shorter passages by how closely they match the question and recent conversation. No embedding model is required. Click a numbered citation to see the source filename, line range, and excerpt used for that reply. The model can still misread or cite the wrong passage, so open the reference when you need to verify a detail.

## Saved chats

The app creates `.turon/chats.json` in the project folder on first launch and reads it each time the UI opens. The file includes each chat title, message, and cited excerpt. The browser also keeps a backup. To import chats from the browser-only version, open the updated app for the first time in the browser profile and at the address you used before.

To move your chat history to another Mac, copy `.turon/chats.json` into the same relative location in the new project folder while the app is stopped. To export a single chat, choose **Export Markdown** from **Conversation options**.

Documents stay in the project folder. The configured Ollama server receives the prompt and selected excerpts.

## Context window

By default the app requests the model’s maximum context using Ollama’s runtime `num_ctx` option. The app reads the limit from the model metadata and uses the published [131,072-token limit](https://huggingface.co/openai/gpt-oss-20b/blob/main/config.json) if the metadata omits it. It reserves space for generation and leaves out the oldest turns when they no longer fit. All turns remain visible in the chat.

The maximum context requires more memory on the Ollama Mac. If Ollama reports memory pressure or takes too long to load the model, choose a smaller window in **Settings**. Run `ollama ps` while generating to check what Ollama allocated. [Ollama context documentation](https://docs.ollama.com/context-length)

## Reply logs

While a reply is running, the conversation shows the current stage and elapsed time. Open **Logs** in the top bar for the full timeline, source and context counts, Ollama’s streamed thinking text, and the model load, prompt evaluation, and generation timings reported at completion. The latest reply’s logs remain available for each conversation until you reload the page. [Ollama thinking documentation](https://docs.ollama.com/capabilities/thinking)
