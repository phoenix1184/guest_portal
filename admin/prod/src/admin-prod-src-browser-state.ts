// Part 1/6 of the dashboard browser script (/admin.js); parts are joined with a newline.
import { config } from "./admin-prod-src-config.js";
import { browserMessagesPrelude, t } from "./admin-prod-src-i18n.js";

export function browserScriptState(routerScript: string): string {
  return `  (() => {
${browserMessagesPrelude("GUEST_ADMIN_CONFIG")}
    const refreshSeconds = ${config.qr.autoRefreshSeconds};
    const guestWifiSsid = ${JSON.stringify(
      process.env.GUEST_WIFI_SSID?.trim() || t("html.guest_wifi_default")
    ).replace(/</g, "\\u003c")};
    const guestAccessTypes = ["day", "holiday"];
    const guestState = new Map();
    // Keep status bound to the QR actually displayed in this page.
    // Never restore another guest from the latest history entry on reload.
    const availableTabs = ${JSON.stringify(routerScript ? ["day", "holiday", "history", "router"] : ["day", "holiday", "history"])};
    const displayedQrTokenIds = new Map();
    let currentTab = "day";
    let historyTimer = null;
    let selectedHistoryId = null;
    const historyItemsById = new Map();
    let revocationRegistrationId = null;
    let revocationStatus = null;
    let revocationOperationType = null;
    let revocationBusy = false;
    let extensionState = null;
    let extensionRegistrationId = null;
    let extensionBusy = false;
    let adminDetailLifecycle = null;
    let activeAdminTool = "name";
    let extensionRequest = null;
    let extensionRefreshSequence = 0;
    const extensionSection = document.querySelector("[data-access-extension]");
    const extensionSelect = extensionSection.querySelector("[data-access-extension-hours]");
    const extensionButton = extensionSection.querySelector("[data-access-extension-button]");
    const extensionMessage = extensionSection.querySelector("[data-access-extension-message]");

    function renderExtensionState() {
      const state = extensionState;
      const operation = state?.operation;
      const open = operation && ["pending", "retry_pending", "needs_review"].includes(operation.status);
      const eligible = state && state.status === "verified" && !state.access_revoked_at &&
        state.has_active_access && new Date(state.expires_at).getTime() > Date.now();
      extensionButton.disabled = extensionBusy || !eligible || !!open;
      extensionSelect.disabled = extensionBusy || !eligible || !!open || !!extensionRequest;
      const inProgress = extensionBusy || !!operation && ["pending", "retry_pending"].includes(operation.status);
      extensionButton.setAttribute("aria-busy", String(inProgress));
      extensionButton.textContent = extensionBusy ? M("requesting_extension") : operation?.status === "pending" ? M("waiting_router_reconciliation") : operation?.status === "retry_pending" ? M("retrying_router_reconciliation") : extensionRequest ? M("check_send_request_again") : M("extend_access");
      extensionSection.querySelector("[data-access-extension-current]").textContent =
        state?.expires_at ? M("currently_valid_until") + formatDate(state.expires_at) : M("loading_expiry_date");
      extensionSection.querySelector("[data-access-extension-preview]").textContent = eligible
        ? M("new_expiry_date") + formatDate(new Date(new Date(state.expires_at).getTime() + Number(extensionSelect.value) * 3600000).toISOString())
        : "";
      renderAdminTools();
      if (extensionBusy) return;
      const labels = {
        pending: M("extension_requested_router_reconciliation_pending"),
        retry_pending: M("retrying_router_reconciliation_extension_not_completed"),
        needs_review: M("extension_needs_technical_review_do_not"),
        succeeded: M("access_extended_successfully_router_reconciliation_confirmed"),
        cancelled: M("extension_was_cancelled")
      };
      extensionMessage.textContent = extensionRequest
        ? M("outcome_request_still_unclear_sending_again")
        : operation ? labels[operation.status] || M("status_unknown")
        : eligible ? M("chosen_duration_added_existing_expiry_date")
        : M("access_cannot_be_extended_at_moment");
    }

    async function refreshExtensionState() {
      const id = extensionRegistrationId;
      if (!id) return;
      const sequence = ++extensionRefreshSequence;
      try {
        const response = await fetch("/api/registrations/" + id + "/access-extension", { cache: "no-store" });
        if (!response.ok) throw new Error(M("extension_status_not_available"));
        const state = await response.json();
        if (id !== extensionRegistrationId || sequence !== extensionRefreshSequence) return;
        extensionState = state;
        renderExtensionState();
      } catch {
        if (id === extensionRegistrationId && sequence === extensionRefreshSequence) {
          extensionState = null;
          extensionButton.disabled = true;
          extensionButton.setAttribute("aria-busy", String(extensionBusy));
          extensionButton.textContent = extensionBusy ? M("requesting_extension") : M("extend_access");
          extensionSelect.disabled = true;
          extensionMessage.textContent = M("extension_status_not_available_try_again");
        }
      }
    }

    function selectExtensionRegistration(id) {
      extensionRegistrationId = id || null;
      extensionRefreshSequence++;
      extensionState = null;
      extensionRequest = null;
      extensionSelect.value = "24";
      extensionSection.hidden = !extensionRegistrationId;
      renderExtensionState();
      if (extensionRegistrationId) void refreshExtensionState();
    }

    extensionSelect.addEventListener("change", renderExtensionState);
    extensionButton.addEventListener("click", async () => {
      const id = extensionRegistrationId;
      if (!id || !extensionState || extensionBusy || extensionButton.disabled) return;
      const durationHours = Number(extensionSelect.value);
      const newExpiry = new Date(new Date(extensionState.expires_at).getTime() + durationHours * 3600000).toISOString();
      if (!extensionRequest && !window.confirm(M("extend_access_all_currently_valid_devices") +
          (durationHours === 24 ? M("24_hours") : durationHours / 24 + M("days")) +
          M("previously") + formatDate(extensionState.expires_at) + M("new_label") + formatDate(newExpiry))) return;
      extensionRequest = extensionRequest || {
        confirmed: true, durationHours, expectedExpiresAt: extensionState.expires_at,
        idempotencyKey: crypto.randomUUID()
      };
      const submittedRequest = extensionRequest;
      extensionBusy = true;
      renderExtensionState();
      extensionMessage.textContent = M("requesting_extension");
      try {
        const response = await fetch("/api/registrations/" + id + "/access-extension", {
          method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Guest-Admin-Action": "extend-access" },
          body: JSON.stringify(submittedRequest)
        });
        const result = await response.json();
        if (!response.ok) {
          if (response.status >= 400 && response.status < 500 && extensionRequest === submittedRequest) extensionRequest = null;
          throw new Error(result.error || M("extension_could_not_be_requested"));
        }
        if (extensionRequest === submittedRequest) extensionRequest = null;
      } catch (error) {
        window.alert(error instanceof Error ? error.message : M("outcome_extension_request_unclear"));
      } finally {
        extensionBusy = false;
        if (id === extensionRegistrationId) await refreshExtensionState();
        else renderExtensionState();
      }
    });
    window.setInterval(() => {
      if (!document.querySelector("[data-history-detail-view]").hidden) void refreshExtensionState();
    }, 5000);

    // 30-day request: approval or rejection by the administrator (holiday-approval API)
    let holidayRegistrationId = null;
    let holidayState = null;
    let holidayBusy = false;
    let holidayRequest = null;
    let holidaySequence = 0;
    const holidaySection = document.querySelector("[data-holiday-approval]");
    const holidayApprove = holidaySection.querySelector("[data-holiday-approve]");
    const holidayReject = holidaySection.querySelector("[data-holiday-reject]");
    const holidayMessage = holidaySection.querySelector("[data-holiday-message]");`;
}

