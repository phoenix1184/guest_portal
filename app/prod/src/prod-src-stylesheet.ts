import { open } from "node:fs/promises";

const maxCssBytes = 1024 * 1024;

async function readCss(file: string | URL): Promise<string> {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxCssBytes) {
      throw new Error("Stylesheet must be a regular file of at most 1 MiB");
    }
    const buffer = Buffer.alloc(maxCssBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxCssBytes) throw new Error("Stylesheet exceeds 1 MiB");
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    await handle.close();
  }
}

export async function loadPortalStylesheet(
  privateFile: string | URL = process.env.PORTAL_STYLESHEET_FILE?.trim() || "/run/branding/app/custom.css",
  neutralFile: string | URL = new URL("../../../public/portal.css", import.meta.url)
): Promise<{ css: string; source: "private" | "neutral" }> {
  try {
    return { css: await readCss(privateFile), source: "private" };
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  return { css: await readCss(neutralFile), source: "neutral" };
}
