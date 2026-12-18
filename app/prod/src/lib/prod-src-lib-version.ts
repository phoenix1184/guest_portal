// Set at build time by esbuild (--define:__APP_VERSION__, value = package.json version). Unbundled test
// builds do not define it and report "dev".
declare const __APP_VERSION__: string | undefined;
export const APP_VERSION: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
export const APP_VERSION_LABEL: string = APP_VERSION === "dev" ? "dev" : "v" + APP_VERSION;
