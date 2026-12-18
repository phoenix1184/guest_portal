import { createHash } from "node:crypto";
import type { RequestActor } from "./admin-prod-src-actor.js";
import { browserMessagesPrelude, currentLanguage, t } from "./admin-prod-src-i18n.js";
import { APP_VERSION_LABEL } from "./admin-prod-src-version.js";


export function budgetResetBrowserScript(): string {
  return String.raw`
;(() => {
${browserMessagesPrelude("GUEST_ADMIN_CONFIG")}
  const section = document.querySelector('[data-budget-reset]');
  if (!section) return;
  const button = section.querySelector('[data-budget-reset-button]');
  const message = section.querySelector('[data-budget-reset-message]');
  let armed = null;
  function idle() { armed = null; button.textContent = M("budget_reset_button"); }
  button.addEventListener('click', async () => {
    if (!armed) { button.textContent = M("budget_reset_confirm"); armed = setTimeout(idle, 8000); return; }
    clearTimeout(armed); idle(); button.disabled = true; message.textContent = '';
    try {
      const response = await fetch('/api/maintenance/guest-budgets/reset', { method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Guest-Admin-Action': 'reset-guest-budgets' },
        body: JSON.stringify({ confirmed: true }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.cleared) throw new Error(result.error || M("budget_reset_failed"));
      message.textContent = M("budget_reset_done", { email: result.cleared.email, sms: result.cleared.sms });
    } catch (error) {
      message.textContent = error instanceof Error ? error.message : M("budget_reset_failed");
    } finally { button.disabled = false; }
  });
})();
`;
}

export function accessResumeBrowserScript(): string {
  return String.raw`
;(() => {
${browserMessagesPrelude("GUEST_ADMIN_CONFIG")}
  const view = document.querySelector('[data-history-detail-view]');
  const pane = document.querySelector('[data-admin-pane="revoke"]');
  if (!view || !pane) return;
  const section = document.createElement('section');
  section.className = 'detail-section';
  section.setAttribute('data-access-resume', '');
  const title = document.createElement('h3');
  title.textContent = M("reactivate_registration");
  const note = document.createElement('p');
  note.textContent = M("lifts_manual_lock_original_expiry_date");
  const deadline = document.createElement('p');
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'primary-button';
  button.textContent = M("unlock_with_original_remaining_runtime"); button.disabled = true;
  const message = document.createElement('p');
  message.className = 'message'; message.setAttribute('role', 'status'); message.setAttribute('aria-live', 'polite');
  section.append(title, note, deadline, button, message); pane.append(section);
  const requests = new Map(), refreshed = new Set();
  let selected = null, state = null, fetching = null, busy = false;
  function currentId() {
    const panel = document.querySelector('[data-history-panel]');
    const id = view.querySelector('[data-detail-field="registrationId"]')?.textContent?.trim();
    return !view.hidden && panel?.classList.contains('active') && /^[1-9][0-9]*$/.test(id || '') ? id : null;
  }
  function render() {
    section.hidden = !selected;
    const pending = requests.has(selected);
    const open = ['pending', 'retry_pending', 'needs_review'].includes(state?.operation?.status);
    button.disabled = busy || !state || open || !(state.can_resume || pending);
    const inProgress = busy || ['pending', 'retry_pending'].includes(state?.operation?.status);
    button.setAttribute('aria-busy', String(inProgress));
    button.textContent = busy ? M("requesting_unlock") : state?.operation?.status === 'pending' ? M("waiting_router_restore") : state?.operation?.status === 'retry_pending' ? M("retrying_router_restore") : pending ? M("check_send_same_unlock_request_again") : M("unlock_with_original_remaining_runtime");
    deadline.textContent = state?.expires_at ? M("originally_valid_until") + new Intl.DateTimeFormat(uiLocale, {dateStyle:'short', timeStyle:'medium'}).format(new Date(state.expires_at)) : '';
    if (busy) { message.textContent = M("requesting_unlock"); return; }
    const labels = {pending:M("unlock_requested_router_restore_pending"), retry_pending:M("retrying_router_restore_no_release_confirmed"), needs_review:M("technical_review_required_do_not_unlock"), succeeded:M("registration_unlocked_original_expiry_date_was"), cancelled:M("unlock_cancelled_no_successful_release_confirmed")};
    message.textContent = pending ? M("result_still_unclear_sending_again_uses") : labels[state?.operation?.status] || (state?.can_resume ? M("unlocking_restores_previous_devices_with_their") : M("not_possible_completed_manual_lock_remaining"));
  }
  async function refresh() {
    const id = currentId();
    if (id !== selected) { selected = id; state = null; render(); }
    if (!id || fetching === id) return;
    fetching = id;
    try {
      const response = await fetch('/api/registrations/' + id + '/access-resume', {cache:'no-store'});
      if (!response.ok) throw new Error(M("unlock_status_not_available"));
      const result = await response.json();
      if (selected !== id || currentId() !== id) return;
      state = result; render();
      if (result.operation?.status === 'succeeded' && !refreshed.has(result.operation.id)) {
        refreshed.add(result.operation.id);
        document.querySelector('[data-history-refresh]')?.click();
      }
    } catch {
      if (selected === id) {
        state = null; button.disabled = true;
        button.setAttribute('aria-busy', String(busy));
        button.textContent = busy ? M("requesting_unlock") : M("unlock_with_original_remaining_runtime");
        message.textContent = M("unlock_status_not_available_no_completion");
      }
    } finally { if (fetching === id) fetching = null; }
  }
  button.addEventListener('click', async () => {
    const id = selected;
    if (!id || currentId() !== id || button.disabled || busy || !state) return;
    let request = requests.get(id);
    if (!request) {
      if (!state.can_resume || !window.confirm(M("registration") + id + M("unlock_its_previous_devices_original_expiry"))) return;
      request = {confirmed:true, expectedExpiresAt:state.expires_at, idempotencyKey:crypto.randomUUID()}; requests.set(id, request);
    }
    busy = true; render();
    let error = null;
    try {
      const response = await fetch('/api/registrations/' + id + '/access-resume', {
        method:'POST', cache:'no-store', headers:{'Content-Type':'application/json', 'X-Guest-Admin-Action':'resume-access'}, body:JSON.stringify(request)
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status >= 400 && response.status < 500 && response.status !== 429) requests.delete(id);
        throw new Error(result.error || M("unlock_request_failed"));
      }
      requests.delete(id);
    } catch (failure) { error = failure instanceof Error ? failure.message : M("result_unlock_request_unclear"); }
    finally {
      busy = false; await refresh();
      if (selected === id && error) message.textContent = error + (requests.has(id) ? M("sending_again_uses_same_request_key") : '');
    }
  });
  document.addEventListener('click', () => window.setTimeout(() => { void refresh(); }, 0));
  window.addEventListener('popstate', () => window.setTimeout(() => { void refresh(); }, 0));
  window.setInterval(() => { void refresh(); }, 5000);
  void refresh();
})();
`;
}

export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) => {
      switch (character) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        case "'":
          return "&#39;";
        default:
          return character;
      }
    }
  );
}


type ScriptRequest = { headers: Record<string, string | string[] | undefined> };
type ScriptReply = {
  header(name: string, value: string): unknown;
  removeHeader(name: string): unknown;
  code(statusCode: number): ScriptReply;
  type(contentType: string): ScriptReply;
  send(payload?: string): unknown;
};

/**
 * Sends generated browser code as a script file. "private, no-cache" + ETag: the browser keeps it
 * but asks every time; an unchanged script costs a 304 without body.
 */
export function sendBrowserScript(request: ScriptRequest, reply: ScriptReply, code: string): unknown {
  const etag = `"${createHash("sha256").update(code).digest("base64url").slice(0, 32)}"`;
  reply.header("Cache-Control", "private, no-cache");
  reply.removeHeader("Pragma");
  reply.removeHeader("Expires");
  reply.header("ETag", etag);
  reply.header("X-Content-Type-Options", "nosniff");
  if (request.headers["if-none-match"] === etag) return reply.code(304).send();
  return reply.type("application/javascript; charset=utf-8").send(code);
}

export function page(
  body: string,
  actor: RequestActor,
  autoRefreshSeconds: number
): string {
  const actorText = actor.username
    ? t("html.signed_in_as", { username: escapeHtml(actor.username) })
    : t("msg.access_via_upstream_infrastructure");


  return `<!doctype html>
<html lang="${currentLanguage()}">
<head>
  <meta charset="utf-8">
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1, viewport-fit=cover"
  >
  <meta http-equiv="cache-control" content="no-store">
  <meta http-equiv="pragma" content="no-cache">
  <meta http-equiv="expires" content="0">
  <meta name="referrer" content="no-referrer">
  <title>${t("html.guest_wi_fi_administration")}</title>
  <!-- branding:favicon -->
  <!-- i18n:runtime-config -->
  <link rel="stylesheet" href="/admin.css">
  <link rel="stylesheet" href="/app-version.css">
</head>
<body>
  <main>
    <header>
      <!-- i18n:language-switch -->
      <!-- branding:logo -->
      <p class="eyebrow">${t("html.guest_wi_fi")}</p>
      <h1>${t("html.guest_administration")}</h1>
      <p class="intro">
        ${t("html.issue_accesses_review_operations_in_history")}
      </p>
      <p class="actor">${actorText}</p>${actor.source === "local" ? '\n      <form method="post" action="/logout"><button>Abmelden</button></form>' : ''}
    </header>


    ${body}


    <p class="security-note">
      ${t("html.qr_links_session_data_are_not", { autoRefreshSeconds: autoRefreshSeconds })}
    </p>
  </main>
  <p class="app-version">${APP_VERSION_LABEL}</p>
</body>
</html>`;
}
