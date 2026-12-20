/**
 * Runtime helpers for Bun standalone executables.
 *
 * Bun embeds `--asset` files in `/$bunfs`; this module provides lookup helpers
 * for embedded assets such as `system.md`.
 */

export const SYSTEM_PROMPT_ASSET = "system.md";

type EmbeddedFile = Blob & { name: string };

export function embeddedFiles(): readonly EmbeddedFile[] {
  return (Bun.embeddedFiles ?? []) as readonly EmbeddedFile[];
}

export function embeddedFile(name: string): EmbeddedFile | undefined {
  return embeddedFiles().find((file) => file.name === name);
}

export function isStandaloneBugent(): boolean {
  return import.meta.dir.startsWith("/$bunfs/") || embeddedFiles().length > 0;
}

/** Kept as a no-op hook for startup callers now that native sandbox assets are removed. */
export async function prepareStandaloneRuntime(): Promise<Record<string, never>> {
  return {};
}
