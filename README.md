# Turon Library

Ask a local Ollama model questions about documents on your Mac.

## Start on an Apple silicon Mac

The download includes the app and its runtime. You need Ollama and at least one local chat model. No Node.js, npm, or developer tools are required.

1. On GitHub select **Code → Download ZIP**, then unzip the download.
2. Put your documents in the **library** folder.
3. Double-click **Start Turon.command**. It opens the local app in your default browser and tries to open Ollama if needed.

Keep the Terminal window open while using Turon. You can minimize it. To stop the app, select that window and press **Control+C**. If the browser did not open, visit [Turon Library](http://127.0.0.1:5173).

The launcher is not notarized. If macOS blocks it, verify you trust the download and follow [Apple’s instructions for Open Anyway](https://support.apple.com/en-us/102445) in **System Settings → Privacy & Security**.

To update the portable app, stop it and replace **portable/** in your existing folder with the new copies. Keep **library/** and **.turon/** to retain documents, chats, and settings. First launch unpacks a signed Node.js runtime into **.turon/runtime/**. Nothing is installed system-wide.

For semantic search, also install the local embedding model in [Local analysis and search](#local-analysis-and-search).

## Development

1. Copy this project folder to the Mac and start Ollama.
2. In Terminal, change to the project folder and run the following with Node.js 22.13+ (Node.js 24 recommended).

   ```sh
   npm ci
   npm run dev
   ```

3. Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The app connects to [Ollama’s default local address](https://docs.ollama.com/faq#how-can-i-expose-ollama-on-my-network), `http://127.0.0.1:11434`. Both Ollama and the app should stay running while you chat. Use **Settings** if Ollama uses a different address.

For a built copy, run `npm run build` and then `npm start` instead of `npm run dev`. Both modes use the same address and the same on-disk library.

After changing the interface or server, run `npm run build:mac` and `npm test`. Commit the regenerated `portable/web` and `portable/server` along with the source changes so the next GitHub ZIP includes the update. The runtime comes from [Node.js v24.24.0 for Darwin arm64](https://nodejs.org/dist/v24.24.0/). To refresh it, update the version and pinned archive checksum in `scripts/bundle-node.sh`, run that script on a Mac, and commit `portable/runtime`. The script verifies the archive and code signature before packaging the executable and license.

Check Ollama directly with `curl http://127.0.0.1:11434/api/version`. If the model is missing on that Mac, run `ollama pull gpt-oss:20b`.

The app connects directly to loopback Ollama addresses, even if the host uses an HTTP proxy. To test the same connection from Terminal, run `curl --noproxy 127.0.0.1 -fsS --max-time 5 http://127.0.0.1:11434/api/tags`.

## Choose an Ollama model

In **Settings → Ollama model**, choose a chat model installed on the saved Ollama server and click **Save settings**. Use the refresh button after installing a model. For example, run `ollama pull qwen2.5:0.5b` on the Ollama Mac to add Qwen. Settings files without a model selection use `gpt-oss:20b`. The selected model applies to new replies, including replies in existing conversations. [Ollama model library](https://ollama.com/library)

The app lists local models and checks the selected model for remote hosting before sending the prompt. Reasoning effort appears for models that offer named levels, such as GPT-OSS.

For `qwen2.5:0.5b` and similarly small Qwen2 imports, Automatic starts at 4,096 tokens and reserves a shorter answer budget. Document text is sent as numbered plain text for every model.

## Create a public link from a development checkout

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

## Local analysis and search

The standard launcher runs on this Mac. Ollama connections are restricted to loopback addresses. If an older settings file points to another computer, Turon uses the default local address instead. Cloud models are filtered and checked before sending content. Public sharing is a separate, explicit command that exposes library files to authorized visitors via a tunnel. Leave it off for confidential material.

For multilingual semantic search, install the [Qwen3 embedding model](https://ollama.com/library/qwen3-embedding:0.6b) once on the Mac running Ollama.

```sh
ollama pull qwen3-embedding:0.6b
```

Keep `gpt-oss:20b` selected as the chat model. The download fetches the embedding model weights only. The app does not download models automatically. Without that model, Turon still builds a section directory and lets the chat model browse it. Open **Library → Retry analysis** after installing the embedding model.

When you open Turon, the app scans the library. It checks periodically while the page is open and again on refresh or a new question. The first analysis can take time. The selected model reads consecutive blocks and decides where sections end. It prepares Uzbek notes about rules, definitions, conditions, exceptions, possible questions and related references. The index preserves original text and file positions. Markdown headings and intact tables stay together where space permits. Large tables can span several blocks with the headers repeated for context. Formula definitions and exceptions may require opening adjacent sections.

**Library** shows the status of each file. **Indexed** means the model has read the file. **Ready** means the file also has semantic vectors. Chat pauses background analysis and can use raw blocks while indexing is incomplete. The last completed section and any unfinished recovery work are saved. Edits at the same path reuse matching sections. Removed files leave chat immediately and their checkpoints have a 60-second grace period for file replacement. Links between sections resolve against the current directory. Selecting a different chat model rebuilds the analysis.

### Five analysis passes

1. The model reads the whole document when it fits. For longer documents it saves successive overviews with terminology, structure and scope.
2. It chooses section boundaries and extracts rules, conditions, definitions, calculations, exceptions and ambiguities in Uzbek. Numbered Markdown blocks preserve the original positions. A section can span many blocks.
3. It compares each section with the directory across the library and records relationships to other sections, including exceptions, overrides and conflicting rules. Newly indexed files can add relationships to existing sections.
4. It checks each section against its original text, correcting the notes and preserving units, numerical limits and formula definitions.
5. It writes practical questions in ordinary Uzbek so chat can recognize indirect scenarios. These questions and notes help locate the original evidence. Turon keeps the original quotes for citations.

The chat context and reasoning controls apply to chat. Background analysis independently requests the highest supported reasoning level and starts at the model’s reported maximum context. If Ollama reports an allocation failure, Turon retries the unfinished step at a smaller context. For GPT-OSS this can mean 128K, 64K, 32K, 16K or smaller. A successful load can still put pressure on memory. **Library** shows the current pass and requested context.

Analysis uses Ollama’s unlimited generation setting. There is no app-imposed output token, word, block-count or section-count limit. Input windows still need to fit in the model’s actual context. If a window overflows, Turon retries with less input. The app watches for repetitive generation and stalled streams. Embeddings have a separate input window. Long entries are embedded in parts.

The overview now uses plain prose. For a repeated, stalled or malformed generation, Turon can simplify the instructions, request a flat verification record and step down through the reasoning levels supported by the model. New work returns to the highest supported level. When the input must shrink, Turon sizes the retry from the material actually sent. It saves the recovery plan locally and checks for duplicate requests. If recovery cannot progress, Library shows **Needs retry**. Temporary service failures are retried after a minute.

### Analysis logs and private diagnostics

On the host Mac, open **Library → Analysis logs** or **Logs → Analysis**. The first pass shows activity even before there is a saved percentage. Check whether the app is loading, waiting for the first token, receiving reasoning or generating the result. The view refreshes every second. Live counts and rates are estimates. When available, the completed attempt uses the token counts and generation duration reported by Ollama.

**Export diagnostics** downloads `turon-diagnostics.json` to this Mac. It contains the active step and the most recent 100 attempts across launches. Only predefined codes, numeric measurements and an estimate flag are included. Examples include pass number, phase, failure category, retry action, reasoning level, HTTP status, context size, token counts, speed and durations. No document names, paths, identifiers, dates, addresses, settings files, document content, messages, generated text, model thinking or raw error strings are exported. The app sends no report automatically. Public visitors cannot access either analysis endpoint.

Only use this export for troubleshooting with someone else. Reply logs, the Library view, screenshots and the SQLite file can contain private information.

### Updating a partially analyzed library

Use [INSTALL UPDATE.txt](INSTALL%20UPDATE.txt) with the Mac update download. Stop every Turon process using the original folder first. Replace only the portable directory there. Keep the same chat model, document paths, original contents and hidden .turon directory. For a source checkout install dependencies with npm ci before restarting.

Before applying the incremental indexing upgrade on first database access, the app takes a consistent SQLite snapshot including committed WAL records and checks database integrity and table counts. Library shows **Upgrade backup verified** with the snapshot name. Allow enough disk space for the copy. A failed backup stops the upgrade. The snapshot under .turon/backups is unencrypted and contains confidential source text and notes. Treat it as carefully as the originals. It covers the knowledge database only. Settings and chat files stay in place.

Existing block IDs, positions, overview offsets, recovery drafts, practice questions and unrelated vectors stay in place. The format scan uses no model. It runs automatically. **Repair knowledge** repeats the scan without scheduling completed repairs again. The first launch also gives previously exhausted steps another attempt. A completed review that included an HTML table or display equation can receive a corrected review. Directly linked sections with saved reviews are checked against those originals. Partly reviewed sections get the affected prefix checked, then continue from the saved position. Unreviewed sections get the improvements in their usual passes. Each repair window is checkpointed. The original review stays available until its replacement is saved and only the affected search vectors are refreshed.

HTML tables embedded in Markdown are parsed locally. Row guides associate values with multi-level headers and merged cells. Display math delimited by paired double dollar signs or backslash brackets is kept together when space permits. Earlier block boundaries are preserved with the complete expression supplied as context where it fits. Oversized rows, equations and linked material can still exceed the available window. The app keeps verbatim citations. It does not execute HTML or evaluate LaTeX.

Cyrillic Uzbek gets a separate Latin spelling for semantic search. Both forms can influence the directory order. The chat model still selects sources. The spelling conversion is approximate and the extra vectors require the same local embedding model. A Cyrillic section alone needs no extra chat-model review.

### Scanning and replacing corrected files

Install the update first. Open **Library** with the original files still in place so the app can record their text and checkpoint positions. Select a file to inspect its **Quality scan**. Findings include mixed alphabets, some digit substitutions, Unicode replacement characters, hidden characters and possible words broken at line endings. Click a finding to highlight its source. Location and spelling details stay in the local host preview and are excluded from diagnostic exports.

The scanner is heuristic. In predominantly Latin words the app considers Cyrillic п and г possible OCR substitutions for n and r. Entirely Cyrillic words keep their usual Uzbek readings p and g. Ambiguous mixed words can be flagged without a suggested replacement. Guesses help local search and model reading. Review suggestions in context, especially codes and formulas. The AI never edits a document.

On the host Mac choose **Correct** beside a finding. Check the surrounding text and type your correction over the original. **Save correction** updates just that occurrence on disk and refreshes the scan. **Cancel** discards the draft. For a split word type both parts together on one line. For a hidden character clear the field and choose **Remove character**. A changed file requires reloading and checking the finding again. Public visitors cannot save corrections.

Every manual save verifies a knowledge snapshot before replacing the file. If the snapshot fails the original stays in place. The app preserves UTF-8 byte order marks and unrelated line endings. Each save uses disk space for a full index backup.

For bulk corrections, edit copies outside the library. Keep filenames, folders, model and Markdown structure stable. Use Finder **Replace** to overwrite each original with the corrected UTF-8 file. For several files, stop Turon after the first scan, replace all files together, then relaunch. This avoids intermediate scans while copying. Check **Last replacement backup verified** and the section counts in Library. Processing starts automatically.

Each batch of detected source replacements creates a verified before-replacement SQLite snapshot in the private .turon/backups directory before the database changes. The snapshot includes the previous normalized source text saved at the preceding scan. Keep your own original files separately. These local, unencrypted backups accumulate until you remove them. A failed snapshot blocks updating the index. Empty files are treated as temporary placeholders. Leaving a path absent through a scan after 60 seconds can retire its saved work. A different path is a new document.

Turon compares exact text, headings and table or formula context. The unit of reuse is a model-selected section, which may span many paragraphs. Matching sections can move and retain their analysis, vectors, saved checks and references with new offsets. Changed or added sections are read again. The model updates the overview using edits. Direct references to changed sections are rechecked. A changed heading, table header, formula, grouping or extensive reformatting can affect multiple sections. Unfinished passes and validation of drafts continue normally. The model can consult existing notes and linked originals for context.

### Resuming analysis

Keep the same library, chat model and hidden `.turon` directory during an update. Turon preserves previously indexed sections, saved vectors and unfinished recovery jobs. It runs newly introduced passes on existing material once, so you may see previously indexed files progress through verification again.

Turon checkpoints each complete validated section as it arrives, and saves overviews, cross-reference pages, verification results and practical questions in SQLite. Chat pauses background work. After interruption the app automatically resumes from the last saved checkpoint. Ollama cannot resume a partly generated object token by token. Only the unfinished unit needs to run again. **Library → Retry analysis** keeps saved work, including partially embedded sections. It keeps a reduced context if Ollama previously ran out of memory. A manual retry after automatic recovery runs out of options uses a new sampling seed at a low temperature. Switching models or changing the source file starts a fresh analysis for the affected material.

The SQLite database in `.turon/knowledge.sqlite` contains confidential text, derived notes and vectors. It is local and unencrypted. Protect it and the chat files like the originals. Earlier saved chat citations retain their original text even if the corresponding documents change.

### Choosing a review mode

- **Fast** lets the model browse the directory and open original sections. Vectors order the suggestions by meaning. The model decides which IDs to read and keep. It can request nearby text, a whole file, another page, a different semantic query or a complete review. If the first investigation runs out of steps, produces no usable evidence or fails verification, Turon broadens the review to original text.
- **Deep review** reads all original text in scope. If necessary, the model sets reading boundaries and chooses what to carry forward. This takes longer. Its space for retained evidence is limited. An explicitly attached file limits either mode to that file. A filename mentioned in a question guides the investigation while keeping related files available.

The model can ask a local calculator to evaluate arithmetic, powers and explicit rounding. It selects the formula, inputs and units. The calculator uses floating-point arithmetic and rejects executable code. A separate model pass checks proposed conclusions against the originals and can request more calculations. If a model fails to produce a usable structured check, Logs reports the fallback to reading the original text directly. The model can still miss rules or misapply formulas. Check cited sources before relying on an answer.

Replies start with a short answer followed by the explanation in the same message. Open **Logs** to see the steps actually taken, including section IDs, calculator results and verification.

### Testing with fictional Uzbek cases

For the portable app, after launching at least once, open Terminal in the Turon folder and run the following command.

```sh
.turon/runtime/node portable/server/evaluate.mjs
```

In a development checkout use `npm run evaluate`. Append `--deep` to the portable command or run `npm run evaluate -- --deep` to compare modes. The test uses `gpt-oss:20b` at the default loopback endpoint or the local `OLLAMA_BASE_URL`. It creates a temporary library of five fictional files, asks six indirect questions, prints the responses and timings, then removes the temporary data. It doesn't read your library, chats or saved settings. The automated score checks first-line patterns and cited filenames. Inspect the reasoning and calculations in the visible explanations separately.


Click a numbered reference in a reply or a source button below it. The drawer highlights the exact saved sentence or short selection in context and shows the filename and line. The copy button copies just the highlighted words. Earlier chats retain their original, longer excerpts. Check that the cited words support the claim, especially when several sources differ.

## Saved chats

The app creates `.turon/chats.json` in the project folder on first launch and reads it each time the UI opens. The file includes each chat title, message, and cited excerpt. The browser also keeps a backup. To import chats from the browser-only version, open the updated app for the first time in the browser profile and at the address you used before.

To move your chat history to another Mac, copy `.turon/chats.json` into the same relative location in the new project folder while the app is stopped. To export a single chat, choose **Export Markdown** from **Conversation options**.

Documents stay in the project folder. The configured Ollama server receives the prompt and selected excerpts.

## Context window

**Automatic** starts document investigations at up to 16,384 tokens on GPT-OSS and uses a smaller chat window for compact models. Ordinary chat can reuse a suitable context already loaded in Ollama. The default reasoning setting for new installations is medium. Background study, verification and Deep review request high reasoning where available. The app reads the maximum from the model metadata. If the metadata omits it, the fallback is the published [131,072-token limit for GPT-OSS](https://huggingface.co/openai/gpt-oss-20b/blob/main/config.json) or 8,192 tokens for other models. It reserves space for generation and leaves out the oldest turns when they no longer fit. All turns remain visible in the chat.

Choose **Always allocate model maximum** in **Settings** to send the full `num_ctx` on chat model requests, or select a fixed size. The earlier **Model maximum** setting carries over. A larger window can fit more of the text in one request and requires more memory on the Ollama Mac. Run `ollama ps` while generating to check what Ollama allocated. [Ollama context documentation](https://docs.ollama.com/context-length)

## Reply logs

Open **Logs** for the current stage, loaded and requested context, estimated prompt size, selected excerpt count, and final timings. While waiting for the first output, the app checks model status every 15 seconds. If the model check succeeded but no output arrives within five minutes, check the prompt size and try **Automatic** for a large summary. Once output begins, 90 seconds of silence ends the request. [Thinking text](https://docs.ollama.com/capabilities/thinking) appears only when Ollama sends it. The latest reply’s logs remain available for each conversation until you reload the page.
