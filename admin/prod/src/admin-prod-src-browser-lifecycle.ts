// Part 3/6 of the dashboard browser script (/admin.js); parts are joined with a newline.
export function browserScriptLifecycle(): string {
  return `    function renderAccessDurationDetails(panel, lifecycle) {
      setDetailField(panel, "accessType", accessTypeLabel(lifecycle.accessType) + ", " + accessDurationLabel(lifecycle.accessDurationHours));
      const start = lifecycle.consumedAt ? Date.parse(lifecycle.consumedAt) : NaN;
      const end = lifecycle.accessExpiresAt ? Date.parse(lifecycle.accessExpiresAt) : NaN;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
        setDetailField(panel, "accessDuration", M("not_determinable_yet"));
        return;
      }
      const minutes = Math.max(1, Math.round((end - start) / 60000));
      const days = Math.floor(minutes / 1440);
      const hours = Math.floor((minutes % 1440) / 60);
      const rest = minutes % 60;
      const parts = [];
      if (days) parts.push(days + (days === 1 ? M("day") : M("days")));
      if (hours) parts.push(hours + (hours === 1 ? M("hour") : M("hours")));
      if (rest) parts.push(rest + (rest === 1 ? M("minute") : M("minutes")));
      setDetailField(panel, "accessDuration", parts.join(" "));
    }

    function methodLabel(method) {
      if (method === "email") return M("e_mail_otp");
      if (method === "sms") return M("sms_otp");
      return "QR-Code";
    }

    function statusLabel(status) {
      const labels = {
        available: M("qr_code_ready"),
        reserved: M("pairing_in_progress"),
        consumed: M("qr_code_redeemed"),
        active: M("wi_fi_access_valid"),
        pending: M("confirmation_pending"),
        verified: M("confirmed_no_wi_fi_yet"),
        failed: M("failed"),
        expired: M("expired"),
        revoked: M("revoked"),
        cancelled: M("revoked"),
        replaced: M("qr_code_replaced")
      };

      return labels[status] || status || "—";
    }

    function remainingText(value) {
      if (!value) {
        return "";
      }

      const seconds = Math.max(
        0,
        Math.ceil((new Date(value).getTime() - Date.now()) / 1000)
      );

      if (seconds <= 0) {
        return M("expired_lower");
      }

      const minutes = Math.floor(seconds / 60);
      const remainder = seconds % 60;
      const hours = Math.floor(minutes / 60);
      const minutePart = minutes % 60;

      if (hours > 0) {
        return M("remaining_hours_minutes", { h: hours, m: minutePart });
      }

      return M("remaining_minutes_seconds", { m: minutes, s: remainder });
    }

    function setMessage(target, text, isError = false) {
      target.textContent = text || "";
      target.classList.toggle("error", isError);
    }

    function guestMessage(lifecycle) {
      if (!lifecycle) {
        return {
          title: M("prepare_qr_code"),
          message: M("issue_fresh_qr_code_guest")
        };
      }

      switch (lifecycle.tokenStatus) {
        case "available":
          return {
            title: M("qr_code_ready"),
            message:
              M("guest_can_scan_qr_code_with")
          };
        case "reserved":
          return {
            title: M("qr_code_was_scanned"),
            message:
              M("guest_now_sees_pairing_code_on") +
              guestWifiSsid +
              M("connect_suffix")
          };
        case "consumed":
          return {
            title: M("qr_code_redeemed"),
            message:
              M("qr_process_was_completed_successfully_issue")
          };
        case "active":
          return {
            title: M("wi_fi_access_valid"),
            message: M("guest_has_valid_wi_fi_access")
          };
        case "verified":
          return {
            title: M("confirmed_no_wi_fi_yet"),
            message: M("registration_was_confirmed_wi_fi_access")
          };
        case "failed":
          return {
            title: M("process_failed"),
            message:
              M("access_could_not_be_completed_issue")
          };
        case "expired":
          return {
            title: M("qr_code_expired"),
            message: M("issue_fresh_qr_code")
          };
        case "replaced":
          return {
            title: M("qr_code_replaced"),
            message: M("new_qr_code_was_issued")
          };
        case "revoked":
          return {
            title: M("access_revoked"),
            message: M("new_activations_are_locked_access_was")
          };
        default:
          return {
            title: M("checking_qr_status"),
            message: ""
          };
      }
    }

    function renderGuestLifecycle(accessType, lifecycle) {
      const panel = document.querySelector(
        '[data-access-type="' + accessType + '"]'
      );

      if (!panel) {
        return;
      }

      if (!lifecycle || lifecycle.tokenId !== displayedQrTokenIds.get(accessType)) {
        lifecycle = null;
      }
      const state = guestMessage(lifecycle);

      panel.querySelector("[data-guest-title]").textContent = state.title;
      panel.querySelector("[data-guest-message]").textContent =
        state.message;

      panel.querySelector("[data-guest-name]").textContent =
        lifecycle && (lifecycle.registrationId ? lifecycle.fullName : lifecycle.hostGuestName)
          ? M("guest_2") + (lifecycle.registrationId ? lifecycle.fullName : lifecycle.hostGuestName)
          : "";

      const countdown = panel.querySelector("[data-guest-countdown]");

      if (!lifecycle) {
        countdown.textContent = "";
        return;
      }
      if (["revoked", "replaced", "failed", "expired", "cancelled"].includes(lifecycle.tokenStatus)) {
        countdown.textContent = "";
        return;
      }

      const target = lifecycle.tokenStatus === "reserved"
        ? lifecycle.reservationExpiresAt
        : lifecycle.accessExpiresAt || lifecycle.tokenExpiresAt;

      const prefix = lifecycle.tokenStatus === "reserved"
        ? M("pairing_code_valid")
        : lifecycle.accessExpiresAt ? M("wi_fi_access_valid_2") : M("qr_code_valid");

      countdown.textContent = target
        ? prefix + remainingText(target)
        : "";
    }

    async function loadGuestLifecycle(accessType) {
      const tokenId = displayedQrTokenIds.get(accessType);
      if (!tokenId) {
        guestState.set(accessType, null);
        renderGuestLifecycle(accessType, null);
        return null;
      }

      const response = await fetch(
        "/api/history/" + tokenId,
        {
          cache: "no-store",
          headers: {
            "Accept": "application/json"
          }
        }
      );

      // A new QR may have been issued while this request was in flight.
      if (displayedQrTokenIds.get(accessType) !== tokenId) return null;

      if (response.status === 404) {
        displayedQrTokenIds.delete(accessType);
        guestState.set(accessType, null);
        const panel = document.querySelector(
          '[data-access-type="' + accessType + '"]'
        );
        const qrPlaceholder = document.createElement("p");
        qrPlaceholder.className = "placeholder";
        qrPlaceholder.textContent = M("issue_qr_code_show_it_guest");
        panel.querySelector("[data-qr-box]").replaceChildren(qrPlaceholder);
        setMessage(panel.querySelector("[data-message]"), "");
        renderGuestLifecycle(accessType, null);
        return null;
      }

      if (!response.ok) {
        throw new Error(M("status_could_not_be_loaded"));
      }

      const lifecycle = await response.json();
      if (displayedQrTokenIds.get(accessType) !== tokenId) return null;
      if (!lifecycle || lifecycle.tokenId !== tokenId || lifecycle.accessType !== accessType) {
        throw new Error(M("qr_status_does_not_match_qr"));
      }
      guestState.set(accessType, lifecycle);
      renderGuestLifecycle(accessType, lifecycle);

      return lifecycle;
    }

    async function issueQr(accessType) {
      const panel = document.querySelector(
        '[data-access-type="' + accessType + '"]'
      );

      const issueButton = panel.querySelector("[data-issue]");
      const message = panel.querySelector("[data-message]");
      const hostGuestName = panel
        .querySelector("[data-host-guest-name]")
        .value
        .trim();

      if (issueButton.disabled) return;
      const originalText = issueButton.textContent;
      issueButton.disabled = true;
      issueButton.setAttribute("aria-busy", "true");
      issueButton.textContent = M("creating_qr_code");
      setMessage(message, M("creating_qr_code"));

      try {
        const response = await fetch(
          "/api/issue/" + accessType,
          {
            method: "POST",
            cache: "no-store",
            headers: {
              "Accept": "application/json",
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ hostGuestName })
          }
        );

        const payload = await response.json();

        if (!response.ok) {
          throw new Error(
            payload.error || M("qr_code_could_not_be_created")
          );
        }

        const qrBox = panel.querySelector("[data-qr-box]");
        qrBox.innerHTML = payload.qrSvg;
        displayedQrTokenIds.set(accessType, payload.tokenId);
        guestState.set(accessType, null);
        renderGuestLifecycle(accessType, null);

        setMessage(
          message,
          M("new_qr_code_ready_it_not")
        );

        await loadGuestLifecycle(accessType);

        if (currentTab === "history") {
          await loadHistory();
        }
      } catch (error) {
        setMessage(
          message,
          error instanceof Error
            ? error.message
            : M("qr_code_could_not_be_created"),
          true
        );
      } finally {
        issueButton.setAttribute("aria-busy", "false");
        issueButton.textContent = originalText;
        issueButton.disabled = false;
      }
    }

    function historyFilters() {
      const panel = document.querySelector("[data-history-panel]");

      return {
        query: panel.querySelector("[data-history-query]").value.trim(),
        method: panel.querySelector("[data-history-method]").value,
        accessType: panel.querySelector(
          "[data-history-access-type]"
        ).value,
        status: panel.querySelector("[data-history-status]").value
      };
    }

    function historyUrl() {
      const filters = historyFilters();
      const params = new URLSearchParams();
      params.set("limit", "100");

      if (filters.query) {
        params.set("q", filters.query);
      }

      if (filters.method) {
        params.set("method", filters.method);
      }

      if (filters.accessType) {
        params.set("accessType", filters.accessType);
      }

      if (filters.status) {
        params.set("status", filters.status);
      }

      return "/api/history?" + params.toString();
    }

    function historyCardData(lifecycle, now = Date.now()) {
      const text = value => typeof value === "string" ? value.trim() : "";
      const date = value => {
        const parsed = typeof value === "string" && value.trim() ? Date.parse(value) : NaN;
        return Number.isFinite(parsed) ? parsed : null;
      };
      const id = value => Number.isSafeInteger(value) && value > 0 ? value : null;
      const registrationId = id(lifecycle.registrationId), tokenId = id(lifecycle.tokenId);
      const name = text(registrationId ? lifecycle.fullName : lifecycle.hostGuestName);
      const title = name || (registrationId ? M("guest_3") + registrationId : tokenId ? M("qr_access") + tokenId : M("guest_access"));
      const method = { email: "E-Mail", qr: "QR-Code", sms: "SMS" }[lifecycle.method] || M("unknown");
      const access = date(lifecycle.accessExpiresAt);
      const status = lifecycle.tokenStatus === "active" && access !== null && access <= now ? "expired" : lifecycle.tokenStatus;
      const badge = { available: M("code_ready"), reserved: M("pairing_title"), pending: M("pending_title"), verified: M("confirmed"), consumed: M("redeemed") }[status] || statusLabel(status);
      const qrDeadline = [date(lifecycle.tokenExpiresAt), date(lifecycle.reservationExpiresAt)].filter(value => value !== null);
      const confirmation = lifecycle.method === "qr"
        ? status === "reserved" ? date(lifecycle.pairingExpiresAt) ?? date(lifecycle.reservationExpiresAt) ?? date(lifecycle.tokenExpiresAt)
          : qrDeadline.length ? Math.max(...qrDeadline) : null
        : date(lifecycle.smsChallenge?.expiresAt) ?? date(lifecycle.tokenExpiresAt);
      let deadlineLabel = M("access_2"), deadlineValue = M("not_activated_yet"), deadlineIso = null, note = "";
      const displayDeadline = (label, value) => {
        deadlineLabel = label; deadlineIso = new Date(value).toISOString(); deadlineValue = formatDate(deadlineIso);
      };
      if (["revoked", "cancelled"].includes(status)) {
        if (access !== null) displayDeadline(M("previous_expiry_date"), access);
        else deadlineValue = M("revoked");
      } else if (status === "verified") {
        deadlineValue = M("confirmed_not_activated_yet");
      } else if (status === "active") {
        if (access !== null) {
          displayDeadline(M("valid_until"), access);
          const minutes = Math.max(1, Math.ceil((access - now) / 60000));
          if (minutes < 1440) note = minutes < 60 ? M("approx_minutes_left", { n: minutes }) : M("approx_hours_left", { n: Math.ceil(minutes / 60) });
        } else deadlineValue = M("end_date_not_available");
      } else if (status === "expired") {
        const expiredAt = access !== null && access <= now ? access : confirmation;
        if (expiredAt !== null && expiredAt <= now) displayDeadline(M("expired_on"), expiredAt);
        else deadlineValue = M("expired_date_not_available");
      } else if (["failed", "replaced"].includes(status)) {
        if (confirmation !== null) displayDeadline(M("previous_code_deadline"), confirmation);
        else deadlineValue = M("not_available_3");
      } else if (status === "consumed") {
        deadlineValue = M("no_active_access_confirmed");
      } else if (confirmation !== null) {
        const label = confirmation <= now ? M("code_expired_on") : lifecycle.method !== "qr" ? M("confirmation_valid_until")
          : status === "reserved" ? M("pairing_code_valid_until") : M("qr_code_redeemable_until");
        displayDeadline(label, confirmation);
      } else deadlineValue = M("deadline_not_available_yet");
      const contacts = [];
      if (text(lifecycle.email)) contacts.push(["E-Mail", text(lifecycle.email)]);
      if (text(lifecycle.phone)) contacts.push([M("phone"), text(lifecycle.phone)]);
      if (text(lifecycle.claimedClientMac)) contacts.push([M("device_mac"), text(lifecycle.claimedClientMac)]);
      if (!contacts.length) contacts.push([M("assignment"), registrationId ? M("no_contact_details") : M("not_assigned_guest_yet")]);
      const references = [];
      if (registrationId) references.push(M("reg") + registrationId);
      if (tokenId) references.push("QR #" + tokenId);
      if (id(lifecycle.pairingSessionId)) references.push(M("pairing") + lifecycle.pairingSessionId);
      const created = date(lifecycle.tokenCreatedAt);
      return { title, method, status, badge, deadlineLabel, deadlineValue, deadlineIso, note, contacts,
        references: references.join(" · "), created: created === null ? M("creation_time_unknown") : M("created") + formatDate(new Date(created).toISOString()) };
    }
`;
}

