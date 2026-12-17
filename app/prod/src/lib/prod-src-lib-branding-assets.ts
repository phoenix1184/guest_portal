import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Optional branding images (logo, favicon), provided by the operator next to custom.css,
 * e.g. /run/branding/app/logo.png and /run/branding/app/favicon.png.
 * Only these fixed names are served - the request never controls the file path.
 */
export type BrandingAssetName = "logo" | "favicon";

export const BRANDING_ASSET_NAMES: readonly BrandingAssetName[] = ["logo", "favicon"];

const CANDIDATES: Record<BrandingAssetName, ReadonlyArray<readonly [string, string]>> = {
  logo: [[".svg", "image/svg+xml"], [".png", "image/png"], [".webp", "image/webp"]],
  favicon: [[".svg", "image/svg+xml"], [".png", "image/png"], [".ico", "image/x-icon"]]
};

export const MAX_BRANDING_ASSET_BYTES = 1024 * 1024;

export type BrandingAsset = { body: Buffer; contentType: string };

export function isBrandingAssetName(value: unknown): value is BrandingAssetName {
  return value === "logo" || value === "favicon";
}

export async function loadBrandingAsset(
  directory: string,
  name: BrandingAssetName
): Promise<BrandingAsset | null> {
  for (const [extension, contentType] of CANDIDATES[name]) {
    const file = path.join(directory, `${name}${extension}`);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size === 0 || info.size > MAX_BRANDING_ASSET_BYTES) continue;
      return { body: await readFile(file), contentType };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
  }
  return null;
}

/** True if a usable branding image exists (without reading it). */
export async function hasBrandingAsset(directory: string, name: BrandingAssetName): Promise<boolean> {
  for (const [extension] of CANDIDATES[name]) {
    try {
      const info = await lstat(path.join(directory, `${name}${extension}`));
      if (info.isFile() && info.size > 0 && info.size <= MAX_BRANDING_ASSET_BYTES) return true;
    } catch {
      // not present
    }
  }
  return false;
}

/**
 * Replaces the optional markers in a page:
 *   <!-- branding:favicon -->  ->  favicon link   (only if a favicon exists)
 *   <!-- branding:logo -->     ->  logo image     (only if a logo exists)
 * Without branding images the markers are simply removed.
 */
export function applyBrandingMarkers(html: string, present: { logo: boolean; favicon: boolean }): string {
  return html
    .replace("<!-- branding:favicon -->", present.favicon ? '<link rel="icon" href="/branding/favicon">' : "")
    .replace("<!-- branding:logo -->", present.logo ? '<img class="brand-logo" src="/branding/logo" alt="">' : "");
}

/** Response headers for a branding image; SVGs get their own restrictive CSP. */
export function brandingAssetHeaders(asset: BrandingAsset): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": asset.contentType,
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff"
  };
  if (asset.contentType === "image/svg+xml") {
    headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  }
  return headers;
}
