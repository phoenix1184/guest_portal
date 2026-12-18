// Part 4/6 of the dashboard browser script (/admin.js); parts are joined with a newline.
export function browserScriptHistory(): string {
  return `    function createHistoryItem(lifecycle) {
      const data = historyCardData(lifecycle);
      const element = (className, value) => {
        const node = document.createElement("span"); node.className = className;
        if (value !== undefined) node.textContent = value;
        return node;
      };
      const item = document.createElement("button");
      item.type = "button"; item.className = "history-item";
      item.classList.toggle("is-valid-access", data.status === "active");
      item.classList.toggle("is-preparing-access", ["available", "reserved", "pending", "verified", "consumed"].includes(data.status));
      const header = element("history-card-header");
      header.append(element("history-card-title", data.title), element("badge " + data.status, data.badge));
      const category = element("history-card-category");
      category.append(element("history-card-chip", accessTypeLabel(lifecycle.accessType)), element("history-card-chip", data.method));
      if (lifecycle.holidayRequest === "pending") category.append(element("history-card-chip history-card-chip-attention", M("holiday_chip_pending")));
      const lines = element("history-card-lines");
      const addRow = (label, value, expiry = false) => {
        const row = element("history-card-row" + (expiry ? " history-card-expiry" : ""));
        const content = document.createElement(expiry && data.deadlineIso ? "time" : "span");
        content.className = "history-card-value"; content.textContent = value;
        if (expiry && data.deadlineIso) content.dateTime = data.deadlineIso;
        row.append(element("history-card-label", label), content); lines.append(row);
      };
      addRow(data.deadlineLabel, data.deadlineValue, true);
      if (data.note) lines.append(element("history-card-note", data.note));
      for (const [label, value] of data.contacts) addRow(label, value);
      const footer = element("history-card-footer");
      const chevron = element("history-card-chevron", "›"); chevron.setAttribute("aria-hidden", "true");
      footer.append(element("", data.created), element("history-card-references", data.references), chevron);
      item.append(header, category, lines, footer);

      item.addEventListener("click", () => {
        history.replaceState({ guestAdminHistory: "list", tab: "history", scrollY: window.scrollY }, "");
        history.pushState({ guestAdminHistory: "detail", tab: "history", historyId: lifecycle.historyId }, "");
        renderHistoryDetail(lifecycle);
        window.scrollTo(0, 0);
      });

      return item;
    }

    function renderHistory(items) {
      historyItemsById.clear();
      for (const item of items) historyItemsById.set(item.historyId, item);
      const panel = document.querySelector("[data-history-panel]");
      const list = panel.querySelector("[data-history-list]");

      list.replaceChildren();

      if (items.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent =
          M("no_entries_found_current_filters");

        list.append(empty);
        return;
      }

      for (const item of items) {
        list.append(createHistoryItem(item));
      }
    }

    // Only the newest request may render: an older answer arriving late must not replace newer results.
    let historyLoadId = 0;

    async function loadHistory(options = {}) {
      const panel = document.querySelector("[data-history-panel]");
      const message = panel.querySelector("[data-history-message]");
      const loadId = ++historyLoadId;

      try {
        const response = await fetch(historyUrl(), {
          cache: "no-store",
          headers: {
            "Accept": "application/json"
          }
        });

        if (!response.ok) {
          throw new Error(M("history_could_not_be_loaded"));
        }

        const items = await response.json();
        if (loadId !== historyLoadId) return;
        renderHistory(items);
        if (selectedHistoryId) {
          const current = items.find(item => item.historyId === selectedHistoryId);
          if (current) {
            renderSmsChallenge(panel, current);
            renderAccessDurationDetails(panel, current);
            const badge = panel.querySelector("[data-detail-status]");
            badge.className = "badge " + current.tokenStatus;
            badge.textContent = statusLabel(current.tokenStatus);
            setDetailField(panel, "tokenStatus", statusLabel(current.tokenStatus));
            panel.querySelector("[data-detail-expiry-label]").textContent =
              current.accessExpiresAt ? M("wi_fi_access_valid_until") : M("qr_confirmation_code_valid_until");
            setDetailField(panel, "tokenExpiresAt", formatDate(current.accessExpiresAt || current.tokenExpiresAt));
          } else {
            showHistoryList();
          }
        }

        setMessage(
          message,
          M("history_updated_at") +
            new Intl.DateTimeFormat(uiLocale, {
              timeStyle: "medium"
            }).format(new Date()) +
            "."
        );
      } catch (error) {
        if (loadId !== historyLoadId) return;
        setMessage(
          message,
          error instanceof Error
            ? error.message
            : M("history_could_not_be_loaded"),
          true
        );
        if (options.throwOnError) throw error;
      }
    }

    function setDetailField(panel, name, value) {
      const target = panel.querySelector(
        '[data-detail-field="' + name + '"]'
      );

      if (target) {
        target.textContent = value ?? "—";
      }
    }

    function renderSmsChallenge(panel, lifecycle) {
      let section = panel.querySelector("[data-sms-challenge]");
      if (!section) {
        section = document.createElement("section");
        section.className = "detail-section";
        section.setAttribute("data-sms-challenge", "");
        panel.querySelector("[data-client-details]").before(section);
      }
      section.replaceChildren();
      section.hidden = lifecycle.method !== "sms";
      if (section.hidden) return;
      const title = document.createElement("h3");
      title.textContent = M("sms_confirmation");
      const note = document.createElement("p");
      note.textContent = M("latest_code_request_registration_sms_code");
      section.append(title, note);
      const challenge = lifecycle.smsChallenge;
      if (!challenge) { note.textContent = M("no_sms_code_request_present"); return; }
      const statusLabels = { pending: M("confirmation_pending"), consumed: "Verwendet", expired: M("expired"), cancelled: "Storniert", locked: M("locked_due_failed_attempts") };
      const dispatchLabels = { pending: M("sending_pending"), accepted: M("accepted_by_sms_provider_delivery_not"), rejected: M("sending_rejected"), outcome_unknown: M("sending_unclear_delivery_still_possible") };
      const details = document.createElement("dl");
      details.className = "details";
      for (const [label, value] of [
        [M("request_id"), challenge.challengeId],
        [M("device_id_code_request"), challenge.deviceId],
        [M("code_status"), statusLabels[challenge.status] || M("unknown")],
        [M("dispatch_status"), dispatchLabels[challenge.dispatchStatus] || M("unknown")],
        [M("code_valid_until"), formatDate(challenge.expiresAt)],
        [M("remaining_code_attempts"), challenge.attemptsRemaining],
        ["Anfragezweck", challenge.purpose === "additional_device" ? M("additional_device") : "Erstregistrierung"]
      ]) {
        const detail = document.createElement("div");
        detail.className = "detail";
        const term = document.createElement("dt");
        const description = document.createElement("dd");
        term.textContent = label;
        description.textContent = String(value ?? "—");
        detail.append(term, description);
        details.append(detail);
      }
      section.append(details);
    }

    function selectAdminTool(name, focus = false) {
      const tools = document.querySelector("[data-admin-tools]");
      const buttons = Array.from(tools.querySelectorAll("[data-admin-tool]"));
      const selected = buttons.find(button => button.dataset.adminTool === name && !button.disabled);
      if (!selected) return;
      activeAdminTool = name;
      for (const button of buttons) { const active = button === selected; button.setAttribute("aria-selected", String(active)); button.tabIndex = active ? 0 : -1; }
      for (const pane of tools.querySelectorAll("[data-admin-pane]")) pane.hidden = pane.dataset.adminPane !== name;
      if (focus) selected.focus();
    }`;
}

