// Lets modules end their own per-user state when the local admin login logs a user out.
const hooks = new Set<(subject: string) => void>();

export function onAdminLogout(hook: (subject: string) => void): void {
  hooks.add(hook);
}

export function runAdminLogoutHooks(subject: string): void {
  for (const hook of hooks) {
    try { hook(subject); } catch { /* a failing hook must not block the logout */ }
  }
}
