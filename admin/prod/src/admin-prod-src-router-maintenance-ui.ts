import { escapeHtmlAttribute, t } from "./admin-prod-src-i18n.js";
// Static markup and browser-only initializer; importing this module performs no IO.
export function routerMaintenanceMarkup(importMode = false): string {
  const titleId = importMode ? 'router-import-dialog-title' : 'maintenance-dialog-title';
  return `<section ${importMode ? 'data-router-import' : 'data-router-maintenance'} aria-label="${importMode ? t("html.router_import") : t("html.registration_maintenance")}">
    <button type="button" class="secondary-button" data-maintenance-status hidden disabled>${importMode ? t("html.import_job_status") : t("html.job_status")}</button>
    <p data-maintenance-message role="status" aria-live="polite" hidden></p>
    ${importMode ? '<button type="button" class="secondary-button" data-maintenance-diagnosis hidden disabled>' + escapeHtmlAttribute(t("html.diagnose_import_job")) + '</button><p data-maintenance-diagnosis-result role="status" aria-live="polite" hidden></p><button type="button" class="secondary-button" data-maintenance-close-rejected hidden disabled>${t("html.close_rejected_job")}</button>' : ''}
    <dialog data-maintenance-dialog aria-labelledby="${titleId}">
      <h3 id="${titleId}" data-maintenance-title>${t("html.confirm_action")}</h3>
      <p data-maintenance-text></p>
      <p data-maintenance-scope></p>
      <ul data-maintenance-devices aria-label="${escapeHtmlAttribute(t("html.affected_devices"))}"></ul>
      <ul data-maintenance-effects aria-label="${escapeHtmlAttribute(t("html.planned_changes"))}"></ul>
      <p>${t("html.only_confirmation_commissions_execution_accepted_job")}</p>
      <div class="actions">
        <button type="button" class="secondary-button" data-maintenance-no>${t("html.cancel")}</button>
        <button type="button" class="primary-button" data-maintenance-yes disabled>${t("html.confirm")}</button>
      </div>
    </dialog>
  </section>`;
}

// Embed into the dashboard script (/admin.js). No extra script element or timer.
export function routerMaintenanceBrowserInitializer(): string {
  return String.raw`(function(o) {
    const importMode = o.importMode === true;
    const area = o.panel.querySelector(importMode ? '[data-router-import]' : '[data-router-maintenance]');
    if (!area) return { sync() {}, load() {}, buttons() { return []; } };
    const find = name => area.querySelector('[data-maintenance-' + name + ']');
    const message = find('message'), statusButton = find('status'), dialog = find('dialog');
    if (importMode) {
      const toolbar = o.panel.querySelector('[data-router-refresh]')?.parentElement;
      if (toolbar && typeof toolbar.after === 'function') {
        toolbar.setAttribute('data-router-function-actions','');
        toolbar.append(statusButton);
        toolbar.after(message);
      }
    }
    const title = find('title'), text = find('text'), scope = find('scope');
    const devices = find('devices'), effects = find('effects'), yes = find('yes'), no = find('no');
    const diagnosisButton = importMode ? find('diagnosis') : null, diagnosisResult = importMode ? find('diagnosis-result') : null;
    const closeRejectedButton = importMode ? find('close-rejected') : null;
    const names = Object.freeze(importMode ? { import_router: M("router_database_import_guest") } : { adopt_router: M("router_database"), restore_router: M("database_router"), delete_database: M("delete_database_only") });
    const states = Object.freeze({ awaiting_confirmation: M("preview_ready_not_confirmed_yet"), execution_pending: M("confirmed_waiting_execution"),
      executing: M("execution_running_completion_not_confirmed_yet"), succeeded: M("completion_confirmed_by_server"),
      needs_review: M("review_required_partial_changes_possible_do"), expired: M("plan_expired_no_automatic_retry"), cancelled: importMode ? M("job_closed_no_automatic_retry") : M("unconfirmed_preview_cancelled") });
    const base = importMode ? '/api/maintenance/router-import' : '/api/maintenance/router-maintenance';
    const id = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
    const recordId = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
    const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
    const safeText = (value, limit) => typeof value === 'string' && !!value.trim() && value.length <= limit &&
      !Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
    let known = false, executionEnabled = false, actions = new Set(), job = null, plan = null, intent = null;
    let jobId = null, requestId = null, epoch = 0, preparing = false, working = false, loading = false;
    let uncertain = false, ownsBusy = false, wasAuthorized = false, refreshed = null, noChange = '';
    const used = new Set();
    let diagnosing = false, diagnosisFor = null, currentDiagnosis = null;
    let watchedId = null, watchUntil = 0, nextPollAt = 0, watchPaused = false;
    function show(value) {
      message.textContent = value === M("select_guest_choose_action") ? '' : value;
      message.hidden = !o.authorized() || !message.textContent;
    }
    function release() { if (ownsBusy) { ownsBusy = false; o.setBusy(false); } }
    const pending = registrationId => uncertain || !!job && job.registrationId === registrationId && ['execution_pending', 'executing', 'needs_review'].includes(job.status);
    const awaitingOutcome = () => uncertain || !!job && job.confirmed && ['execution_pending', 'executing'].includes(job.status);
    const progressing = () => o.authorized() && (preparing || working || awaitingOutcome() && !watchPaused);
    const phaseLabel = () => preparing ? M("checking_preview") : working ? M("sending_request") : uncertain ? M("checking_confirmation") : job?.status === 'execution_pending' ? M("waiting_execution") : M("applying_change");
    function blockedReason(registrationId, action, blocked) {
      if (!o.authorized()) return M("superadmin_unlock_required");
      if (uncertain) return M("confirmation_outcome_unclear_check_job_status");
      if (o.blocked() || preparing || working || loading || diagnosing || dialog.open) return M("finish_current_check_confirmation_first");
      if (importMode && job?.status === 'invalid') return M("import_job_no") + job.id + M("invalid_no_execution_approved_check_stored");
      if (!known) return M("load_maintenance_status_first");
      if (!executionEnabled || !actions.has(action)) return M("action_has_not_been_unlocked_on");
      if (blocked) return M("assignment_contradictory_router_lists_incomplete_reconcile");
      if (pending(registrationId)) return M("guest_there_job") + job.id + ': ' + states[job.status] + '.';
      return '';
    }
    function updateButton(button) {
      const reason = blockedReason(Number(button.dataset.maintenanceRegistration), button.dataset.maintenanceAction, button.dataset.maintenanceBlocked === 'true');
      button.disabled = !!reason;
      button.title = reason || M("check_current_state_confirm_change_before");
      const active = progressing() && Number(button.dataset.maintenanceRegistration) === intent?.registrationId && button.dataset.maintenanceAction === intent?.action;
      button.setAttribute('aria-busy', String(active));
      button.textContent = active ? phaseLabel() : names[button.dataset.maintenanceAction];
    }
    function ready() {
      return o.authorized() && o.visible() && known && executionEnabled && plan && plan === job && !plan.confirmed && plan.canConfirm &&
        plan.status === 'awaiting_confirmation' && plan.expiresAt > Date.now() && actions.has(plan.action) && !uncertain &&
        !used.has(plan.id + ':' + plan.digest);
    }
    function recoveryCandidate() {
      return importMode && o.authorized() && job?.status === 'needs_review' && job.confirmed === true && currentDiagnosis?.id === jobId && currentDiagnosis.registrationId === job.registrationId && diagnosisFor === jobId + ':' + job.status &&
        currentDiagnosis.assessment === 'rejected_before_execution_no_inventory_observed' && currentDiagnosis.errorCode === 'ROUTER_IMPORT_WORKER_PLAN_INVALID' &&
        ['executionMarkerPresent','registrationPresent','deviceReferencePresent','loginReferencePresent','completionRecordPresent','matchingCompletionRecordPresent'].every(key => currentDiagnosis[key] === false);
    }
    function sync() {
      const authorized = o.authorized();
      if (!authorized && wasAuthorized) {
        wasAuthorized = false; epoch++; known = false; executionEnabled = false; actions.clear();
        job = null; plan = null; intent = null; jobId = null; requestId = null; uncertain = false; noChange = ''; used.clear();
        watchedId = null; watchUntil = 0; nextPollAt = 0; watchPaused = false;
        if (dialog.open) dialog.close(); devices.replaceChildren(); effects.replaceChildren(); text.textContent = ''; scope.textContent = '';
        show(M("view_locked_check_job_status_after")); release();
      } else if (authorized) wasAuthorized = true;
      const hasStatusContext = !!jobId || !!requestId || uncertain || !known && !loading && !preparing;
      statusButton.hidden = !authorized || !importMode && !hasStatusContext;
      message.hidden = !authorized || !message.textContent;
      statusButton.disabled = !authorized || working || loading || preparing || diagnosing || dialog.open;
      if (diagnosisButton) {
        diagnosisButton.hidden = !authorized || !recordId(jobId) || !['invalid', 'needs_review'].includes(job?.status);
      }
      yes.disabled = working || loading || preparing || diagnosing || !ready();
      if (diagnosisButton) diagnosisButton.disabled = !authorized || !recordId(jobId) || working || loading || preparing || diagnosing || dialog.open || o.blocked();
      if (diagnosisResult && (!authorized || diagnosisFor !== jobId + ':' + job?.status)) {
        diagnosisResult.hidden = true; diagnosisResult.textContent = '';
        diagnosisFor = null; currentDiagnosis = null;
      }
      if (closeRejectedButton) {
        closeRejectedButton.hidden = !recoveryCandidate();
        closeRejectedButton.disabled = !recoveryCandidate() || working || loading || preparing || diagnosing || dialog.open || o.blocked() || uncertain || used.has('close:' + jobId + ':' + job?.digest);
      }
      for (const button of o.issues.querySelectorAll('[data-maintenance-action]')) {
        updateButton(button);
      }
      if (plan && plan.expiresAt <= Date.now()) show(M("preview_expired_close_check_again"));
      const now = Date.now();
      if (awaitingOutcome() && jobId !== watchedId) { watchedId = jobId; watchUntil = now + 120000; nextPollAt = now + 5000; watchPaused = false; }
      if (awaitingOutcome() && !watchPaused && now >= watchUntil) { watchPaused = true; show(M("automatic_status_check_paused_outcome_not")); }
      const active = progressing();
      statusButton.setAttribute('aria-busy', String(loading || active));
      statusButton.textContent = active ? phaseLabel() : importMode ? M("import_job_status") : M("job_status");
      yes.setAttribute('aria-busy', String(working));
      area.setAttribute('aria-busy', String(active || loading || diagnosing));
      if (authorized && o.visible() && awaitingOutcome() && !watchPaused && now >= nextPollAt && !preparing && !working && !loading && !diagnosing && !dialog.open && !o.blocked()) {
        nextPollAt = now + 5000; void load(true);
      }
    }
    function validateJob(value, expected) {
      if (value === null) return null;
      if (!value || !recordId(value.id) || !uuid(value.requestId) || !id(value.registrationId) || !Object.hasOwn(names, value.action) ||
          !Object.hasOwn(states, value.status) || typeof value.confirmed !== 'boolean' || typeof value.canConfirm !== 'boolean' ||
          !Number.isSafeInteger(value.createdAt) || value.createdAt < 0 || !Number.isSafeInteger(value.expiresAt) ||
          value.expiresAt <= value.createdAt || value.expiresAt - value.createdAt > 120000 ||
          typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest) || !safeText(value.confirmationText, 2000) ||
          !Array.isArray(value.deviceIds) || value.deviceIds.length > 1000 || !value.deviceIds.every(id) || new Set(value.deviceIds).size !== value.deviceIds.length ||
          !importMode && (!Array.isArray(value.effects) || value.effects.length > 1000) || value.canConfirm && (value.confirmed || value.status !== 'awaiting_confirmation') ||
          ['execution_pending','executing','succeeded','needs_review'].includes(value.status) && !value.confirmed ||
          expected && (value.registrationId !== expected.registrationId || value.action !== expected.action || value.requestId !== expected.requestId)) throw new Error('Invalid maintenance job');
      if (importMode) {
        if (!Array.isArray(value.targets) || value.targets.length < 1 || value.targets.length > 100) throw new Error('Invalid import targets');
        const routerIds = new Set(), deviceIds = new Set();
        const importedEffects = value.targets.map(target => {
          const match = target && typeof target.username === 'string' && target.username.length <= 160 && /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(target.username);
          if (!match || Number(match[1]) !== value.registrationId || !id(Number(match[2])) || deviceIds.has(Number(match[2])) ||
              typeof target.routerId !== 'string' || target.routerId.length > 128 || !/^\*[a-fA-F0-9]+$/.test(target.routerId) || /^\*0+$/.test(target.routerId) || routerIds.has(target.routerId)) throw new Error('Invalid import identity');
          deviceIds.add(Number(match[2])); routerIds.add(target.routerId);
          return { deviceId: Number(match[2]), username: target.username, effect: 'import_database' };
        });
        if (JSON.stringify(importedEffects.map(effect => effect.deviceId)) !== JSON.stringify(value.deviceIds)) throw new Error('Import scope mismatch');
        value = { ...value, effects: importedEffects };
      }
      const seen = new Set();
      for (const effect of value.effects) {
        if (!effect || !id(effect.deviceId) || !value.deviceIds.includes(effect.deviceId) || seen.has(effect.deviceId) ||
            !safeText(effect.username, 160) || !new RegExp('^guest-' + value.registrationId + '-' + effect.deviceId + '-[a-f0-9]{8}$').test(effect.username) ||
            effect.effect !== (value.action === 'adopt_router' ? 'update_database_reference' : value.action === 'import_router' ? 'import_database' : 'create_router_account') || value.action === 'delete_database') throw new Error('Invalid maintenance effect');
        seen.add(effect.deviceId);
      }
      if (value.action !== 'delete_database' && !value.effects.length) throw new Error('Empty maintenance plan');
      return value;
    }
    async function api(path, action, body, selection) {
      if (!o.authorized()) throw new Error('Maintenance locked');
      const response = await fetch(base + path + (selection || ''), { method: body ? 'POST' : 'GET', cache: 'no-store',
        headers: body ? { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Guest-Admin-Action': action } : { Accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(body ? 20000 : 15000) });
      if (response.status === 403) { o.forbidden(); throw new Error('Maintenance locked'); }
      const data = await response.json();
      if (!response.ok) {
        const error = new Error('Maintenance rejected');
        error.publicMessage = safeText(data?.error, 500) ? data.error : M("request_not_confirmed_check_status_do");
        error.noChange = path === '/preview' && response.status === 409 && data?.code === 'MAINTENANCE_NOTHING_TO_DO';
        error.rejected = [400,404,409,415,429].includes(response.status); throw error;
      }
      if (!data || typeof data.executionEnabled !== 'boolean' || !Array.isArray(data.actions) || data.actions.length > 3 ||
          data.actions.some(action => !Object.hasOwn(names, action)) || new Set(data.actions).size !== data.actions.length ||
          !data.executionEnabled && data.actions.length) throw new Error('Invalid maintenance capabilities');
      return data;
    }
    function accept(data, expected, requested = false) {
      if (importMode && data.job?.status === 'invalid') {
        const value = data.job;
        if (!recordId(value.id) || (value.registrationId !== null && !id(value.registrationId)) || value.canConfirm !== false || value.canRetry !== false || value.errorCode !== 'ROUTER_IMPORT_STORED_JOB_INVALID') throw new Error('Invalid import diagnostic');
        known = false; executionEnabled = false; actions.clear(); job = value; plan = null;
        jobId = value.id; requestId = null; intent = null;
        diagnosisFor = null; currentDiagnosis = null;
        show(M("import_job_no") + value.id + (value.registrationId === null ? M("target_assignment_invalid") : M("registration_2") + value.registrationId) + M("stored_job_invalid_no_execution_retry") + value.errorCode);
        return;
      }
      const value = validateJob(data.job, expected);
      known = true; executionEnabled = data.executionEnabled; actions = new Set(data.actions); job = value;
      if (!job) { show(uncertain ? M("confirmation_outcome_unclear_only_check_status") : requested ? (importMode ? M("no_own_import_job_found_query") : M("no_own_maintenance_job_found_query")) : noChange || M("select_guest_choose_action")); return; }
      jobId = job.id; requestId = job.requestId;
      intent = { registrationId: job.registrationId, action: job.action, requestId: job.requestId };
      if (job.confirmed) { uncertain = false; plan = null; }
      show(M("registration") + job.registrationId + ' · ' + names[job.action] + ' · ' + (uncertain ? M("confirmation_outcome_unclear_only_check_status_2") : states[job.status]) + M("job") + job.id);
      if (job.status === 'succeeded' && refreshed !== job.id) { refreshed = job.id; o.afterSuccess(); }
    }
    async function load(automatic = false, requested = false) {
      if (!o.authorized() || loading || working || preparing || diagnosing || dialog.open) return;
      if (!automatic) { watchPaused = false; watchUntil = Date.now() + 120000; nextPollAt = Date.now() + 5000; }
      const current = epoch, expected = intent; loading = true; sync();
      if (requested) show(importMode ? M("loading_import_job_status") : M("loading_job_status"));
      try {
        const selection = jobId ? '?id=' + encodeURIComponent(jobId) : requestId ? '?requestId=' + encodeURIComponent(requestId) : '';
        const data = await api('', null, undefined, selection);
        if (current === epoch && o.authorized()) {
          accept(data, expected, requested);
          if (requested) show(message.textContent + M("status_checked_at") + new Intl.DateTimeFormat(uiLocale, { timeStyle: 'medium' }).format(new Date(Date.now())));
        }
      } catch { if (current === epoch && o.authorized()) { known = false; watchPaused = true; show(M("status_not_available_no_completion_confirmed")); } }
      finally { loading = false; sync(); o.repaint(); }
    }
    function list(node, values) { node.replaceChildren(); for (const value of values) { const item = document.createElement('li'); item.textContent = value; node.append(item); } }
    async function preview(action, registrationId) {
      if (!id(registrationId) || !o.visible() || blockedReason(registrationId, action, false)) return;
      const current = ++epoch, previous = o.checkedAt(); preparing = true; plan = null; job = null; jobId = null; noChange = ''; requestId = crypto.randomUUID();
      intent = { registrationId, action, requestId }; sync(); show(M("registration") + registrationId + M("reconciliation_preview"));
      try {
        const comparison = await o.refresh();
        if (current !== epoch || !o.authorized() || !o.visible()) return;
        if (!comparison?.status || comparison.status.checking !== false || !['aligned','differences','in_progress','needs_review'].includes(comparison.status.state) ||
            !comparison.status.report || !Number.isSafeInteger(comparison.status.checkedAt) || comparison.status.checkedAt > Date.now() ||
            Date.now() - comparison.status.checkedAt >= 120000 || Number.isSafeInteger(previous) && comparison.status.checkedAt <= previous) throw new Error('Fresh comparison unavailable');
        ownsBusy = true; o.setBusy(true);
        const data = await api('/preview', importMode ? 'preview-router-import' : 'preview-router-maintenance', importMode ? { requestId: intent.requestId, registrationId: intent.registrationId } : { ...intent });
        if (current !== epoch || !o.authorized() || !o.visible()) return;
        accept(data, intent);
        if (!job || !job.canConfirm || job.confirmed || job.status !== 'awaiting_confirmation' || job.expiresAt <= Date.now()) return;
        plan = job; title.textContent = names[plan.action] + M("confirm"); text.textContent = plan.confirmationText;
        yes.dataset.actionRisk = plan.action === 'delete_database' ? 'warning' : 'neutral';
        scope.textContent = M("entire_registration") + plan.registrationId + ' · ' + plan.deviceIds.length + M("device_s") +
          (plan.action === 'import_router' ? M("create_new_database_registration_from_router") : plan.action === 'delete_database' ? M("router_accounts_remain_automatic_expiry_cleanup") :
            plan.action === 'adopt_router' ? M("only_adjust_database_assignment_known_guest") : M("create_missing_router_accounts_with_stored"));
        list(devices, plan.deviceIds.length ? plan.deviceIds.map(value => M("device") + value) : [M("no_devices_stored")]);
        list(effects, plan.effects.length ? plan.effects.map(effect => M("device") + effect.deviceId + ' · ' + effect.username + ' · ' +
          (effect.effect === 'import_database' ? M("take_over_router_account_into_database") : effect.effect === 'update_database_reference' ? M("adjust_database_assignment") : M("create_router_account"))) : [M("delete_guest_data_from_database_no")]);
        if (typeof dialog.showModal !== 'function') throw new Error('Dialog unavailable');
        dialog.showModal();
      } catch (error) {
        if (current === epoch && o.authorized()) {
          if (error.noChange === true) noChange = M("registration") + registrationId + ' · ' + names[action] + M("no_change_required_nothing_was_changed");
          show(noChange || error.publicMessage || M("no_current_preview_confirmed_no_execution"));
        }
      }
      finally { preparing = false; if (!dialog.open) release(); sync(); }
    }
    yes.addEventListener('click', async () => {
      if (working || loading || preparing || !ready()) return;
      const current = epoch, selected = plan;
      const body = { id: selected.id, digest: selected.digest, confirmationText: selected.confirmationText, confirmed: true };
      used.add(selected.id + ':' + selected.digest); uncertain = true; working = true; plan = null; dialog.close();
      show(M("sending_confirmation_no_completion_confirmed_yet")); sync();
      try {
        const data = await api('/confirm', importMode ? 'confirm-router-import' : 'confirm-router-maintenance', body);
        if (current === epoch && o.authorized()) {
          if (!data.job || data.job.id !== selected.id || data.job.digest !== selected.digest || data.job.confirmed !== true) throw new Error('Unconfirmed result');
          accept(data, intent);
        }
      } catch (error) {
        if (current === epoch && o.authorized()) { if (error.rejected) uncertain = false; show(error.publicMessage || M("confirmation_outcome_unclear_only_check_job")); }
      } finally { working = false; release(); sync(); }
    });
    function dismiss() { if (working) return; plan = null; dialog.close(); show(M("not_confirmed_no_execution_commissioned_by")); release(); sync(); }
    function leave() {
      if (working) return;
      if (preparing) { epoch++; plan = null; show(M("left_preparation_no_confirmation_sent")); }
      if (dialog.open) dismiss();
    }
    no.addEventListener('click', dismiss);
    dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
    o.panel.addEventListener('toggle', () => { if (!o.visible()) leave(); });
    document.addEventListener?.('guest-admin-tabchange', event => { if (event.detail?.tab !== 'router') leave(); });
    document.addEventListener?.('visibilitychange', () => { if (!o.visible()) leave(); });
    if (diagnosisButton && diagnosisResult) diagnosisButton.addEventListener('click', async () => {
      sync(); if (diagnosisButton.disabled || !o.visible()) return;
      const current = epoch, selectedId = jobId, selectedRegistration = job?.registrationId, selectedStatus = job?.status;
      diagnosing = true; sync();
      try {
        const response = await fetch(base + '/diagnosis?id=' + encodeURIComponent(selectedId), { method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
        if (response.status === 403) { o.forbidden(); throw new Error('Diagnosis locked'); }
        if (!response.ok) throw new Error('Diagnosis unavailable');
        const data = await response.json(), value = data?.diagnosis;
        if (selectedStatus === 'invalid') {
          const reasons = { metadata_format: M("metadata_format_invalid"), schema_version: M("schema_version_not_supported"), request_id: M("request_key_invalid"), state: M("job_status_invalid"), action_state: M("status_contradicts_audit_action"), plan_format: M("import_plan_missing_in_wrong_format"), plan_version: M("plan_version_not_supported"), actor_mismatch: M("user_assignment_contradictory"), registration_mismatch: M("registration_assignment_contradictory"), time_window: M("stored_time_window_invalid"), targets_format: M("target_list_invalid"), target_identity: M("router_device_assignment_invalid"), target_duplicate: M("duplicate_target_assignment"), confirmation_text: M("confirmation_text_not_supported"), digest_format: M("checksum_format_invalid"), digest_mismatch: M("checksum_does_not_match_stored_plan"), validator_rejected: M("further_validation_deviation_technical_review_required") };
          const types = ['null','array','undefined','object','boolean','number','string','bigint','symbol','function'];
          const field = /^(?:metadata_json(?:\.(?:schemaVersion|requestId|state|plan))?|plan\.(?:version|actor|registrationId|createdAt|expiresAt|targets|confirmationText|digest)|plan\.targets\[(?:[0-9]|[1-9][0-9])\](?:\.(?:username|routerId))?|job)$/;
          if (!value || value.id !== selectedId || value.registrationId !== selectedRegistration || value.status !== 'invalid' ||
              value.assessment !== 'invalid_stored_job' || value.errorCode !== 'ROUTER_IMPORT_STORED_JOB_INVALID' ||
              value.canRetry !== false || value.canConfirm !== false || value.inventoryChecked !== false ||
              ![null,true,false].includes(value.executionMarkerPresent) ||
              ['registrationPresent','deviceReferencePresent','loginReferencePresent','completionRecordPresent','matchingCompletionRecordPresent'].some(key => value[key] !== null) ||
              !Array.isArray(value.validationIssues) || value.validationIssues.length < 1 || value.validationIssues.length > 16 ||
              value.validationIssues.some(issue => !issue || !Object.hasOwn(reasons, issue.code) || typeof issue.field !== 'string' || !field.test(issue.field) || !types.includes(issue.actualType))) throw new Error('Invalid stored-job diagnosis');
          if (current !== epoch || !o.authorized() || !o.visible() || jobId !== selectedId || job?.status !== selectedStatus) return;
          diagnosisFor = selectedId + ':' + selectedStatus; currentDiagnosis = null;
          const correlation = typeof data.requestId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(data.requestId) ? data.requestId : M("not_available");
          let evidenceText = '';
          const evidence = value.storedJobEvidence;
          if (evidence !== undefined && evidence !== null) {
            if (typeof evidence !== 'object' || Array.isArray(evidence) || evidence.metadataType !== 'object' || evidence.metadataEmpty !== true || typeof evidence.linkedImportCompletion !== 'boolean' ||
                ![true,false,null].includes(evidence.deletionAfter) || ![true,false,null].includes(evidence.registrationExists) ||
                selectedRegistration !== null && (typeof evidence.deletionAfter !== 'boolean' || typeof evidence.registrationExists !== 'boolean')) throw new Error('Invalid stored-job evidence');
            const receipt = flag => flag === null ? M("not_checkable") : flag ? M("present") : M("no_remaining_record_found");
            evidenceText = M("sql_confirms_empty_metadata_later_deletion") + receipt(evidence.deletionAfter) +
              M("import_completion_referring_job") + receipt(evidence.linkedImportCompletion) + M("registration_currently") + (evidence.registrationExists === null ? M("not_checkable") : evidence.registrationExists ? M("present") : M("not_present")) + M("missing_records_do_not_prove_non");
          }
          diagnosisResult.textContent = M("job_2") + selectedId + (selectedRegistration === null ? M("target_assignment_unknown") : M("registration_2") + selectedRegistration) +
            M("stored_job_invalid") + value.validationIssues.map(issue => reasons[issue.code] + ' [' + issue.field + M("data_type") + issue.actualType + ']').join('; ') +
            M("execution_markers") + (value.executionMarkerPresent === null ? M("not_checkable") : value.executionMarkerPresent ? M("present") : M("none_stored")) +
            M("complete_device_router_inventory_not_checked") + evidenceText + M("log_request_id") + correlation;
          diagnosisResult.hidden = false;
          return;
        }
        const assessments = { rejected_before_execution_no_inventory_observed: M("rejected_before_execution_no_import_data"), completion_record_requires_verification: M("completion_record_present_check_inventory_before"), manual_review_required: M("outcome_ambiguous_technical_review_required") };
        const flags = ['executionMarkerPresent','registrationPresent','deviceReferencePresent','loginReferencePresent','completionRecordPresent','matchingCompletionRecordPresent'];
        if (!value || value.id !== selectedId || value.registrationId !== selectedRegistration || value.status !== selectedStatus || !Object.hasOwn(assessments, value.assessment) || value.canRetry !== false || flags.some(key => typeof value[key] !== 'boolean')) throw new Error('Invalid diagnosis');
        if (current !== epoch || !o.authorized() || !o.visible() || jobId !== selectedId || job?.status !== selectedStatus) return;
        const knownErrors = ['ROUTER_IMPORT_WORKER_PLAN_INVALID','ROUTER_IMPORT_WORKER_INTERRUPTED_OR_EXPIRED','ROUTER_IMPORT_EXECUTION_UNCONFIRMED'];
        diagnosisFor = selectedId + ':' + selectedStatus; currentDiagnosis = value;
        diagnosisResult.textContent = M("job_2") + selectedId + M("registration_2") + selectedRegistration + ' · ' + assessments[value.assessment] + ' · ' + M("error_code") + (knownErrors.includes(value.errorCode) ? value.errorCode : M("unknown_lower")) + M("execution_markers") + (value.executionMarkerPresent ? M("present") : M("none")) + M("database_references") + (value.registrationPresent || value.deviceReferencePresent || value.loginReferencePresent ? M("present") : M("none")) + M("completion_record") + (value.completionRecordPresent ? M("present") : M("none_masc"));
        diagnosisResult.hidden = false;
      } catch {
        if (current === epoch && o.authorized() && jobId === selectedId && job?.status === selectedStatus) {
          diagnosisFor = selectedId + ':' + selectedStatus; currentDiagnosis = null; diagnosisResult.textContent = M("diagnosis_not_confirmed_no_change_no"); diagnosisResult.hidden = false;
        }
      } finally { diagnosing = false; sync(); }
    });
    if (closeRejectedButton) closeRejectedButton.addEventListener('click', async () => {
      sync(); if (closeRejectedButton.disabled || !recoveryCandidate() || !o.visible()) return;
      const selected = job, current = epoch;
      if (!window.confirm(M("job_2") + selected.id + M("registration_3") + selected.registrationId + M("as_rejected_before_execution_server_checks"))) return;
      if (!recoveryCandidate() || job !== selected || !o.visible()) return;
      used.add('close:' + selected.id + ':' + selected.digest); working = true; uncertain = true; currentDiagnosis = null;
      ownsBusy = true; o.setBusy(true); show(M("checking_closing_old_job_no_new")); sync();
      try {
        const data = await api('/close-rejected', 'close-rejected-router-import', { id: selected.id, digest: selected.digest, confirmed: true });
        if (current !== epoch || !o.authorized()) return;
        if (!data.job || data.job.id !== selected.id || data.job.digest !== selected.digest || data.job.confirmed !== true || data.job.status !== 'cancelled') throw new Error('Unconfirmed closure');
        accept(data, intent);
      } catch (error) {
        if (current === epoch && o.authorized()) {
          if (error.rejected) uncertain = false;
          show(error.publicMessage || M("job_completion_not_confirmed_only_check"));
        }
      } finally { working = false; release(); sync(); o.repaint(); }
    });
    statusButton.addEventListener('click', () => { if (!statusButton.disabled) void load(false, true); });
    function buttons(rows, blocked) {
      const routerOwner = row => {
        const match = row && !row.reference && typeof row.username === 'string' && /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(row.username);
        return match && id(Number(match[1])) && id(Number(match[2])) ? Number(match[1]) : null;
      };
      const registrationId = importMode ? routerOwner(rows[0]) : rows[0]?.reference?.registrationId;
      if (!id(registrationId) || rows.some(row => importMode ? routerOwner(row) !== registrationId : row.reference?.registrationId !== registrationId)) return [];
      const disabled = blocked || rows.some(row => !['users','sessions','cookies'].every(kind => Array.isArray(row[kind])) || importMode && row.users.length !== 1);
      return Object.keys(names).map(action => {
        const button = document.createElement('button'); button.type = 'button'; button.className = action === 'delete_database' ? 'primary-button' : 'secondary-button';
        button.textContent = names[action]; button.setAttribute('data-maintenance-action', action); button.dataset.maintenanceAction = action;
        button.dataset.maintenanceRegistration = String(registrationId);
        button.dataset.maintenanceBlocked = String(disabled);
        updateButton(button);
        button.addEventListener('click', () => { if (!button.disabled) void preview(action, registrationId); }); return button;
      });
    }
    return { sync, load, buttons, active: progressing };
  })`;
}
