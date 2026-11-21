import { browserScriptState } from "./admin-prod-src-browser-state.js";
import { browserScriptReactivation } from "./admin-prod-src-browser-reactivation.js";
import { browserScriptLifecycle } from "./admin-prod-src-browser-lifecycle.js";
import { browserScriptHistory } from "./admin-prod-src-browser-history.js";
import { browserScriptAdminTools } from "./admin-prod-src-browser-admin-tools.js";
import { browserScriptTabs } from "./admin-prod-src-browser-tabs.js";
import { config } from "./admin-prod-src-config.js";
import { browserMessagesPrelude, escapeHtmlAttribute, t } from "./admin-prod-src-i18n.js";
import type { QrAccessType } from "./admin-prod-src-qr-service.js";

function accessTypeTitle(accessType: QrAccessType): string {
  return accessType === "day" ? t("html.day_guest") : t("html.holiday_guest");
}

function accessTypeDuration(accessType: QrAccessType): string {
  return accessType === "day" ? t("msg.24_hours") : t("msg.30_days");
}

function guestPanelHtml(accessType: QrAccessType): string {
  const title = accessTypeTitle(accessType);
  const duration = accessTypeDuration(accessType);

  return `
<section
  class="panel"
  id="panel-${accessType}"
  data-access-type="${accessType}"
  role="tabpanel"
  aria-labelledby="tab-${accessType}"
>
  <article class="card">
    <div class="card-header">
      <h2 class="card-title">
        <span>${title}</span>
        <span class="duration">${duration}</span>
      </h2>
    </div>

    <div class="card-content">
      <div class="qr-box" data-qr-box>
        <p class="placeholder">
          ${t("html.issue_qr_code_show_it_guest")}
        </p>
      </div>

      <div class="guest-state">
        <strong data-guest-title>${t("html.prepare_qr_code")}</strong>
        <p data-guest-message>
          ${t("html.issue_fresh_qr_code_guest")}
        </p>
        <p class="guest-name" data-guest-name></p>
        <p data-guest-countdown></p>
      </div>

      <label class="field-label guest-name-field">
        ${t("html.name_guest")} <span class="optional">optional</span>
        <input
          class="field-input"
          type="text"
          data-host-guest-name
          maxlength="80"
          placeholder="${escapeHtmlAttribute(t("html.e_g_mum"))}"
          autocomplete="off"
        >
      </label>

      <div class="actions">
        <button
          type="button"
          class="primary-button"
          data-issue
        >
          ${t("html.issue_fresh_qr_code")}
        </button>
        <button
          type="button"
          class="secondary-button"
          data-refresh
        >
          ${t("html.refresh_now")}
        </button>
      </div>

      <p class="message" data-message aria-live="polite"></p>
    </div>
  </article>
</section>
`;
}

function historyPanelHtml(): string {
  return `
<section
  class="panel"
  id="panel-history"
  data-history-panel
  role="tabpanel"
  aria-labelledby="tab-history"
>
  <div data-history-list-view>
    <div class="history-controls">
      <label class="field-label">
        ${t("html.search_2")}
        <input
          class="field-input"
          type="search"
          data-history-query
          placeholder="${escapeHtmlAttribute(t("html.name_phone_e_mail_id_mac"))}"
          autocomplete="off"
        >
      </label>

      <label class="field-label">
        ${t("html.method")}
        <select class="field-select" data-history-method>
          <option value="">${t("html.all_methods")}</option>
          <option value="qr">${t("html.qr_code")}</option>
          <option value="email">${t("html.e_mail_otp")}</option>
          <option value="sms">SMS OTP</option>
        </select>
      </label>

      <label class="field-label">
        ${t("html.access_type")}
        <select class="field-select" data-history-access-type>
          <option value="">${t("html.all_types")}</option>
          <option value="day">${t("html.day_guest")}</option>
          <option value="holiday">${t("html.holiday_guest")}</option>
        </select>
      </label>

      <label class="field-label">
        ${t("html.status")}
        <select class="field-select" data-history-status>
          <option value="">${t("html.all_statuses")}</option>
          <option value="available">${t("html.qr_code_ready")}</option>
          <option value="reserved">${t("html.pairing_in_progress")}</option>
          <option value="active">${t("html.wi_fi_access_valid")}</option>
          <option value="verified">${t("html.confirmed_no_wi_fi_yet")}</option>
          <option value="pending">${t("html.confirmation_pending")}</option>
          <option value="expired">${t("html.expired")}</option>
          <option value="failed">${t("html.failed")}</option>
          <option value="revoked">${t("html.revoked")}</option>
          <option value="replaced">${t("html.qr_code_replaced")}</option>
        </select>
      </label>

      <button
        type="button"
        class="secondary-button"
        data-history-refresh
      >
        ${t("html.refresh")}
      </button>
    </div>

    <p class="message" data-history-message aria-live="polite"></p>
    <div class="history-list" data-history-list></div>
  </div>

  <div data-history-detail-view hidden>
    <button
      type="button"
      class="secondary-button detail-back"
      data-history-back
    >
      ${t("html.back_history")}
    </button>

    <article class="card">
      <div class="card-header">
        <h2 class="card-title">
          <span data-detail-title>${t("html.history_entry")}</span>
          <span class="badge" data-detail-status>—</span>
        </h2>
      </div>

      <div class="card-content">
        <details class="admin-tools" data-admin-tools>
          <summary><span>${t("html.admin_functions")}</span><span class="admin-tools-status" data-admin-tools-status role="status" aria-live="polite"></span></summary>
          <div class="admin-tools-body">
            <div class="admin-tool-tabs" role="tablist" aria-label="${escapeHtmlAttribute(t("html.admin_functions"))}">
              <button type="button" class="admin-tool-tab" id="admin-tab-name" data-admin-tool="name" role="tab" aria-controls="admin-pane-name" aria-selected="true">${t("html.name")}</button>
              <button type="button" class="admin-tool-tab" id="admin-tab-access" data-admin-tool="access" role="tab" aria-controls="admin-pane-access" aria-selected="false" tabindex="-1">${t("html.access")}</button>
              <button type="button" class="admin-tool-tab" id="admin-tab-revoke" data-admin-tool="revoke" role="tab" aria-controls="admin-pane-revoke" aria-selected="false" tabindex="-1">${t("html.lock")}</button>
              <button type="button" class="admin-tool-tab" id="admin-tab-delete" data-admin-tool="delete" role="tab" aria-controls="admin-pane-delete" aria-selected="false" tabindex="-1">${t("html.delete")}</button>
            </div>
            <div data-admin-panels>
              <div class="admin-tool-pane" id="admin-pane-name" data-admin-pane="name" role="tabpanel" aria-labelledby="admin-tab-name" hidden></div>
              <div class="admin-tool-pane" id="admin-pane-access" data-admin-pane="access" role="tabpanel" aria-labelledby="admin-tab-access" hidden></div>
            </div>
          </div>
        </details>
        <section class="detail-section" data-holiday-approval hidden>
          <h3>${t("html.holiday_approval_title")}</h3>
          <p data-holiday-info></p>
          <p data-holiday-preview></p>
          <div class="button-row">
            <button type="button" class="primary-button" data-holiday-approve disabled>${t("html.holiday_approve")}</button>
            <button type="button" class="secondary-button" data-holiday-reject disabled>${t("html.holiday_reject")}</button>
          </div>
          <p class="message" data-holiday-message role="status" aria-live="polite"></p>
        </section>
        <section class="detail-section" data-access-reactivation hidden>
          <h3>${t("html.reactivate_expired_guest")}</h3>
          <p>${t("html.only_automatically_expired_guests_within_10")}</p>
          <label class="field-label">${t("html.new_access_duration")}
            <select class="field-select" data-reactivation-hours>
              <option value="24" selected>${t("html.24_hours")}</option>
              <option value="120">${t("html.5_days")}</option>
              <option value="240">${t("html.10_days")}</option>
              <option value="360">${t("html.15_days")}</option>
              <option value="480">${t("html.20_days")}</option>
              <option value="600">${t("html.25_days")}</option>
              <option value="720">${t("html.30_days")}</option>
            </select>
          </label>
          <p data-reactivation-preview></p>
          <button type="button" class="primary-button" data-reactivation-button disabled>${t("html.reactivate_guest")}</button>
          <p class="message" data-reactivation-message role="status" aria-live="polite"></p>
        </section>
        <section class="detail-section" data-access-extension hidden>
          <h3>${t("html.extend_wi_fi_access")}</h3>
          <p data-access-extension-current></p>
          <label class="field-label">${t("html.extend_by")}
            <select class="field-select" data-access-extension-hours>
              <option value="24" selected>${t("html.24_hours")}</option>
              <option value="120">${t("html.5_days")}</option>
              <option value="240">${t("html.10_days")}</option>
              <option value="360">${t("html.15_days")}</option>
              <option value="480">${t("html.20_days")}</option>
              <option value="600">${t("html.25_days")}</option>
              <option value="720">${t("html.30_days")}</option>
            </select>
          </label>
          <p data-access-extension-preview></p>
          <button type="button" class="primary-button" data-access-extension-button disabled>${t("html.extend_access")}</button>
          <p class="message" data-access-extension-message role="status" aria-live="polite"></p>
        </section>
        <section class="detail-section" data-access-revocation hidden>
          <h3>${t("html.revoke_wi_fi_access")}</h3>
          <p>${t("html.ends_access_all_devices_registration_history")}</p>
          <p data-access-revocation-status role="status" aria-live="polite"></p>
          <button type="button" class="secondary-button" data-access-revocation-button>${t("html.lock_all_devices")}</button>
          <button type="button" class="secondary-button" data-guest-deletion-button>${t("html.delete_guest_permanently_2")}</button>
          <p>${t("html.deleting_removes_guest_registration_devices_otps")}</p>
        </section>
        <section class="detail-section">
          <h3>${t("html.registration_amp_token_details")}</h3>
          <dl class="details">
            <div class="detail">
              <dt>${t("html.method")}</dt>
              <dd data-detail-field="method">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.name")}</dt>
              <dd data-detail-field="fullName">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.e_mail")}</dt>
              <dd data-detail-field="email">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.phone")}</dt>
              <dd data-detail-field="phone">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.registration_id")}</dt>
              <dd data-detail-field="registrationId">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.token_id")}</dt>
              <dd data-detail-field="tokenId">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.original_access")}</dt>
              <dd data-detail-field="accessType">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.current_total_duration")}</dt>
              <dd data-detail-field="accessDuration">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.status")}</dt>
              <dd data-detail-field="tokenStatus">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.created_on")}</dt>
              <dd data-detail-field="tokenCreatedAt">—</dd>
            </div>
            <div class="detail">
              <dt data-detail-expiry-label>${t("html.valid_until")}</dt>
              <dd data-detail-field="tokenExpiresAt">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.confirmed_redeemed_at")}</dt>
              <dd data-detail-field="consumedAt">—</dd>
            </div>
          </dl>
        </section>

        <section class="detail-section" data-sms-challenge hidden></section>
        <section
          class="detail-section"
          data-host-guest-name-section
          hidden
        >
          <h3>${t("html.edit_name")}</h3>
          <div class="name-editor">
            <label class="field-label">
              ${t("html.name_guest")} <span class="optional">optional</span>
              <input
                class="field-input"
                type="text"
                data-host-guest-name-editor
                maxlength="80"
                placeholder="${escapeHtmlAttribute(t("html.e_g_mum"))}"
                autocomplete="off"
              >
            </label>

            <div class="name-editor-actions">
              <button
                type="button"
                class="primary-button"
                data-host-guest-name-save
              >
                ${t("html.save")}
              </button>
              <button
                type="button"
                class="secondary-button"
                data-host-guest-name-clear
              >
                ${t("html.remove_name")}
              </button>
            </div>

            <p
              class="message"
              data-host-guest-name-message
              aria-live="polite"
            ></p>
          </div>
        </section>

        <section class="detail-section" data-client-details>
          <h3>${t("html.pairing_amp_client_details")}</h3>
          <dl class="details">
            <div class="detail">
              <dt>${t("html.session_id")}</dt>
              <dd data-detail-field="pairingSessionId">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.client_mac")}</dt>
              <dd data-detail-field="claimedClientMac">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.client_ip")}</dt>
              <dd data-detail-field="claimedClientIp">—</dd>
            </div>
            <div class="detail">
              <dt>${t("html.device_id")}</dt>
              <dd data-detail-field="claimedDeviceId">—</dd>
            </div>
          </dl>
        </section>
      </div>
    </article>
  </div>
</section>
`;
}

function dashboardHtml(routerMarkup: string = ""): string {
  return `
<div class="tabs" role="tablist" aria-label="${escapeHtmlAttribute(t("html.guest_administration"))}">
  <button
    class="tab"
    id="tab-day"
    type="button"
    role="tab"
    aria-selected="true"
    aria-controls="panel-day"
    data-tab="day"
  >
    ${t("html.day_guest")}
  </button>

  <button
    class="tab"
    id="tab-holiday"
    type="button"
    role="tab"
    aria-selected="false"
    aria-controls="panel-holiday"
    data-tab="holiday"
  >
    ${t("html.holiday_guest")}
  </button>

  <button
    class="tab"
    id="tab-history"
    type="button"
    role="tab"
    aria-selected="false"
    aria-controls="panel-history"
    data-tab="history"
  >
    ${t("html.history")}
  </button>

  ${routerMarkup ? `<button class="tab" id="tab-router" type="button" role="tab"
    aria-selected="false" aria-controls="panel-router" data-tab="router">
    ${t("html.router_database")}
  </button>` : ""}
</div>

${guestPanelHtml("day")}
${guestPanelHtml("holiday")}
${historyPanelHtml()}
${routerMarkup ? `<section class="panel" id="panel-router" data-router-panel role="tabpanel" aria-labelledby="tab-router">
  ${routerMarkup}
</section>` : ""}

<script src="/admin.js"></script>
`;
}

/**
 * Browser code of the dashboard, served as /admin.js (CSP script-src 'self', no inline script).
 * routerScript: router UI (only with superadmin credentials); extraScript: appended modules.
 */
function dashboardBrowserScript(routerScript: string = "", extraScript: string = ""): string {
  return [browserScriptState(routerScript), browserScriptReactivation(), browserScriptLifecycle(), browserScriptHistory(), browserScriptAdminTools(), browserScriptTabs()].join("\n") + `
${routerScript}
${extraScript}
`;
}
export { dashboardBrowserScript, dashboardHtml };
