// Part 2/6 of the dashboard browser script (/admin.js); parts are joined with a newline.
export function browserScriptReactivation(): string {
  return `    function holidayPending(state) {
      return !!state && !!state.requested_at && !state.decision && !state.is_holiday_guest;
    }
    function renderHolidayState() {
      const state = holidayState;
      const operation = state?.operation;
      const open = operation && ["pending", "retry_pending", "needs_review"].includes(operation.status);
      holidaySection.hidden = !holidayRegistrationId || !state || !state.requested_at;
      const decidable = holidayPending(state) && !open;
      holidayApprove.disabled = holidayBusy || !decidable || !state.mode;
      holidayReject.disabled = holidayBusy || !decidable;
      holidayApprove.setAttribute("aria-busy", String(holidayBusy));
      const info = holidaySection.querySelector("[data-holiday-info]");
      const preview = holidaySection.querySelector("[data-holiday-preview]");
      if (!state || !state.requested_at) { info.textContent = ""; preview.textContent = ""; renderAdminTools(); return; }
      info.textContent = M("holiday_requested_at") + formatDate(state.requested_at);
      preview.textContent = state.mode === "before_activation" ? M("holiday_preview_before_activation")
        : state.mode && state.new_expires_at ? M("holiday_preview_until") + formatDate(state.new_expires_at)
        : "";
      if (holidayBusy) { renderAdminTools(); return; }
      const labels = {
        pending: M("holiday_operation_pending"), retry_pending: M("holiday_operation_retry"),
        needs_review: M("holiday_operation_review"), cancelled: M("holiday_operation_cancelled")
      };
      holidayMessage.textContent = state.decision === "approved" || state.is_holiday_guest
        ? M("holiday_approved") + (state.decided_by ? " · " + state.decided_by : "")
        : state.decision === "rejected" ? M("holiday_rejected") + (state.decided_by ? " · " + state.decided_by : "")
        : operation && labels[operation.status] ? labels[operation.status]
        : state.mode ? M("holiday_decide_hint")
        : ({
          not_requested: M("holiday_not_possible_not_requested"), decided: M("holiday_not_possible_decided"),
          already_holiday: M("holiday_not_possible_already_holiday"), request_expired: M("holiday_not_possible_request_expired"),
          already_longer: M("holiday_not_possible_already_longer")
        })[state.reason] || M("holiday_not_possible_access_not_available");
      renderAdminTools();
    }
    async function refreshHolidayState() {
      const id = holidayRegistrationId;
      if (!id) return;
      const sequence = ++holidaySequence;
      try {
        const response = await fetch("/api/registrations/" + id + "/holiday-approval", { cache: "no-store" });
        if (!response.ok) throw new Error(M("holiday_status_not_available"));
        const state = await response.json();
        if (id !== holidayRegistrationId || sequence !== holidaySequence) return;
        holidayState = state;
        renderHolidayState();
      } catch {
        if (id === holidayRegistrationId && sequence === holidaySequence) {
          holidayState = null;
          holidayApprove.disabled = true; holidayReject.disabled = true;
          holidayMessage.textContent = M("holiday_status_not_available");
        }
      }
    }
    function selectHolidayRegistration(id) {
      holidayRegistrationId = id || null;
      holidaySequence++;
      holidayState = null;
      holidayRequest = null;
      holidayMessage.textContent = "";
      renderHolidayState();
      if (holidayRegistrationId) void refreshHolidayState();
    }
    async function sendHolidayDecision(kind) {
      const id = holidayRegistrationId, state = holidayState;
      if (!id || !state || holidayBusy) return;
      const approve = kind === "approve";
      if (!holidayRequest && !window.confirm(approve
        ? (state.mode === "before_activation" ? M("holiday_confirm_before_activation")
          : M("holiday_confirm_approve") + formatDate(state.new_expires_at) + M("holiday_confirm_approve_suffix"))
        : M("holiday_confirm_reject"))) return;
      if (approve) holidayRequest = holidayRequest || { confirmed: true, expectedMode: state.mode, idempotencyKey: crypto.randomUUID() };
      const submitted = approve ? holidayRequest : { confirmed: true };
      holidayBusy = true;
      renderHolidayState();
      holidayMessage.textContent = approve ? M("holiday_approving") : M("holiday_rejecting");
      try {
        const response = await fetch("/api/registrations/" + id + (approve ? "/holiday-approval" : "/holiday-rejection"), {
          method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Guest-Admin-Action": approve ? "approve-holiday" : "reject-holiday" },
          body: JSON.stringify(submitted)
        });
        const result = await response.json();
        if (!response.ok) {
          if (response.status >= 400 && response.status < 500 && holidayRequest === submitted) holidayRequest = null;
          throw new Error(result.error || M("holiday_request_failed"));
        }
        if (holidayRequest === submitted) holidayRequest = null;
      } catch (error) {
        window.alert(error instanceof Error ? error.message : M("holiday_request_failed"));
      } finally {
        holidayBusy = false;
        if (id === holidayRegistrationId) {
          await refreshHolidayState();
          await refreshExtensionState();
        } else renderHolidayState();
        void loadHistory({ quiet: true });
      }
    }
    holidayApprove.addEventListener("click", () => void sendHolidayDecision("approve"));
    holidayReject.addEventListener("click", () => void sendHolidayDecision("reject"));
    window.setInterval(() => {
      if (!document.querySelector("[data-history-detail-view]").hidden) void refreshHolidayState();
    }, 5000);


    let reactivationRegistrationId = null;
    let reactivationState = null;
    let reactivationBusy = false;
    let reactivationRequest = null;
    let reactivationSequence = 0;
    const reactivationSection = document.querySelector("[data-access-reactivation]");
    const reactivationSelect = reactivationSection.querySelector("[data-reactivation-hours]");
    const reactivationButton = reactivationSection.querySelector("[data-reactivation-button]");
    const reactivationMessage = reactivationSection.querySelector("[data-reactivation-message]");
    function renderReactivationState() {
      const state = reactivationState;
      const operation = state?.operation;
      const open = operation && ["pending", "retry_pending", "needs_review"].includes(operation.status);
      reactivationSection.hidden = !reactivationRegistrationId || !!state && !state.within_retention && !operation;
      reactivationButton.disabled = reactivationBusy || !state?.can_reactivate || !!open;
      reactivationSelect.disabled = reactivationButton.disabled || !!open || !!reactivationRequest;
      const inProgress = reactivationBusy || !!operation && ["pending", "retry_pending"].includes(operation.status);
      reactivationButton.setAttribute("aria-busy", String(inProgress));
      reactivationButton.textContent = reactivationBusy ? M("requesting_reactivation") : operation?.status === "pending" ? M("restoring_device_accesses") : operation?.status === "retry_pending" ? M("retrying_router_restore_2") : reactivationRequest ? M("check_send_request_again") : M("reactivate_guest");
      reactivationSection.querySelector("[data-reactivation-preview]").textContent = state?.can_reactivate
        ? M("new_validity_from_now_until_approximately") + formatDate(new Date(Date.now() + Number(reactivationSelect.value) * 3600000).toISOString()) : "";
      renderAdminTools();
      if (reactivationBusy) return;
      const labels = {
        pending: M("reactivation_requested_device_accesses_are_being"),
        retry_pending: M("retrying_router_restore_guest_not_released"),
        needs_review: M("reactivation_needs_technical_review_do_not"),
        succeeded: M("guest_reactivated_successfully_valid_until") + formatDate(operation?.new_expires_at),
        cancelled: M("reactivation_cancelled_guest_was_not_released")
      };
      reactivationMessage.textContent = reactivationRequest
        ? M("outcome_request_unclear_sending_again_uses")
        : operation ? labels[operation.status] || M("status_unknown")
        : state?.can_reactivate ? M("restores_previously_activated_device_accesses")
        : M("reactivation_not_possible_at_moment_router");
    }
    async function refreshReactivationState() {
      const id = reactivationRegistrationId;
      if (!id) return;
      const sequence = ++reactivationSequence;
      try {
        const response = await fetch("/api/registrations/" + id + "/access-reactivation", { cache: "no-store" });
        if (!response.ok) throw new Error(M("reactivation_status_not_available"));
        const state = await response.json();
        if (id !== reactivationRegistrationId || sequence !== reactivationSequence) return;
        reactivationState = state;
        renderReactivationState();
      } catch {
        if (id === reactivationRegistrationId && sequence === reactivationSequence) {
          reactivationState = null;
          reactivationButton.disabled = true;
          reactivationButton.setAttribute("aria-busy", String(reactivationBusy));
          reactivationButton.textContent = reactivationBusy ? M("requesting_reactivation") : M("reactivate_guest");
          reactivationSelect.disabled = true;
          reactivationMessage.textContent = M("reactivation_status_not_available_try_again");
        }
      }
    }
    function selectReactivationRegistration(id) {
      reactivationRegistrationId = id || null;
      reactivationSequence++;
      reactivationState = null;
      reactivationRequest = null;
      reactivationSelect.value = "24";
      renderReactivationState();
      if (reactivationRegistrationId) void refreshReactivationState();
    }
    reactivationSelect.addEventListener("change", renderReactivationState);
    reactivationButton.addEventListener("click", async () => {
      const id = reactivationRegistrationId;
      if (!id || !reactivationState || reactivationBusy || reactivationButton.disabled) return;
      const durationHours = Number(reactivationSelect.value);
      if (!reactivationRequest && !window.confirm(M("reactivate_expired_guest_their_previously_activated") +
          (durationHours === 24 ? M("24_hours") : durationHours / 24 + M("days")) + M("from_now"))) return;
      reactivationRequest = reactivationRequest || { confirmed: true, durationHours,
        expectedExpiresAt: reactivationState.expires_at, idempotencyKey: crypto.randomUUID() };
      const submitted = reactivationRequest;
      reactivationBusy = true;
      renderReactivationState();
      reactivationMessage.textContent = M("requesting_reactivation");
      try {
        const response = await fetch("/api/registrations/" + id + "/access-reactivation", {
          method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Guest-Admin-Action": "reactivate-access" },
          body: JSON.stringify(submitted)
        });
        const result = await response.json();
        if (!response.ok) {
          if (response.status >= 400 && response.status < 500 && reactivationRequest === submitted) reactivationRequest = null;
          throw new Error(result.error || M("reactivation_could_not_be_requested"));
        }
        if (reactivationRequest === submitted) reactivationRequest = null;
      } catch (error) {
        window.alert(error instanceof Error ? error.message : M("outcome_reactivation_request_unclear"));
      } finally {
        reactivationBusy = false;
        if (id === reactivationRegistrationId) await refreshReactivationState();
        else renderReactivationState();
      }
    });
    window.setInterval(() => {
      if (currentTab === "history" && !document.querySelector("[data-history-detail-view]").hidden) void refreshReactivationState();
    }, 5000);

    async function refreshRevocationStatus() {
      const id = revocationRegistrationId;
      if (!id) return;
      const section = document.querySelector("[data-access-revocation]");
      try {
        const response = await fetch("/api/registrations/" + id + "/access-revocation", { cache: "no-store" });
        if (response.status === 404 && revocationOperationType === "delete_guest" &&
            id === revocationRegistrationId) {
          showHistoryList();
          await loadHistory();
          window.alert(M("guest_deleted_router_accesses_were_cleaned"));
          return;
        }
        if (!response.ok) throw new Error(M("status_could_not_be_read"));
        const operation = await response.json();
        if (id !== revocationRegistrationId) return;
        revocationStatus = operation.status;
        revocationOperationType = operation.operation_type;
        const databaseCleanupFailed = operation.operation_type === "delete_guest" &&
          operation.status === "needs_review" && operation.last_error_code === "DB_CLEANUP_FAILED";
        const labels = {
          pending: M("revocation_requested_new_activations_are_locked"),
          running: M("cleanup_running_deletion_guest_data_removed"),
          retry_pending: M("router_cleanup_retried_automatically"),
          needs_review: M("router_cleanup_needs_review_new_activations"),
          succeeded: M("access_all_devices_revoked_successfully")
        };
        section.querySelector("[data-access-revocation-status]").textContent =
          (operation.operation_type === "delete_guest" ? M("deletion_requested") : "") +
          (databaseCleanupFailed
            ? M("router_cleanup_was_confirmed_but_database")
            : labels[operation.status] || M("no_revocation_requested_yet"));
        const button = section.querySelector("[data-access-revocation-button]");
        button.disabled = revocationBusy || !!operation.status && operation.status !== "needs_review";
        button.textContent = operation.status === "needs_review"
          ? databaseCleanupFailed ? M("retry_guest_deletion") : M("retry_router_cleanup")
          : M("lock_all_devices");
        section.querySelector("[data-guest-deletion-button]").disabled =
          revocationBusy || operation.operation_type === "delete_guest";
      } catch {
        if (id === revocationRegistrationId) {
          section.querySelector("[data-access-revocation-status]").textContent = M("revocation_status_not_available");
          section.querySelector("[data-access-revocation-button]").disabled = true;
          section.querySelector("[data-guest-deletion-button]").disabled = true;
        }
      }
      renderAdminTools();
    }

    document.querySelector("[data-access-revocation-button]").addEventListener("click", async () => {
      const id = revocationRegistrationId;
      if (!id || revocationBusy) return;
      const retry = revocationStatus === "needs_review";
      if (!window.confirm(retry
        ? (revocationOperationType === "delete_guest"
          ? M("retry_guest_deletion_router_cleanup_checked")
          : M("run_router_cleanup_again")) :
        M("permanently_revoke_wi_fi_access_all"))) return;
      revocationBusy = true;
      renderAdminTools();
      document.querySelector("[data-access-revocation-button]").disabled = true;
      try {
        const response = await fetch("/api/registrations/" + id + "/access-revocation", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Guest-Admin-Action": "revoke-access" },
          body: JSON.stringify({ confirmed: true, retry, idempotencyKey: crypto.randomUUID() })
        });
        if (!response.ok) {
          const result = await response.json();
          throw new Error(result.error || M("revocation_failed"));
        }
      } catch (error) {
        window.alert(error instanceof Error ? error.message : M("revocation_failed"));
      } finally {
        revocationBusy = false;
        await refreshRevocationStatus();
      }
    });
    document.querySelector("[data-guest-deletion-button]").addEventListener("click", async () => {
      const id = revocationRegistrationId;
      if (!id || revocationBusy) return;
      const confirmation = window.prompt(
        M("delete_guest") + id + M("permanently_all_devices_are_locked_guest") + id + M("enter_suffix")
      );
      if (confirmation !== String(id)) return;
      revocationBusy = true;
      renderAdminTools();
      document.querySelector("[data-guest-deletion-button]").disabled = true;
      document.querySelector("[data-access-revocation-button]").disabled = true;
      try {
        const response = await fetch("/api/registrations/" + id + "/access-revocation", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Guest-Admin-Action": "revoke-access" },
          body: JSON.stringify({ confirmed: true, deleteGuest: true, deletionConfirmation: confirmation,
            idempotencyKey: crypto.randomUUID() })
        });
        if (!response.ok) {
          const result = await response.json();
          throw new Error(result.error || M("deletion_could_not_be_requested"));
        }
        revocationOperationType = "delete_guest";
      } catch (error) {
        window.alert(error instanceof Error ? error.message : M("deletion_failed"));
      } finally {
        revocationBusy = false;
        await refreshRevocationStatus();
      }
    });
    window.setInterval(() => {
      if (!document.querySelector("[data-history-detail-view]").hidden) void refreshRevocationStatus();
    }, 5000);

    function formatDate(value) {
      if (!value) {
        return "—";
      }

      return new Intl.DateTimeFormat(uiLocale, {
        dateStyle: "short",
        timeStyle: "medium"
      }).format(new Date(value));
    }

    function accessTypeLabel(accessType) {
      return accessType === "holiday"
        ? M("holiday_guest")
        : M("day_guest");
    }

    function accessDurationLabel(hours) {
      return hours === 720
        ? M("30_days")
        : hours + M("hours");
    }
`;
}

