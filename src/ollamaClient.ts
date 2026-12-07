import * as https from "https";
import * as http from "http";
import * as vscode from "vscode";
import { StringDecoder } from "string_decoder";
import { parseTranslationResponse } from "./translationParser";
import type { LineTranslation } from "./translationParser";
import { createStreamingTranslationParser } from "./streamingParser";
import { OllamaConnectionError } from "./ollamaErrors";
import { CONFIG_SECTION } from "./config";

export type { LineTranslation } from "./translationParser";

let outputChannel: vscode.OutputChannel | undefined;

// Shared output channel so users can inspect what was actually sent to and
// returned by Ollama when a translation looks wrong or fails.
export function getOutputChannel(): vscode.OutputChannel {
  if (!outputChannel) {
    outputChannel = vscode.window.createOutputChannel("VSTranslate");
  }
  return outputChannel;
}

function log(message: string): void {
  getOutputChannel().appendLine(`[${new Date().toLocaleTimeString()}] ${message}`);
}

export interface OllamaConfig {
  endpoint: string;
  model: string;
  apiKey: string;
  timeoutMs: number; // milliseconds; 0 means no timeout
  prompt: string;
}

export const DEFAULT_TRANSLATION_PROMPT = `You are a translation assistant. You will be given a list of lines, one per line, each prefixed with a number and a pipe character (e.g. "1|some text").
Translate each line into Simplified Chinese. Output ONLY the translated lines in the exact same format: "N|translated text".
Do not add extra lines, explanations, or blank lines. If a line is already in Simplified Chinese, return it unchanged.

Lines to translate:
`;

// The UI-label request (ADR 0001) deliberately does NOT use the user's
// translationPrompt: that prompt forces Simplified Chinese, while the target
// language of the placeholder texts must be decided by the model's own system
// prompt.
export const UI_LABEL_PROMPT = `Translate each UI string below into the target language defined by your own system instructions (the language you are configured to translate into).
Output ONLY the translated strings in the exact same format: "N|translated text".
Do not add extra lines, explanations, or blank lines.

Lines to translate:
`;

export function getOllamaConfig(): OllamaConfig {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const timeoutSecs = config.get<number>("ollamaTimeout", 30);
  const customPrompt = config.get<string>("translationPrompt", "");
  return {
    endpoint: config.get<string>("ollamaEndpoint", "http://localhost:11434").replace(/\/$/, ""),
    model: config.get<string>("ollamaModel", "llama3"),
    apiKey: config.get<string>("ollamaApiKey", ""),
    timeoutMs: timeoutSecs === -1 ? 0 : timeoutSecs * 1000,
    prompt: customPrompt.trim() ? customPrompt : DEFAULT_TRANSLATION_PROMPT,
  };
}

// Fetches the list of models available on the configured Ollama instance.
export async function getOllamaModels(): Promise<string[]> {
  const config = getOllamaConfig();
  const url = `${config.endpoint}/api/tags`;

  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const isHttps = parsedUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    const headers: Record<string, string> = {};
    if (config.apiKey) {
      headers["Authorization"] = `Bearer ${config.apiKey}`;
    }

    const req = transport.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname,
        method: "GET",
        headers,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`Ollama API error ${res.statusCode}: ${data}`));
            return;
          }
          try {
            const parsed = JSON.parse(data);
            const models: string[] = (parsed.models ?? []).map((m: { name: string }) => m.name);
            resolve(models.sort());
          } catch {
            reject(new Error(`Failed to parse Ollama response: ${data}`));
          }
        });
      }
    );

    req.on("error", (err) => reject(new OllamaConnectionError(`Connection failed: ${err.message}`)));
    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error("Request timed out after 10s while fetching models."));
    });

    req.end();
  });
}

function buildPrompt(basePrompt: string, lines: { line: number; text: string }[]): string {
  const numbered = lines.map((l) => `${l.line}|${l.text}`).join("\n");
  return basePrompt.includes("{{lines}}")
    ? basePrompt.replace("{{lines}}", numbered)
    : basePrompt + numbered;
}

// Builds the prompt of the UI-label request: a short instruction plus the
// numbered lines, reusing the numbering format of the regular translation.
export function buildUiLabelPrompt(words: { line: number; text: string }[]): string {
  return buildPrompt(UI_LABEL_PROMPT, words);
}

function callOllama(config: OllamaConfig, promptText: string): Promise<string> {
  const url = `${config.endpoint}/api/generate`;

  const body = JSON.stringify({
    model: config.model,
    prompt: promptText,
    stream: false,
    // Keep sampling deterministic: with the default temperature the model
    // randomly switches output formatting, which looked like flaky failures.
    options: { temperature: 0 },
  });

  log(`Prompt:\n${promptText}`);

  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const isHttps = parsedUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body).toString(),
    };

    if (config.apiKey) {
      headers["Authorization"] = `Bearer ${config.apiKey}`;
    }

    const req = transport.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname,
        method: "POST",
        headers,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 400) {
            log(`HTTP ${res.statusCode}: ${data}`);
            reject(new Error(`Ollama API error ${res.statusCode}: ${data}`));
            return;
          }
          try {
            const parsed = JSON.parse(data);
            const response: string = parsed.response ?? "";
            log(`Raw response:\n${response}`);
            resolve(response);
          } catch {
            log(`Invalid JSON from Ollama: ${data}`);
            reject(new Error(`Failed to parse Ollama response: ${data}`));
          }
        });
      }
    );

    req.on("error", (err) => {
      log(`Connection failed: ${err.message}`);
      reject(new OllamaConnectionError(`Connection failed: ${err.message}`));
    });
    if (config.timeoutMs > 0) {
      req.setTimeout(config.timeoutMs, () => {
        log(`Request timed out after ${config.timeoutMs / 1000}s`);
        req.destroy();
        reject(new Error(`Request timed out after ${config.timeoutMs / 1000}s. You can increase this in Settings under "VSTranslate: Ollama Timeout", or set it to -1 to disable the timeout.`));
      });
    }

    req.write(body);
    req.end();
  });
}

export async function translateWithOllama(lines: { line: number; text: string }[]): Promise<LineTranslation[]> {
  const config = getOllamaConfig();
  log(`Request → model=${config.model} endpoint=${config.endpoint} lines=${lines.length}`);

  const response = await callOllama(config, buildPrompt(config.prompt, lines));
  const result = parseTranslationResponse(response);

  // Small models sometimes merge consecutive lines into one numbered line
  // (e.g. when a sentence spans two comment lines), leaving some source lines
  // without a translation. Retry those lines one at a time.
  const missing = lines.filter((l) => !result.some((r) => r.line === l.line));
  if (missing.length > 0) {
    log(`Missing translations for ${missing.length} line(s); retrying individually`);
    for (const line of missing) {
      try {
        const retryResponse = await callOllama(config, buildPrompt(config.prompt, [line]));
        const parsed = parseTranslationResponse(retryResponse);
        const hit = parsed.find((r) => r.line === line.line)
          ?? (parsed.length === 1 ? { line: line.line, text: parsed[0].text } : undefined);
        if (hit) { result.push(hit); }
      } catch (err) {
        log(`Retry for line ${line.line} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    result.sort((a, b) => a.line - b.line);
  }

  log(`Parsed ${result.length}/${lines.length} line(s)`);
  if (result.length === 0 && response.trim().length > 0) {
    log("Warning: response did not match the expected \"N|translated text\" format.");
  }

  return result;
}

/**
 * 逐行产出译文的流式请求。
 *
 * 请求与批量路径完全一样（同一个提示词、同一个模型、同样的温度），
 * 只是打开 stream：响应体每解析出一行就立刻产出，调用方不用等整块返回。
 *
 * 中止（signal）时中断底层的 HTTP 请求并安静地结束迭代 —— 取消不是失败。
 */
export async function* streamTranslations(
  lines: { line: number; text: string }[],
  signal: AbortSignal
): AsyncGenerator<LineTranslation> {
  const config = getOllamaConfig();
  log(`Request → model=${config.model} endpoint=${config.endpoint} lines=${lines.length}`);

  const promptText = buildPrompt(config.prompt, lines);
  const body = JSON.stringify({
    model: config.model,
    prompt: promptText,
    stream: true,
    // Keep sampling deterministic — same reason as in the batch path.
    options: { temperature: 0 },
  });
  log(`Prompt:\n${promptText}`);

  const url = `${config.endpoint}/api/generate`;
  const parsedUrl = new URL(url);
  const isHttps = parsedUrl.protocol === "https:";
  const transport = isHttps ? https : http;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body).toString(),
  };
  if (config.apiKey) {
    headers["Authorization"] = `Bearer ${config.apiKey}`;
  }

  let removeAbortListener = (): void => { /* 没有监听器时什么都不做 */ };

  try {
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = transport.request(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (isHttps ? 443 : 80),
          path: parsedUrl.pathname,
          method: "POST",
          headers,
        },
        (res) => {
          if (res.statusCode && res.statusCode >= 400) {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () => {
              log(`HTTP ${res.statusCode}: ${data}`);
              reject(new Error(`Ollama API error ${res.statusCode}: ${data}`));
            });
            return;
          }
          resolve(res);
        }
      );

      req.on("error", (err) => {
        log(`Connection failed: ${err.message}`);
        reject(new OllamaConnectionError(`Connection failed: ${err.message}`));
      });
      if (config.timeoutMs > 0) {
        req.setTimeout(config.timeoutMs, () => {
          log(`Request timed out after ${config.timeoutMs / 1000}s`);
          req.destroy();
          reject(new Error(`Request timed out after ${config.timeoutMs / 1000}s. You can increase this in Settings under "VSTranslate: Ollama Timeout", or set it to -1 to disable the timeout.`));
        });
      }

      // 中止：中断底层请求，响应流随即结束。
      const onAbort = (): void => { req.destroy(); };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      removeAbortListener = (): void => { signal.removeEventListener("abort", onAbort); };

      req.write(body);
      req.end();
    });

    const parser = createStreamingTranslationParser();
    // 响应体的 UTF-8 字符可能被切在两个数据块之间 —— 解码器负责把它们拼回来。
    const decoder = new StringDecoder("utf8");

    for await (const chunk of response) {
      const text = decoder.write(chunk as Buffer);
      if (!text) { continue; }
      for (const translation of parser.push(text)) {
        yield translation;
      }
    }
    const tail = decoder.end();
    for (const translation of parser.push(tail)) {
      yield translation;
    }
    for (const translation of parser.flush()) {
      yield translation;
    }
  } catch (err) {
    // 中止会打断请求或响应流：取消不是失败，安静地结束迭代。
    if (signal.aborted) {
      log("Request aborted by the caller.");
      return;
    }
    throw err;
  } finally {
    removeAbortListener();
  }
}

// Asks the model to translate the UI words into the language of its own system
// prompt (ADR 0001). Unlike translateWithOllama it does not send the user's
// translationPrompt, because that prompt would force Simplified Chinese.
export async function requestUiLabels(words: { line: number; text: string }[]): Promise<LineTranslation[]> {
  const config = getOllamaConfig();
  log(`UI labels → model=${config.model} endpoint=${config.endpoint} words=${words.length}`);

  const response = await callOllama(config, buildUiLabelPrompt(words));
  const result = parseTranslationResponse(response);

  log(`Parsed ${result.length}/${words.length} UI label(s)`);
  if (result.length === 0 && response.trim().length > 0) {
    log("Warning: UI label response did not match the expected \"N|translated text\" format.");
  }

  return result;
}
