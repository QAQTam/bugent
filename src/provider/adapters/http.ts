/**
 * provider adapter 公共网络底座。
 *
 * 这里只放"跟 wire format 无关"的通用能力：SSE 行解析、代理 / TLS 请求会话
 *（基于 Bun 1.5 `Bun.FetchSession`）。各家 wire 格式的知识（消息怎么编码、
 * 流式事件怎么归一化）属于各 adapter 文件，不要往这里挪。
 */

import { readFileSync } from "node:fs";

export type ProviderProxy = string | false;

export interface ProviderTlsConfig {
  rejectUnauthorized?: boolean;
  ca?: string;
  cert?: string;
  key?: string;
  passphrase?: string;
  serverName?: string;
  /** 从文件读取 CA；用于 session profile 的可导出配置。 */
  caFile?: string;
  /** 从文件读取客户端证书。 */
  certFile?: string;
  /** 从文件读取客户端私钥。 */
  keyFile?: string;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/**
 * 把可导出的 *File 字段解析成 Bun.fetch 需要的 PEM 字符串。
 * 私钥/CA 内容不会进入 session profile，只保留文件路径。
 */
export function resolveTlsConfig(tls: ProviderTlsConfig | undefined): ProviderTlsConfig | undefined {
  if (tls === undefined) return undefined;
  const { caFile, certFile, keyFile, ...rest } = tls;
  return {
    ...rest,
    ...(caFile !== undefined ? { ca: readFileSync(caFile, "utf8") } : {}),
    ...(certFile !== undefined ? { cert: readFileSync(certFile, "utf8") } : {}),
    ...(keyFile !== undefined ? { key: readFileSync(keyFile, "utf8") } : {}),
  };
}

/**
 * 为单个 provider client 创建隔离的 `Bun.FetchSession`。
 *
 * - 没显式指定代理（或显式 `false`）且目标为回环地址时，传 `proxy: false`，
 *   不再污染全局 `process.env.NO_PROXY`。
 * - 用户明确给了代理 URL 或 TLS 配置时，作用域严格限定在当前 client。
 */
export function createProviderFetchSession(
  url: string,
  options: { proxy?: ProviderProxy; tls?: ProviderTlsConfig },
): Bun.FetchSession {
  const loopback = isLoopbackHost(new URL(url).hostname);
  const proxy =
    loopback && (options.proxy === undefined || options.proxy === false)
      ? false
      : options.proxy;
  const tls = resolveTlsConfig(options.tls);

  return new Bun.FetchSession({
    ...(proxy !== undefined ? { proxy } : {}),
    ...(tls !== undefined ? { tls } : {}),
  });
}

/** 把 SSE body 切成一行一行的字符串（跨 chunk 缓冲，处理 \r\n）。 */
export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        yield buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) yield buffer.replace(/\r$/, "");
  } finally {
    reader.releaseLock();
  }
}
