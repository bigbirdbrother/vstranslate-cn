import * as http from "http";
import type { AddressInfo } from "net";
import { requestUiLabels, streamTranslations, translateWithOllama } from "../ollamaClient";
import type { LineTranslation } from "../translationParser";
import { __outputLines, __resetMock, __setConfigValue } from "./__mocks__/vscode";

// ---------------------------------------------------------------------------
// 测试基座：一个假的 Ollama 服务
// ---------------------------------------------------------------------------

/** 服务端收到的请求。 */
interface OllamaRequest {
  prompt: string;
  stream: boolean;
}

/** 服务端对一次请求的回复。 */
interface OllamaReply {
  status?: number;
  /** 流式回复的片段（NDJSON）。 */
  chunks?: string[];
  /** 非流式回复的正文。 */
  body?: string;
  /** true 时只回开头、不结束响应 —— 用来模拟中途卡住。 */
  hang?: boolean;
}

interface FakeOllama {
  url: string;
  requests: OllamaRequest[];
  close(): Promise<void>;
}

/** 启动一个本地 HTTP 服务，用来接住客户端的请求。 */
async function startOllama(
  reply: (request: OllamaRequest, index: number) => OllamaReply
): Promise<FakeOllama> {
  const requests: OllamaRequest[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => { data += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(data) as { prompt: string; stream: boolean };
      const request = { prompt: parsed.prompt, stream: parsed.stream };
      requests.push(request);
      const answer = reply(request, requests.length - 1);
      res.writeHead(answer.status ?? 200, {
        "Content-Type": "application/x-ndjson",
      });
      for (const chunk of answer.chunks ?? []) {
        res.write(chunk);
      }
      if (answer.body !== undefined) {
        res.write(answer.body);
      }
      if (!answer.hang) {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => { resolve(); });
    }),
  };
}

/** 一条 NDJSON 记录。 */
function record(response: string, done = false): string {
  return `${JSON.stringify({ model: "llama3", response, done })}\n`;
}

/** 收集异步迭代器产出的全部译文。 */
async function collect(
  iterable: AsyncIterable<LineTranslation>
): Promise<LineTranslation[]> {
  const result: LineTranslation[] = [];
  for await (const translation of iterable) {
    result.push(translation);
  }
  return result;
}

const LINES = [
  { line: 0, text: "注释0" },
  { line: 1, text: "注释1" },
];

beforeEach(() => {
  __resetMock();
});

// ---------------------------------------------------------------------------
// 缺失行补译
// ---------------------------------------------------------------------------

describe("流式翻译 — 缺失行补译", () => {
  test("流正常结束后，缺失的行被逐行补译，结果照样产出", async () => {
    const ollama = await startOllama((request, index) => {
      if (index === 0) {
        // 流里只有第 1 行 —— 第 0 行缺失。
        return { chunks: [record("1|译文1"), record("", true)] };
      }
      // 补译请求：非流式，只送缺失的那一行。
      return { body: JSON.stringify({ response: "0|补译译文0" }) };
    });
    __setConfigValue("vstranslate.ollamaEndpoint", ollama.url);

    try {
      const controller = new AbortController();
      const translations = await collect(
        streamTranslations(LINES, controller.signal)
      );

      // 补出来的译文与流式译文一样产出。
      expect(translations).toEqual([
        { line: 1, text: "译文1" },
        { line: 0, text: "补译译文0" },
      ]);

      // 补译走的是非流式请求，并且只送缺失的那一行。
      expect(ollama.requests).toHaveLength(2);
      expect(ollama.requests[1].stream).toBe(false);
      expect(ollama.requests[1].prompt).toContain("0|注释0");
      expect(ollama.requests[1].prompt).not.toContain("1|注释1");
    } finally {
      await ollama.close();
    }
  });

  test("补译失败只记日志，不抛错，迭代正常结束", async () => {
    const ollama = await startOllama((request, index) => {
      if (index === 0) {
        return { chunks: [record("1|译文1"), record("", true)] };
      }
      // 补译请求失败。
      return { status: 500, body: "boom" };
    });
    __setConfigValue("vstranslate.ollamaEndpoint", ollama.url);

    try {
      const controller = new AbortController();
      const translations = await collect(
        streamTranslations(LINES, controller.signal)
      );

      // 补译失败的那一行没有译文 —— 控制器会把它标成「翻译失败」。
      expect(translations).toEqual([{ line: 1, text: "译文1" }]);

      // 失败只写日志。
      expect(
        __outputLines().some((line) => line.includes("Retry for line 0 failed"))
      ).toBe(true);
    } finally {
      await ollama.close();
    }
  });

  test("补译被中止时不再补译", async () => {
    const ollama = await startOllama((request, index) => {
      if (index === 0) {
        return { chunks: [record("1|译文1"), record("", true)] };
      }
      return { body: JSON.stringify({ response: "0|补译译文0" }) };
    });
    __setConfigValue("vstranslate.ollamaEndpoint", ollama.url);

    try {
      const controller = new AbortController();
      const generator = streamTranslations(LINES, controller.signal);

      // 先拿到流式的那一行，然后中止。
      const first = await generator.next();
      expect(first.value).toEqual({ line: 1, text: "译文1" });
      controller.abort();

      const rest = await collect(generator);
      expect(rest).toEqual([]);
      expect(ollama.requests).toHaveLength(1);
    } finally {
      await ollama.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 批量路径（手动翻译用的那条）
// ---------------------------------------------------------------------------

describe("批量翻译 — 与流式路径共用同一份请求", () => {
  test("批量路径翻译所有行，缺失的行逐行补译", async () => {
    const ollama = await startOllama((request, index) => {
      if (index === 0) {
        // 只有第 1 行 —— 第 0 行缺失。
        return { body: JSON.stringify({ response: "1|译文1" }) };
      }
      // 补译请求：非流式，只送缺失的那一行。
      return { body: JSON.stringify({ response: "0|补译译文0" }) };
    });
    __setConfigValue("vstranslate.ollamaEndpoint", ollama.url);

    try {
      const result = await translateWithOllama(LINES);

      expect(result).toEqual([
        { line: 0, text: "补译译文0" },
        { line: 1, text: "译文1" },
      ]);
      expect(ollama.requests).toHaveLength(2);
      expect(ollama.requests[0].stream).toBe(false);
      expect(ollama.requests[1].prompt).toContain("0|注释0");
      expect(ollama.requests[1].prompt).not.toContain("1|注释1");
    } finally {
      await ollama.close();
    }
  });

  test("批量路径的补译失败只记日志，不抛错", async () => {
    const ollama = await startOllama((request, index) => {
      if (index === 0) {
        return { body: JSON.stringify({ response: "1|译文1" }) };
      }
      return { status: 500, body: "boom" };
    });
    __setConfigValue("vstranslate.ollamaEndpoint", ollama.url);

    try {
      const result = await translateWithOllama(LINES);

      expect(result).toEqual([{ line: 1, text: "译文1" }]);
      expect(
        __outputLines().some((line) => line.includes("Retry for line 0 failed"))
      ).toBe(true);
    } finally {
      await ollama.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 被围栏与引号包裹的响应（票 #28）
// ---------------------------------------------------------------------------

describe("被围栏与引号包裹的响应", () => {
  test("批量路径：围栏套着整段引号时，末行不多带收引号", async () => {
    const ollama = await startOllama(() => ({
      body: JSON.stringify({ response: '```\n"0|译文0\n1|译文1"\n```' }),
    }));
    __setConfigValue("vstranslate.ollamaEndpoint", ollama.url);

    try {
      const result = await translateWithOllama(LINES);

      expect(result).toEqual([
        { line: 0, text: "译文0" },
        { line: 1, text: "译文1" },
      ]);
    } finally {
      await ollama.close();
    }
  });

  test("占位文案本地化：围栏套着整段引号时，两个词都解析出来", async () => {
    const ollama = await startOllama(() => ({
      body: JSON.stringify({ response: '```\n"1|Translating\n2|Translation failed"\n```' }),
    }));
    __setConfigValue("vstranslate.ollamaEndpoint", ollama.url);

    try {
      const result = await requestUiLabels([
        { line: 1, text: "Translating" },
        { line: 2, text: "Translation failed" },
      ]);

      // 两个词都解析出来 —— 少一个就整对回退写死的中文。
      expect(result).toEqual([
        { line: 1, text: "Translating" },
        { line: 2, text: "Translation failed" },
      ]);
    } finally {
      await ollama.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 流中途失败与超时
// ---------------------------------------------------------------------------

describe("流式翻译 — 中途失败与超时", () => {
  test("服务返回错误状态时迭代抛错", async () => {
    const ollama = await startOllama(() => ({ status: 500, body: "boom" }));
    __setConfigValue("vstranslate.ollamaEndpoint", ollama.url);

    try {
      const controller = new AbortController();
      await expect(
        collect(streamTranslations(LINES, controller.signal))
      ).rejects.toThrow(/500/);
    } finally {
      await ollama.close();
    }
  });

  test("流中途卡住时超时，已经产出的行保留", async () => {
    const ollama = await startOllama(() => ({
      chunks: [record("0|译文0\n")],
      hang: true,
    }));
    __setConfigValue("vstranslate.ollamaEndpoint", ollama.url);
    // 1 秒超时 —— 服务端卡住不动，请求就该超时。
    __setConfigValue("vstranslate.ollamaTimeout", 1);

    try {
      const controller = new AbortController();
      const generator = streamTranslations(LINES, controller.signal);

      // 超时之前产出的那一行已经拿到了。
      const first = await generator.next();
      expect(first.value).toEqual({ line: 0, text: "译文0" });

      // 超时之后迭代以错误结束 —— 控制器据此把没收到的行标成「翻译失败」。
      await expect(generator.next()).rejects.toThrow(/timed out/i);
    } finally {
      await ollama.close();
    }
  });

  test("中止时安静地结束迭代", async () => {
    const ollama = await startOllama(() => ({
      chunks: [record("0|译文0\n")],
      hang: true,
    }));
    __setConfigValue("vstranslate.ollamaEndpoint", ollama.url);

    try {
      const controller = new AbortController();
      const generator = streamTranslations(LINES, controller.signal);

      const first = await generator.next();
      expect(first.value).toEqual({ line: 0, text: "译文0" });

      controller.abort();

      // 取消不是失败：迭代安静结束，不抛错。
      const rest = await collect(generator);
      expect(rest).toEqual([]);

      // 取消不是连接失败：日志里不该出现连接失败的记录。
      expect(
        __outputLines().some((line) => line.includes("Connection failed"))
      ).toBe(false);
    } finally {
      await ollama.close();
    }
  });
});
