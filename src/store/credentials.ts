/**
 * API key 凭据存储。
 *
 * 优先通过 `Bun.secrets` 直连操作系统原生安全存储：
 *   - macOS: Keychain
 *   - Windows: Credential Manager（`persist: "local"`，仅本机可见）
 *   - Linux: libsecret（GNOME Keyring / KDE Wallet）
 *
 * 原生凭据存储不可用或调用失败（如无桌面的 headless Linux）时降级到进程内
 * memory store；绝不把 API key 写进 SQLite 或项目文件。
 */

export type CredentialStoreKind = "keychain" | "memory";

export interface CredentialStore {
  readonly kind: CredentialStoreKind;
  get(sessionId: string, providerId: string): Promise<string | undefined>;
  set(sessionId: string, providerId: string, secret: string): Promise<void>;
  delete(sessionId: string, providerId: string): Promise<void>;
}

export const CREDENTIAL_SERVICE = "bugent";

function account(sessionId: string, providerId: string): string {
  return `${sessionId}:${providerId}`;
}

/** 注入点：与 `Bun.secrets` 同构，便于单测断言 service/name 维度。 */
export interface SecretsBackend {
  get(options: { service: string; name: string }): Promise<string | null>;
  set(options: {
    service: string;
    name: string;
    value: string;
    persist?: "local" | "enterprise";
  }): Promise<void>;
  delete(options: { service: string; name: string }): Promise<boolean>;
}

export class MemoryCredentialStore implements CredentialStore {
  readonly kind = "memory" as const;
  #values = new Map<string, string>();

  async get(sessionId: string, providerId: string): Promise<string | undefined> {
    return this.#values.get(account(sessionId, providerId));
  }

  async set(sessionId: string, providerId: string, secret: string): Promise<void> {
    this.#values.set(account(sessionId, providerId), secret);
  }

  async delete(sessionId: string, providerId: string): Promise<void> {
    this.#values.delete(account(sessionId, providerId));
  }
}

export class KeychainCredentialStore implements CredentialStore {
  readonly kind = "keychain" as const;
  #fallback = new MemoryCredentialStore();
  #backend: SecretsBackend;

  constructor(backend: SecretsBackend = Bun.secrets) {
    this.#backend = backend;
  }

  async get(sessionId: string, providerId: string): Promise<string | undefined> {
    try {
      const value = await this.#backend.get({
        service: CREDENTIAL_SERVICE,
        name: account(sessionId, providerId),
      });
      if (value !== null && value.length > 0) {
        return value;
      }
    } catch {
      // fall through to memory
    }
    return this.#fallback.get(sessionId, providerId);
  }

  async set(sessionId: string, providerId: string, secret: string): Promise<void> {
    try {
      await this.#backend.set({
        service: CREDENTIAL_SERVICE,
        name: account(sessionId, providerId),
        value: secret,
        persist: "local",
      });
      // 原生存储成功后清掉旧的降级缓存，避免后续原生删除后读到陈旧内存值。
      await this.#fallback.delete(sessionId, providerId);
      return;
    } catch {
      // fall through to memory
    }
    await this.#fallback.set(sessionId, providerId, secret);
  }

  async delete(sessionId: string, providerId: string): Promise<void> {
    try {
      await this.#backend.delete({
        service: CREDENTIAL_SERVICE,
        name: account(sessionId, providerId),
      });
    } catch {
      // ignore: delete is best-effort
    }
    await this.#fallback.delete(sessionId, providerId);
  }
}

export function createCredentialStore(): CredentialStore {
  return new KeychainCredentialStore();
}
