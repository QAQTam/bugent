/**
 * 项目级配置已收敛为纯 TOML（不再动态 import `.ts/.js/.mjs`）。
 *
 *   - `./bugent.config.toml` 与 `./.bugent/config.toml` 可直接加载，无需确认门；
 *   - 旧的 `bugent.config.ts` 会被忽略（避免任意代码执行，同时解锁 AOT `--trim`）。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.ts";

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("项目级纯 TOML 配置", () => {
  test("加载 ./bugent.config.toml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bugent-cfg-toml-"));
    const home = await mkdtemp(join(tmpdir(), "bugent-cfg-home-"));
    dirs.push(dir, home);
    await writeFile(
      join(dir, "bugent.config.toml"),
      `model = "proj-model"\n\n[[providers]]\nid = "mock"\nwire = "mock"\n`,
      "utf8",
    );

    const loaded = await loadConfig({ cwd: dir, home, noCreate: true });
    expect(loaded.source).toContain("bugent.config.toml");
    expect(loaded.config.model).toBe("proj-model");
  });

  test("加载 ./.bugent/config.toml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bugent-cfg-dot-"));
    const home = await mkdtemp(join(tmpdir(), "bugent-cfg-home-"));
    dirs.push(dir, home);
    await mkdir(join(dir, ".bugent"), { recursive: true });
    await writeFile(
      join(dir, ".bugent", "config.toml"),
      `model = "dot-model"\n\n[[providers]]\nid = "mock"\nwire = "mock"\n`,
      "utf8",
    );

    const loaded = await loadConfig({ cwd: dir, home, noCreate: true });
    expect(loaded.source).toContain("config.toml");
    expect(loaded.config.model).toBe("dot-model");
  });

  test("忽略 bugent.config.ts，不执行任意代码", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bugent-cfg-ts-"));
    const home = await mkdtemp(join(tmpdir(), "bugent-cfg-home-"));
    dirs.push(dir, home);
    await writeFile(
      join(dir, "bugent.config.ts"),
      `throw new Error("should never execute");\n`,
      "utf8",
    );

    const loaded = await loadConfig({ cwd: dir, home, noCreate: true });
    expect(loaded.source).toBe("环境变量");
  });
});
