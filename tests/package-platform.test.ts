import { describe, expect, test } from "bun:test";
import { packagePlan } from "../scripts/package-platform.ts";

describe("打包平台决策", () => {
  test("所有平台均统一打包为标准单文件可执行程序（无 fork/provider 依赖）", () => {
    const linux = packagePlan("linux");
    expect(linux.binaryName).toBe("bugent");
    expect(linux.assets).toEqual(["src/prompts/system.md"]);

    const win = packagePlan("win32");
    expect(win.binaryName).toBe("bugent.exe");
    expect(win.assets).toEqual(["src/prompts/system.md"]);
    expect(win.runtimeNote).toContain("win32");

    const mac = packagePlan("darwin");
    expect(mac.binaryName).toBe("bugent");
    expect(mac.assets).toEqual(["src/prompts/system.md"]);
  });
});
