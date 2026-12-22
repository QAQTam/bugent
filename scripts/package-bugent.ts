#!/usr/bin/env bun
/**
 * Build the standalone Bugent executable with embedded system prompt.
 */

import { chmod, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { packagePlan } from "./package-platform.ts";

const repoRoot = resolve(import.meta.dir, "..");
const packageJson = (await Bun.file(join(repoRoot, "package.json")).json()) as {
  version?: unknown;
};
// 版本只有一个来源（package.json）；写死一个兜底值的话，发版时忘了改就会
// 打包出一个版本号对不上的归档，而且没人会注意到。
if (typeof packageJson.version !== "string" || packageJson.version.length === 0) {
  throw new Error("package.json 缺少 version，无法确定发布版本号");
}
const version = packageJson.version;
const platform = process.platform;
const arch = process.arch;
const plan = packagePlan(platform);
const artifactName = `bugent-${version}-${platform}-${arch}`;
const outputRoot = resolve(process.env.BUGENT_OUTPUT ?? join(repoRoot, "dist", "bugent"));
const staging = join(outputRoot, `.staging-${process.pid}`);
const packageRoot = join(staging, artifactName);
const releaseRoot = join(outputRoot, artifactName);
const binaryPath = join(packageRoot, plan.binaryName);
const releaseBinaryPath = join(releaseRoot, plan.binaryName);
const archivePath = join(outputRoot, `${artifactName}.tar.gz`);

function run(
  command: readonly string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): { stdout: string; stderr: string } {
  const result = Bun.spawnSync({
    cmd: command,
    cwd: options.cwd ?? repoRoot,
    ...(options.env !== undefined ? { env: options.env } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `${command.join(" ")} failed (${result.exitCode}):\n` +
        `${result.stderr.toString()}\n${result.stdout.toString()}`,
    );
  }
  return {
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

async function sha256(path: string): Promise<string> {
  return new Bun.CryptoHasher("sha256")
    .update(await readFile(path))
    .digest("hex");
}

async function verifyPackage(): Promise<{
  versionOutput: string;
  mockOutput: string;
}> {
  const verifyRoot = join(staging, "verify");
  const verifyHome = join(verifyRoot, "home");
  const workspace = join(verifyRoot, "workspace");
  const configDir = join(verifyHome, ".bugent");
  await mkdir(configDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(configDir, "config.toml"),
    `model = "echo"

[[providers]]
id = "mock"
endpoint = "mock"
`,
    "utf8",
  );

  // HOME 让被测二进制把配置/会话库/运行时缓存都落在临时目录里。
  // Windows 上 os.homedir() 读 USERPROFILE，所以两个都给上。
  const env = { ...process.env, HOME: verifyHome, USERPROFILE: verifyHome };
  const versionOutput = run([binaryPath, "--version"], { cwd: workspace, env }).stdout.trim();
  const mockOutput = run(
    [
      binaryPath,
      "--mock",
      "--no-persist",
      "--mode",
      "no-sandbox",
      "-p",
      "package probe",
    ],
    { cwd: workspace, env },
  ).stdout.trim();
  if (!versionOutput.includes(version)) {
    throw new Error(`--version 输出与版本号不符：${JSON.stringify(versionOutput)}`);
  }
  if (!mockOutput.includes("package probe")) {
    throw new Error(`mock 冒烟输出异常：${JSON.stringify(mockOutput)}`);
  }
  return { versionOutput, mockOutput };
}

const buildRuntime = process.execPath;

await rm(staging, { recursive: true, force: true });
await mkdir(packageRoot, { recursive: true });

const assetPaths = plan.assets.map((relative) => join(repoRoot, relative));
for (const asset of assetPaths) {
  if (!existsSync(asset)) throw new Error(`缺少要嵌入的资产：${asset}`);
}

// 交给 Bun 决定要不要补 `.exe`：Windows 上它自己会加，写死 `bugent.exe` 可能
// 变成 `bugent.exe.exe`。编完再按实际落盘的名字归一。
//
// `--aot` 或 `BUGENT_AOT=1` 启用 Bun 1.5+ AOT 机器码编译（需要目标平台本地构建）。
// `--trim` 或 `BUGENT_TRIM=1` 启用实验性运行时裁剪（移除未调用的 Bun/Node API）。
// 项目配置已收敛为纯 TOML，不再需要 `--aot-allow-code-from-disk`。
const useAot = process.argv.includes("--aot") || process.env.BUGENT_AOT === "1";
const useTrim = process.argv.includes("--trim") || process.env.BUGENT_TRIM === "1";
const compileTarget = join(packageRoot, "bugent");
run([
  process.execPath,
  "build",
  join(repoRoot, "src", "index.ts"),
  "--compile",
  ...(useAot ? ["--aot"] : []),
  ...(useTrim ? ["--trim"] : []),
  `--compile-executable-path=${process.execPath}`,
  "--minify",
  `--outfile=${compileTarget}`,
  ...assetPaths.map((asset) => `--asset=${asset}`),
]);
const produced = existsSync(compileTarget) ? compileTarget : `${compileTarget}.exe`;
if (!existsSync(produced)) throw new Error(`编译产物不存在：${compileTarget}`);
if (produced !== binaryPath) await rename(produced, binaryPath);
// Windows 没有 POSIX 权限位；chmod 在那边只影响只读标记，跳过更省事
if (platform !== "win32") await chmod(binaryPath, 0o755);

const binarySha256 = await sha256(binaryPath);
await writeFile(join(packageRoot, "VERSION"), `${version}\n`, "utf8");
await writeFile(
  join(packageRoot, "README.txt"),
  `bugent ${version}\n\n` + `${plan.runtimeNote}\n` + `Run: ./${plan.binaryName} --help\n`,
  "utf8",
);
await writeFile(
  join(packageRoot, "manifest.json"),
  `${JSON.stringify(
    {
      name: "bugent",
      version,
      platform,
      arch,
      executable: plan.binaryName,
      sha256: binarySha256,
      aot: useAot,
      trim: useTrim,
      buildRuntime: {
        executable: buildRuntime,
        version: run([buildRuntime, "--version"]).stdout.trim(),
      },
      embedded: {
        systemPrompt: basename(assetPaths[0]!),
      },
    },
    null,
    2,
  )}\n`,
  "utf8",
);

const verification = await verifyPackage();
await mkdir(outputRoot, { recursive: true });
await Bun.Archive.write(
  archivePath,
  {
    [`${artifactName}/${plan.binaryName}`]: {
      data: Bun.file(binaryPath),
      mode: 0o755,
    },
    [`${artifactName}/VERSION`]: {
      data: Bun.file(join(packageRoot, "VERSION")),
      mode: 0o644,
    },
    [`${artifactName}/README.txt`]: {
      data: Bun.file(join(packageRoot, "README.txt")),
      mode: 0o644,
    },
    [`${artifactName}/manifest.json`]: {
      data: Bun.file(join(packageRoot, "manifest.json")),
      mode: 0o644,
    },
  },
  { compress: "gzip" },
);
const archiveSha256 = await sha256(archivePath);
await writeFile(`${archivePath}.sha256`, `${archiveSha256}  ${basename(archivePath)}\n`, "utf8");

await rm(releaseRoot, { recursive: true, force: true });
await cp(packageRoot, releaseRoot, { recursive: true });
await rm(staging, { recursive: true, force: true });

console.log(
  JSON.stringify(
    {
      binary: releaseBinaryPath,
      archive: archivePath,
      sha256: archiveSha256,
      binarySha256,
      verification,
    },
    null,
    2,
  ),
);
