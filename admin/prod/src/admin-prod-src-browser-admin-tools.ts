// Part 5/6 of the dashboard browser script (/admin.js); parts are joined with a newline.
export function browserScriptAdminTools(): string {
  return `    function renderAdminTools() {
      const tools = document.querySelector("[data-admin-tools]");
      if (!tools) return;
      const canName = !!adminDetailLifecycle?.registrationId || !!adminDetailLifecycle?.tokenId;
      const canAccess = !!adminDetailLifecycle?.registrationId;
      tools.hidden = !canName && !canAccess;
      for (const button of tools.querySelectorAll("[data-admin-tool]")) button.disabled = button.dataset.adminTool === "name" ? !canName : !canAccess;
      const labels = { pending: M("requested_lower"), running: M("running_2"), retry_pending: M("retry"), needs_review: M("review_required_2") };
      const messages = [];
      if (holidayBusy) messages.push(M("holiday_status_busy"));
      else if (holidayPending(holidayState)) messages.push(M("holiday_status_pending"));
      const extensionStatus = extensionState?.operation?.status, reactivationStatus = reactivationState?.operation?.status;
      if (extensionBusy) messages.push(M("requesting_extension_2"));
      else if (labels[extensionStatus]) messages.push(M("extension") + labels[extensionStatus]);
      if (reactivationBusy) messages.push(M("requesting_reactivation_2"));
      else if (labels[reactivationStatus]) messages.push(M("reactivation") + labels[reactivationStatus]);
      if (revocationBusy) messages.push(M("requesting_lock_deletion"));
      else if (labels[revocationStatus]) messages.push((revocationOperationType === "delete_guest" ? M("deletion") : M("lock")) + labels[revocationStatus]);
      tools.querySelector("[data-admin-tools-status]").textContent = messages.join(" · ");
      const selected = tools.querySelector('[data-admin-tool="' + activeAdminTool + '"]');
      selectAdminTool(selected && !selected.disabled ? activeAdminTool : canName ? "name" : "access");
    }
    function initializeAdminTools() {
      const view = document.querySelector("[data-history-detail-view]");
      const tools = view.querySelector("[data-admin-tools]");
      const panels = tools.querySelector("[data-admin-panels]");
      tools.querySelector('[data-admin-pane="name"]').append(view.querySelector("[data-host-guest-name-section]"));
      tools.querySelector('[data-admin-pane="access"]').append(view.querySelector("[data-holiday-approval]"), view.querySelector("[data-access-extension]"), view.querySelector("[data-access-reactivation]"));
      const revocation = view.querySelector("[data-access-revocation]");
      const deleteButton = revocation.querySelector("[data-guest-deletion-button]");
      const deleteHint = deleteButton.nextElementSibling;
      const revokePane = document.createElement("div"), deletePane = document.createElement("div");
      for (const [pane, key, label] of [[revokePane, "revoke", M("lock_title")], [deletePane, "delete", M("delete")]]) {
        pane.className = "admin-tool-pane"; pane.id = "admin-pane-" + key; pane.dataset.adminPane = key;
        pane.setAttribute("role", "tabpanel"); pane.setAttribute("aria-labelledby", "admin-tab-" + key); pane.hidden = true;
      }
      const deleteTitle = document.createElement("h3"); deleteTitle.textContent = M("delete_guest_permanently_2");
      deletePane.append(deleteTitle, deleteButton, deleteHint);
      revokePane.append(...Array.from(revocation.childNodes));
      revocation.replaceChildren(revokePane, deletePane);
      revocation.classList.remove("detail-section");
      panels.append(revocation);
      for (const button of tools.querySelectorAll("[data-admin-tool]")) {
        button.addEventListener("click", () => selectAdminTool(button.dataset.adminTool));
        button.addEventListener("keydown", event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          const enabled = Array.from(tools.querySelectorAll("[data-admin-tool]")).filter(item => !item.disabled);
          if (!enabled.length) return; event.preventDefault();
          const current = enabled.indexOf(button);
          const index = event.key === "Home" ? 0 : event.key === "End" ? enabled.length - 1 : (current + (event.key === "ArrowLeft" ? -1 : 1) + enabled.length) % enabled.length;
          selectAdminTool(enabled[index].dataset.adminTool, true);
        });
      }
      renderAdminTools();
    }

    function showHistoryList() {
      adminDetailLifecycle = null;
      activeAdminTool = "name";
      document.querySelector("[data-admin-tools]").open = false;
      if (history.state?.guestAdminHistory === "detail") {
        history.replaceState({ guestAdminHistory: "list", tab: "history" }, "");
      }
      selectedHistoryId = null;
      revocationRegistrationId = null;
      selectExtensionRegistration(null);
      selectReactivationRegistration(null);
      selectHolidayRegistration(null);
      const panel = document.querySelector("[data-history-panel]");

      panel.querySelector("[data-history-list-view]").hidden = false;
      panel.querySelector("[data-history-detail-view]").hidden = true;
    }

    window.addEventListener("popstate", async (event) => {
      const navigation = event.state;
      if (!navigation?.guestAdminHistory) return;
      const targetTab = navigation.tab === "router" && !availableTabs.includes("router") ? "day" : navigation.tab || "history";
      if (!availableTabs.includes(targetTab)) return;
      const restoringDetail = navigation.guestAdminHistory === "detail";
      selectedHistoryId = null;
      selectTab(targetTab, { recordHistory: false, restoringDetail });
      if (targetTab !== "history") {
        window.requestAnimationFrame(() => window.scrollTo(0, navigation.scrollY || 0));
        return;
      }
      if (navigation.guestAdminHistory === "list") {
        showHistoryList();
        window.requestAnimationFrame(() => window.scrollTo(0, navigation.scrollY || 0));
        return;
      }
      if (navigation.guestAdminHistory !== "detail") return;
      try {
        await loadHistory({ throwOnError: true });
        if (history.state?.historyId !== navigation.historyId) return;
        const item = historyItemsById.get(navigation.historyId);
        if (item) {
          renderHistoryDetail(item);
          window.scrollTo(0, 0);
        } else {
          showHistoryList();
        }
      } catch {
        if (history.state?.historyId === navigation.historyId) showHistoryList();
      }
    });

    function renderHistoryDetail(lifecycle) {
      const changedEntry = selectedHistoryId !== lifecycle.historyId;
      adminDetailLifecycle = lifecycle;
      if (changedEntry) {
        activeAdminTool = "name"; document.querySelector("[data-admin-tools]").open = false;
      }
      selectedHistoryId = lifecycle.historyId;
      revocationRegistrationId = lifecycle.registrationId || null;
      selectExtensionRegistration(revocationRegistrationId);
      selectReactivationRegistration(revocationRegistrationId);
      selectHolidayRegistration(revocationRegistrationId);
      revocationStatus = null;
      revocationOperationType = null;
      const revokeSection = document.querySelector("[data-access-revocation]");
      revokeSection.hidden = !revocationRegistrationId;
      revokeSection.querySelector("[data-access-revocation-button]").disabled = true;
      revokeSection.querySelector("[data-guest-deletion-button]").disabled = true;
      void refreshRevocationStatus();
      const panel = document.querySelector("[data-history-panel]");
      const listView = panel.querySelector("[data-history-list-view]");
      const detailView = panel.querySelector("[data-history-detail-view]");

      listView.hidden = true;
      detailView.hidden = false;

      const idLabel = lifecycle.tokenId
        ? M("token") + lifecycle.tokenId
        : M("reg_2") + lifecycle.registrationId;

      panel.querySelector("[data-detail-title]").textContent =
        methodLabel(lifecycle.method) + " · " + idLabel;

      const statusBadge = panel.querySelector("[data-detail-status]");
      panel.querySelector("[data-detail-expiry-label]").textContent =
        lifecycle.accessExpiresAt ? M("wi_fi_access_valid_until") : M("qr_confirmation_code_valid_until");
      statusBadge.className = "badge " + lifecycle.tokenStatus;
      statusBadge.textContent = statusLabel(lifecycle.tokenStatus);

      setDetailField(panel, "method", methodLabel(lifecycle.method));
      setDetailField(panel, "fullName", lifecycle.registrationId ? lifecycle.fullName : lifecycle.hostGuestName);
      setDetailField(panel, "email", lifecycle.email);
      setDetailField(panel, "phone", lifecycle.phone);
      setDetailField(
        panel,
        "registrationId",
        lifecycle.registrationId ? String(lifecycle.registrationId) : null
      );
      setDetailField(
        panel,
        "tokenId",
        lifecycle.tokenId ? String(lifecycle.tokenId) : null
      );
      setDetailField(
        panel,
        "accessType",
        accessTypeLabel(lifecycle.accessType)
      );
      setDetailField(
        panel,
        "accessDuration",
        accessDurationLabel(lifecycle.accessDurationHours)
      );
      setDetailField(
        panel,
        "tokenStatus",
        statusLabel(lifecycle.tokenStatus)
      );
      renderAccessDurationDetails(panel, lifecycle);
      renderSmsChallenge(panel, lifecycle);
      setDetailField(
        panel,
        "tokenCreatedAt",
        formatDate(lifecycle.tokenCreatedAt)
      );
      setDetailField(
        panel,
        "tokenExpiresAt",
        formatDate(lifecycle.accessExpiresAt || lifecycle.tokenExpiresAt)
      );
      setDetailField(
        panel,
        "consumedAt",
        formatDate(lifecycle.consumedAt)
      );
      setDetailField(
        panel,
        "pairingSessionId",
        lifecycle.pairingSessionId === null
          ? null
          : String(lifecycle.pairingSessionId)
      );
      setDetailField(
        panel,
        "claimedClientMac",
        lifecycle.claimedClientMac
      );
      setDetailField(
        panel,
        "claimedClientIp",
        lifecycle.claimedClientIp
      );
      setDetailField(
        panel,
        "claimedDeviceId",
        lifecycle.claimedDeviceId === null
          ? null
          : String(lifecycle.claimedDeviceId)
      );

      const hostGuestNameSection = panel.querySelector(
        "[data-host-guest-name-section]"
      );
      const editor = panel.querySelector("[data-host-guest-name-editor]");
      const saveButton = panel.querySelector("[data-host-guest-name-save]");
      const clearButton = panel.querySelector("[data-host-guest-name-clear]");
      const editorMessage = panel.querySelector(
        "[data-host-guest-name-message]"
      );

      const canEditHostGuestName =
        !!lifecycle.registrationId || !!lifecycle.tokenId;

      hostGuestNameSection.hidden = !canEditHostGuestName;
      renderAdminTools();

      if (!canEditHostGuestName) {
        return;
      }

      editor.value = (lifecycle.registrationId ? lifecycle.fullName : lifecycle.hostGuestName) || "";

      async function saveHostGuestName(hostGuestName, activeButton = saveButton) {
        if (saveButton.disabled || clearButton.disabled) return;
        const originalText = activeButton.textContent;
        activeButton.setAttribute("aria-busy", "true");
        activeButton.textContent = M("saving_name");
        saveButton.disabled = true;
        clearButton.disabled = true;
        setMessage(editorMessage, M("saving_name"));

        try {
          const response = await fetch(
            lifecycle.registrationId
              ? "/api/registrations/" + lifecycle.registrationId + "/name"
              : "/api/history/" + lifecycle.tokenId + "/host-guest-name",
            {
              method: "PATCH",
              cache: "no-store",
              headers: {
                "Accept": "application/json",
                "Content-Type": "application/json",
                "X-Guest-Admin-Action": "update-name"
              },
              body: JSON.stringify(lifecycle.registrationId ? { name: hostGuestName } : { hostGuestName })
            }
          );

          const payload = await response.json();

          if (!response.ok) {
            throw new Error(
              payload.error || M("name_could_not_be_saved")
            );
          }

          if (selectedHistoryId !== lifecycle.historyId) return;
          Object.assign(lifecycle, payload);
          editor.value = (lifecycle.registrationId ? lifecycle.fullName : lifecycle.hostGuestName) || "";
          setDetailField(panel, "fullName", lifecycle.registrationId ? lifecycle.fullName : lifecycle.hostGuestName);
          setMessage(editorMessage, M("name_saved"));
          historyItemsById.set(lifecycle.historyId, lifecycle);
          await loadHistory();
          if (selectedHistoryId === lifecycle.historyId) {
            setMessage(editorMessage, M("name_saved"));
          }
        } catch (error) {
          setMessage(
            editorMessage,
            error instanceof Error
              ? error.message
              : M("name_could_not_be_saved"),
            true
          );
        } finally {
          activeButton.setAttribute("aria-busy", "false");
          activeButton.textContent = originalText;
          saveButton.disabled = false;
          clearButton.disabled = false;
        }
      }

      saveButton.onclick = () => {
        void saveHostGuestName(editor.value.trim());
      };

      clearButton.onclick = () => {
        void saveHostGuestName("", clearButton);
      };
    }

    async function refreshGuestAccessTypes() {
      for (const accessType of guestAccessTypes) {
        try {
          await loadGuestLifecycle(accessType);
        } catch {
          const panel = document.querySelector(
            '[data-access-type="' + accessType + '"]'
          );
          const message = panel.querySelector("[data-message]");

          setMessage(
            message,
            M("status_update_failed"),
            true
          );
        }
      }
    }

    function updateGuestCountdowns() {
      for (const accessType of guestAccessTypes) {
        renderGuestLifecycle(
          accessType,
          guestState.get(accessType) || null
        );
      }
    }
`;
}

