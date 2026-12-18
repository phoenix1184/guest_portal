// Set at build time by esbuild (--define:__APP_VERSION__, value = package.json version). Unbundled test
// builds do not define it and report "dev".
declare const __APP_VERSION__: string | undefined;
export const APP_VERSION: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
export const APP_VERSION_LABEL: string = APP_VERSION === "dev" ? "dev" : "v" + APP_VERSION;
// Appended to whichever stylesheet is served: a private branding file replaces the neutral one completely.
export const APP_VERSION_CSS: string = "\n" + '.app-version { margin: 20px 0 0; padding: 0 16px calc(12px + env(safe-area-inset-bottom)); text-align: center; font-size: .75rem; color: var(--muted); opacity: .7; }\\n';
