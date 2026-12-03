import * as https from "https";
import * as http from "http";
import * as vscode from "vscode";
import { parseTranslationResponse } from "./translationParser";
import type { LineTranslation } from "./translationParser";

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

export function getOllamaConfig(): OllamaConfig {
  const config = vscode.workspace.getConfiguration("vstranslate");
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

    req.on("error", (err) => reject(new Error(`Connection failed: ${err.message}`)));
    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error("Request timed out after 10s while fetching models."));
    });

    req.end();
  });
}

export async function translateWithOllama(lines: { line: number; text: string }[]): Promise<LineTranslation[]> {
  const config = getOllamaConfig();
  const url = `${config.endpoint}/api/generate`;

  const numbered = lines.map((l) => `${l.line}|${l.text}`).join("\n");
  const prompt = config.prompt.includes("{{lines}}")
    ? config.prompt.replace("{{lines}}", numbered)
    : config.prompt + numbered;

  const body = JSON.stringify({
    model: config.model,
    prompt,
    stream: false,
    // Keep sampling deterministic: with the default temperature the model
    // randomly switches output formatting, which looked like flaky failures.
    options: { temperature: 0 },
  });

  log(`Request → model=${config.model} endpoint=${config.endpoint} lines=${lines.length}`);
  log(`Prompt:\n${prompt}`);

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
            const result = parseTranslationResponse(response);
            log(`Parsed ${result.length}/${lines.length} line(s)`);
            if (result.length === 0 && response.trim().length > 0) {
              log("Warning: response did not match the expected \"N|translated text\" format.");
            }
            resolve(result);
          } catch {
            log(`Invalid JSON from Ollama: ${data}`);
            reject(new Error(`Failed to parse Ollama response: ${data}`));
          }
        });
      }
    );

    req.on("error", (err) => {
      log(`Connection failed: ${err.message}`);
      reject(new Error(`Connection failed: ${err.message}`));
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
