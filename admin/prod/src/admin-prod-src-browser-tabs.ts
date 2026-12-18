// Part 6/6 of the dashboard browser script (/admin.js); parts are joined with a newline.
export function browserScriptTabs(): string {
  return `    function selectTab(tab, options = {}) {
      if (tab === "router" && !availableTabs.includes("router")) tab = "day";
      if (!availableTabs.includes(tab)) return;
      if (options.recordHistory !== false && tab !== currentTab) {
        const previous = history.state || { guestAdminHistory: "tab", tab: currentTab };
        history.replaceState({ ...previous, tab: currentTab, scrollY: window.scrollY }, "");
        history.pushState({
          guestAdminHistory: tab === "history" ? "list" : "tab",
          tab,
          scrollY: 0
        }, "");
      }
      currentTab = tab;

      for (const current of availableTabs) {
        const active = current === tab;

        document
          .querySelector('[data-tab="' + current + '"]')
          .setAttribute("aria-selected", String(active));

        document
          .querySelector(
            current === "history"
              ? "[data-history-panel]"
              : current === "router" ? "[data-router-panel]"
              : '[data-access-type="' + current + '"]'
          )
          .classList.toggle("active", active);
      }
      if (typeof document.dispatchEvent === "function" && typeof CustomEvent === "function") {
        document.dispatchEvent(new CustomEvent("guest-admin-tabchange", { detail: { tab } }));
      }

      if (tab === "history") {
        if (!options.restoringDetail) showHistoryList();
        void loadHistory();

        if (historyTimer === null) {
          historyTimer = window.setInterval(() => {
            if (currentTab === "history") {
              void loadHistory();
            }
          }, 5000);
        }
      }
    }

    for (const accessType of guestAccessTypes) {
      const panel = document.querySelector(
        '[data-access-type="' + accessType + '"]'
      );

      panel.querySelector("[data-issue]").addEventListener(
        "click",
        () => {
          void issueQr(accessType);
        }
      );

      panel.querySelector("[data-refresh]").addEventListener(
        "click",
        async () => {
          const button = panel.querySelector("[data-refresh]");
          if (button.disabled) return;
          const originalText = button.textContent;
          button.disabled = true;
          button.setAttribute("aria-busy", "true");
          button.textContent = M("updating_status");
          const message = panel.querySelector("[data-message]");

          try {
            await loadGuestLifecycle(accessType);
            setMessage(
              message,
              M("status_updated_at") +
                new Intl.DateTimeFormat(uiLocale, {
                  timeStyle: "medium"
                }).format(new Date()) +
                "."
            );
          } catch {
            setMessage(
              message,
              M("status_could_not_be_updated"),
              true
            );
          } finally {
            button.setAttribute("aria-busy", "false");
            button.textContent = originalText;
            button.disabled = false;
          }
        }
      );
    }

    const historyPanel = document.querySelector("[data-history-panel]");
    initializeAdminTools();

    historyPanel.querySelector("[data-history-refresh]").addEventListener(
      "click",
      async (event) => {
        const button = event.currentTarget;
        if (button.disabled) return;
        const originalText = button.textContent;
        const startedAt = Date.now();
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
        button.textContent = M("updating");
        let succeeded = false;
        try {
          await loadHistory({ throwOnError: true });
          succeeded = true;
        } catch {
          // loadHistory already displays the error in the status message.
        } finally {
          const remaining = Math.max(0, 350 - (Date.now() - startedAt));
          await new Promise(resolve => window.setTimeout(resolve, remaining));
          button.setAttribute("aria-busy", "false");
          button.textContent = succeeded ? M("updated") : M("update_failed");
          await new Promise(resolve => window.setTimeout(resolve, 1200));
          button.textContent = originalText;
          button.disabled = false;
        }
      }
    );

    historyPanel.querySelector("[data-history-query]").addEventListener(
      "search",
      () => {
        void loadHistory();
      }
    );

    historyPanel.querySelector("[data-history-query]").addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          void loadHistory();
        }
      }
    );

    historyPanel.querySelector(
      "[data-history-method]"
    ).addEventListener(
      "change",
      () => {
        void loadHistory();
      }
    );

    historyPanel.querySelector(
      "[data-history-access-type]"
    ).addEventListener(
      "change",
      () => {
        void loadHistory();
      }
    );

    historyPanel.querySelector(
      "[data-history-status]"
    ).addEventListener(
      "change",
      () => {
        void loadHistory();
      }
    );

    historyPanel.querySelector("[data-history-back]").addEventListener(
      "click",
      () => {
        if (history.state?.guestAdminHistory === "detail") {
          history.back();
        } else {
          showHistoryList();
          void loadHistory();
        }
      }
    );

    for (const tab of availableTabs) {
      document.querySelector('[data-tab="' + tab + '"]').addEventListener(
        "click",
        () => {
          selectTab(tab);
        }
      );
    }

    history.replaceState({ guestAdminHistory: "tab", tab: "day", scrollY: 0 }, "");
    selectTab("day", { recordHistory: false });
    void refreshGuestAccessTypes();

    // Deep link from the Gotify notification: open the history entry with the approval.
    // It only opens the page; any decision still needs the buttons and a confirmation.
    (async () => {
      const raw = new URLSearchParams(window.location.search).get("registration");
      if (!raw || !/^[1-9][0-9]{0,9}$/.test(raw) || !availableTabs.includes("history")) return;
      history.replaceState({ guestAdminHistory: "tab", tab: "day", scrollY: 0 }, "", window.location.pathname);
      const id = Number(raw);
      selectTab("history");
      const query = document.querySelector("[data-history-panel] [data-history-query]");
      query.value = raw;
      await loadHistory();
      const entry = Array.from(historyItemsById.values()).find(item => item.registrationId === id && item.method !== "qr") ||
        Array.from(historyItemsById.values()).find(item => item.registrationId === id);
      if (!entry) return;
      history.pushState({ guestAdminHistory: "detail", tab: "history", historyId: entry.historyId }, "");
      renderHistoryDetail(entry);
      const tools = document.querySelector("[data-admin-tools]");
      if (tools && entry.holidayRequest === "pending") { tools.open = true; activeAdminTool = "access"; renderAdminTools(); }
    })();

    window.setInterval(() => {
      void refreshGuestAccessTypes();
    }, refreshSeconds * 1000);

    window.setInterval(updateGuestCountdowns, 1000);

    // Warning banner: /readyz reports "stale" when the portal has written no heartbeat for a minute.
    (function watchPortalHeartbeat() {
      const anchor = document.querySelector(".tabs");
      if (!anchor) return;
      const banner = document.createElement("p");
      banner.className = "message error portal-warning";
      banner.setAttribute("role", "alert");
      banner.hidden = true;
      banner.textContent = M("portal_not_responding");
      anchor.before(banner);
      async function check() {
        try {
          const response = await fetch("/readyz", { cache: "no-store", headers: { "Accept": "application/json" } });
          const body = await response.json();
          banner.hidden = body.portal !== "stale";
        } catch { /* keep the last state when the admin itself cannot be reached */ }
      }
      void check();
      window.setInterval(check, 30000);
    })();
  })();`;
}

// views-end
