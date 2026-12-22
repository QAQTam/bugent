import { describe, expect, test } from "bun:test";
import {
  CREDENTIAL_SERVICE,
  KeychainCredentialStore,
  MemoryCredentialStore,
  type SecretsBackend,
} from "../src/store/credentials.ts";

describe("credential store", () => {
  test("memory store 按 session + provider 隔离，并支持删除", async () => {
    const store = new MemoryCredentialStore();
    await store.set("s1", "p1", "key-1");
    await store.set("s1", "p2", "key-2");
    await store.set("s2", "p1", "key-3");

    expect(await store.get("s1", "p1")).toBe("key-1");
    expect(await store.get("s1", "p2")).toBe("key-2");
    expect(await store.get("s2", "p1")).toBe("key-3");

    await store.delete("s1", "p1");
    expect(await store.get("s1", "p1")).toBeUndefined();
    expect(await store.get("s1", "p2")).toBe("key-2");
  });

  test("keychain store 通过 SecretsBackend 按 (sessionId, providerId) 存取删", async () => {
    const map = new Map<string, string>();
    const persistSeen: Array<string | undefined> = [];
    const backend: SecretsBackend = {
      async get({ service, name }) {
        return map.get(`${service}/${name}`) ?? null;
      },
      async set({ service, name, value, persist }) {
        persistSeen.push(persist);
        map.set(`${service}/${name}`, value);
      },
      async delete({ service, name }) {
        return map.delete(`${service}/${name}`);
      },
    };

    const store = new KeychainCredentialStore(backend);
    await store.set("s1", "openai", "sk-1");
    await store.set("s2", "openai", "sk-2");

    expect(map.get(`${CREDENTIAL_SERVICE}/s1:openai`)).toBe("sk-1");
    expect(persistSeen).toEqual(["local", "local"]);
    expect(await store.get("s1", "openai")).toBe("sk-1");
    expect(await store.get("s2", "openai")).toBe("sk-2");

    await store.delete("s1", "openai");
    expect(await store.get("s1", "openai")).toBeUndefined();
    expect(await store.get("s2", "openai")).toBe("sk-2");
  });

  test("原生 secrets 抛错时降级到内存存储，恢复后不读陈旧缓存", async () => {
    let fail = true;
    const map = new Map<string, string>();
    const backend: SecretsBackend = {
      async get({ service, name }) {
        if (fail) throw new Error("keyring unavailable");
        return map.get(`${service}/${name}`) ?? null;
      },
      async set({ service, name, value }) {
        if (fail) throw new Error("keyring unavailable");
        map.set(`${service}/${name}`, value);
      },
      async delete({ service, name }) {
        if (fail) throw new Error("keyring unavailable");
        return map.delete(`${service}/${name}`);
      },
    };

    const store = new KeychainCredentialStore(backend);
    await store.set("s1", "anthropic", "mem-key");
    expect(await store.get("s1", "anthropic")).toBe("mem-key");

    // 原生凭据库恢复后写入并删除，不应落回旧的 mem-key
    fail = false;
    await store.set("s1", "anthropic", "native-key");
    expect(await store.get("s1", "anthropic")).toBe("native-key");

    await store.delete("s1", "anthropic");
    expect(await store.get("s1", "anthropic")).toBeUndefined();
  });
});
