import { browserMessagesPrelude, escapeHtmlAttribute, t } from "./admin-prod-src-i18n.js";
import { routerMaintenanceBrowserInitializer } from './admin-prod-src-router-maintenance-ui.js';

function routerBatchBrowserInitializer(): string {
  return String.raw`(function(o) {
    const area = o.panel.querySelector('[data-router-batch]');
    if (!area) return { sync() {}, load() {}, controls() {}, active() { return false; } };
    const message = area.querySelector('[data-router-batch-message]'), statusButton = area.querySelector('[data-router-batch-status]');
    const dialog = o.panel.querySelector('[data-maintenance-dialog]');
    const find = key => o.panel.querySelector('[data-maintenance-' + key + ']');
    const names = { adopt_router: M("router_database"), restore_router: M("database_router"), delete_database: M("delete_database_only") };
    const labels = { awaiting_confirmation: M("not_confirmed_yet"), execution_pending: M("waiting_execution_2"), executing: M("execution_running"), succeeded: M("completion_confirmed"), needs_review: M("review_required_partial_changes_possible"), expired: M("preview_expired"), cancelled: M("preview_cancelled") };
    const base = '/api/maintenance/router-maintenance', used = new Set();
    const id = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
    const recordId = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
    const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
    const safe = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 2000 && !Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
    let known = false, enabled = false, actions = [], selection = null, batch = null, plan = null, expected = null;
    let preparing = false, writing = false, loading = false, uncertain = false, owned = false, ownDialog = false, epoch = 0, authorizedBefore = false;
    let watched = null, until = 0, next = 0, paused = false, refreshed = null;
    const alive = () => o.authorized();
    const running = () => !!batch && batch.jobs.some(job => ['execution_pending','executing'].includes(job.status));
    const unresolved = () => uncertain || running() || !!batch && batch.jobs.some(job => job.status === 'needs_review');
    const active = () => alive() && (preparing || writing || (uncertain || running()) && !paused);
    function show(value) { message.textContent = value; message.hidden = !alive() || !value; }
    function release() { if (owned) { owned = false; o.setBusy(false); } }
    function capabilities(data) {
      if (!data || typeof data.executionEnabled !== 'boolean' || !Array.isArray(data.actions) || data.actions.length > 3 || data.actions.some(action => !Object.hasOwn(names,action)) || new Set(data.actions).size !== data.actions.length || !data.executionEnabled && data.actions.length) throw new Error('Invalid batch capabilities');
      known = true; enabled = data.executionEnabled; actions = [...data.actions];
    }
    function validate(value) {
      if (!value || !recordId(value.id) || !uuid(value.requestId) || !Object.hasOwn(names,value.action) || !digest(value.digest) || !safe(value.confirmationText) || !Array.isArray(value.registrationIds) || value.registrationIds.length < 1 || value.registrationIds.length > 25 || !value.registrationIds.every(id) || new Set(value.registrationIds).size !== value.registrationIds.length || !Array.isArray(value.jobs) || value.jobs.length !== value.registrationIds.length || typeof value.confirmed !== 'boolean' || typeof value.canConfirm !== 'boolean') throw new Error('Invalid batch');
      if (!expected || value.requestId !== expected.requestId || value.action !== expected.action || JSON.stringify(value.registrationIds) !== JSON.stringify(expected.registrationIds) || batch && (value.id !== batch.id || value.digest !== batch.digest)) throw new Error('Batch scope changed');
      const children = new Set(), devices = new Set();
      for (let index = 0; index < value.jobs.length; index++) {
        const job = value.jobs[index];
        if (!job || !recordId(job.id) || children.has(job.id) || job.id === value.id || !uuid(job.requestId) || job.registrationId !== value.registrationIds[index] || job.action !== value.action || !digest(job.digest) || !safe(job.confirmationText) || !Object.hasOwn(labels,job.status) || typeof job.confirmed !== 'boolean' || typeof job.canConfirm !== 'boolean' || !Number.isSafeInteger(job.createdAt) || job.createdAt < 0 || !Number.isSafeInteger(job.expiresAt) || job.expiresAt <= job.createdAt || job.expiresAt - job.createdAt > 120000 || !Array.isArray(job.deviceIds) || job.deviceIds.length > 1000 || !job.deviceIds.every(id) || !Array.isArray(job.effects) || job.effects.length > 1000 || job.canConfirm && (job.confirmed || job.status !== 'awaiting_confirmation') || ['execution_pending','executing','succeeded','needs_review'].includes(job.status) && !job.confirmed) throw new Error('Invalid batch child');
        children.add(job.id);
        for (const deviceId of job.deviceIds) { if (devices.has(deviceId)) throw new Error('Duplicate batch device'); devices.add(deviceId); }
        const effects = new Set();
        for (const effect of job.effects) {
          if (!effect || !job.deviceIds.includes(effect.deviceId) || effects.has(effect.deviceId) || typeof effect.username !== 'string' || !new RegExp('^guest-' + job.registrationId + '-' + effect.deviceId + '-[a-f0-9]{8}$').test(effect.username) || job.action === 'delete_database' || effect.effect !== (job.action === 'adopt_router' ? 'update_database_reference' : 'create_router_account')) throw new Error('Invalid batch effect');
          effects.add(effect.deviceId);
        }
        if (job.action !== 'delete_database' && !job.effects.length) throw new Error('Empty batch effect');
      }
      if (value.confirmed !== value.jobs.every(job => job.confirmed) || value.canConfirm !== value.jobs.every(job => job.canConfirm && !job.confirmed)) throw new Error('Invalid batch state');
      return value;
    }
    async function api(path, phase, body) {
      if (!alive()) throw new Error('Batch locked');
      const response = await fetch(base + path, { method: body ? 'POST' : 'GET', cache: 'no-store', headers: body ? { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Guest-Admin-Action': phase + '-router-maintenance-batch' } : { Accept: 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(body ? 20000 : 15000) });
      if (response.status === 403) { o.forbidden(); throw new Error('Batch locked'); }
      if (!response.ok) throw new Error('Batch request unconfirmed');
      return response.json();
    }
    function accept(data) {
      const value = validate(data.batch); capabilities(data); batch = value;
      if (value.confirmed || value.jobs.every(job => job.status === 'cancelled')) { uncertain = false; plan = null; }
      show(M("batch_job") + value.id + ' · ' + names[value.action] + ' · ' + value.jobs.map(job => M("registration") + job.registrationId + ': ' + labels[job.status]).join('; ') + (uncertain ? M("outcome_unclear_only_check_status") : ''));
      if (value.jobs.every(job => job.status === 'succeeded') && refreshed !== value.id) { refreshed = value.id; o.afterSuccess(); }
    }
    function ready() { return alive() && o.visible() && ownDialog && plan === batch && !!plan && enabled && actions.includes(plan.action) && !uncertain && !used.has(plan.id + ':' + plan.digest) && plan.canConfirm && plan.jobs.every(job => !job.confirmed && job.status === 'awaiting_confirmation' && job.expiresAt > Date.now()); }
    function sync() {
      if (!alive() && authorizedBefore) {
        authorizedBefore = false; epoch++; known = false; enabled = false; actions = []; selection = null; batch = null; plan = null; expected = null; uncertain = false; watched = null; paused = false; used.clear();
        if (ownDialog) { ownDialog = false; dialog.close(); for (const key of ['text','scope','devices','effects']) find(key).textContent = ''; }
        show(''); release();
      } else if (alive()) authorizedBefore = true;
      const now = Date.now();
      if ((uncertain || running()) && batch && watched !== batch.id) { watched = batch.id; until = now + 120000; next = now + 5000; paused = false; }
      if ((uncertain || running()) && now >= until) paused = true;
      message.hidden = !alive() || !message.textContent;
      statusButton.hidden = !alive() || !batch; statusButton.disabled = !alive() || preparing || writing || loading || ownDialog;
      statusButton.textContent = paused ? M("check_batch_status_manually_outcome_open") : 'Sammelauftragsstatus';
      statusButton.setAttribute('aria-busy', String(loading || active()));
      for (const button of o.issues.querySelectorAll('[data-router-batch-action]')) button.disabled = !alive() || !known || !enabled || !actions.includes(button.dataset.routerBatchAction) || !selection || preparing || writing || loading || unresolved() || o.blocked() || dialog.open;
      if (ownDialog) { find('yes').disabled = preparing || writing || loading || !ready(); find('yes').setAttribute('aria-busy',String(writing)); }
      if (alive() && o.visible() && (uncertain || running()) && !paused && now >= next && !preparing && !writing && !loading && !dialog.open && !o.blocked()) { next = now + 5000; void load(true); }
    }
    async function load(automatic = false) {
      if (!alive() || preparing || writing || loading || dialog.open) return;
      if (!automatic) { paused = false; until = Date.now() + 120000; next = Date.now() + 5000; }
      const current = epoch; loading = true;
      try { const data = await api(batch ? '/batch?id=' + encodeURIComponent(batch.id) : '',null); if (current === epoch && alive()) { if (batch) accept(data); else capabilities(data); } }
      catch { if (current === epoch && alive()) { paused = true; show(M("batch_status_not_confirmed_no_automatic")); } }
      finally { loading = false; sync(); o.repaint(); }
    }
    async function preview(action) {
      if (!selection || !alive() || !o.visible() || !known || !enabled || !actions.includes(action) || preparing || writing || loading || unresolved() || o.blocked() || dialog.open) return;
      const ids = [...selection], previous = o.checkedAt(), current = ++epoch;
      preparing = true; plan = null; batch = null; watched = null; expected = { requestId: crypto.randomUUID(), action, registrationIds: ids }; sync();
      show(M("selected_registrations") + ids.join(', ') + M("checking_reconciliation_batch_preview"));
      try {
        const comparison = await o.refresh();
        if (current !== epoch || !alive() || !o.visible()) return;
        const status = comparison?.status;
        if (!status || status.checking !== false || !['aligned','differences','in_progress','needs_review'].includes(status.state) || !status.report || !Number.isSafeInteger(status.checkedAt) || status.checkedAt > Date.now() || Date.now() - status.checkedAt >= 120000 || Number.isSafeInteger(previous) && status.checkedAt <= previous || JSON.stringify(selection) !== JSON.stringify(ids)) throw new Error('Fresh batch comparison unavailable');
        owned = true; o.setBusy(true);
        const data = await api('/batch/preview','preview',expected);
        if (current !== epoch || !alive() || !o.visible()) return;
        accept(data); if (!batch.canConfirm || batch.confirmed || batch.jobs.some(job => job.expiresAt <= Date.now())) throw new Error('Unconfirmable batch');
        plan = batch; find('title').textContent = names[action] + M("text") + ids.length + M("registrations_confirm"); find('text').textContent = plan.confirmationText;
        find('yes').dataset.actionRisk = action === 'delete_database' ? 'warning' : 'neutral';
        find('scope').textContent = M("entire_registrations") + ids.map(value => '#' + value).join(', ') + '. ' + (action === 'delete_database' ? M("router_accounts_remain_automatic_expiry_cleanup_2") : action === 'adopt_router' ? M("only_change_database_assignments_router_unchanged") : M("create_missing_router_accounts_with_stored_2"));
        function list(key, values) { const node = find(key); node.replaceChildren(); for (const value of values) { const item = document.createElement('li'); item.textContent = value; node.append(item); } }
        list('devices',plan.jobs.map(job => M("registration") + job.registrationId + M("all_devices") + (job.deviceIds.map(value => '#' + value).join(', ') || M("none")));
        list('effects',plan.jobs.flatMap(job => job.effects.length ? job.effects.map(effect => M("registration") + job.registrationId + M("device_2") + effect.deviceId + ' · ' + effect.username + ' · ' + (effect.effect === 'update_database_reference' ? M("adjust_database_assignment") : M("create_router_account"))) : [M("registration") + job.registrationId + M("delete_guest_data_router_unchanged")]));
        if (typeof dialog.showModal !== 'function') throw new Error('Dialog unavailable'); ownDialog = true; dialog.showModal();
      } catch { if (current === epoch && alive()) { plan = null; show(M("no_confirmable_batch_preview_received_no")); } }
      finally { preparing = false; if (!ownDialog) release(); sync(); }
    }
    find('yes').addEventListener('click', async () => {
      if (!ready() || writing || loading || preparing) return;
      const selected = plan, current = epoch; used.add(selected.id + ':' + selected.digest); plan = null; uncertain = true; writing = true; ownDialog = false; dialog.close(); sync();
      show(M("sending_batch_confirmation_no_completion_confirmed"));
      try { const data = await api('/batch/confirm','confirm',{ id: selected.id, digest: selected.digest, confirmationText: selected.confirmationText, confirmed: true }); if (current === epoch && alive()) { if (data?.batch?.confirmed !== true) throw new Error('Unconfirmed batch'); accept(data); } }
      catch { if (current === epoch && alive()) show(M("outcome_batch_confirmation_unclear_only_check")); }
      finally { writing = false; release(); sync(); }
    });
    async function dismiss(cancel) {
      if (!ownDialog || writing || preparing) return;
      const selected = plan, current = epoch; ownDialog = false; plan = null; dialog.close();
      if (!cancel || !selected || !alive()) { show(M("no_batch_confirmation_sent_no_execution")); release(); sync(); return; }
      writing = true; uncertain = true; used.add(selected.id + ':' + selected.digest); sync();
      try { const data = await api('/batch/cancel','cancel',{ id: selected.id, confirmed: true }); if (current === epoch && alive()) { if (!data?.batch?.jobs?.every(job => job.status === 'cancelled')) throw new Error('Unconfirmed cancellation'); accept(data); } }
      catch { if (current === epoch && alive()) show(M("batch_cancellation_not_confirmed_only_check")); }
      finally { writing = false; release(); sync(); }
    }
    find('no').addEventListener('click',() => { void dismiss(true); });
    dialog.addEventListener('cancel',() => { void dismiss(false); });
    function leave() { if (preparing) { epoch++; plan = null; } if (ownDialog) void dismiss(false); }
    document.addEventListener?.('guest-admin-tabchange',event => { if (event.detail?.tab !== 'router') leave(); });
    document.addEventListener?.('visibilitychange',() => { if (!o.visible()) leave(); });
    statusButton.addEventListener('click',() => { if (!statusButton.disabled) void load(); });
    function controls(container, groups) {
      let bar = container.querySelector('[data-router-batch-actions]');
      if (!bar) { bar = document.createElement('section'); bar.setAttribute('data-router-batch-actions',''); container.append(bar); }
      bar.replaceChildren(); bar.hidden = false; selection = null;
      const ids = groups.map(group => group.rows[0]?.reference?.registrationId);
      const valid = ids.length >= 1 && ids.length <= 25 && ids.every(id) && new Set(ids).size === ids.length && groups.every((group,index) => group.rows.length && group.rows.every(row => row.reference?.registrationId === ids[index] && ['users','sessions','cookies'].every(kind => Array.isArray(row[kind])) && Array.isArray(row.issues) && !row.issues.some(issue => ['invalid_database_reference','conflicting_database_reference','duplicate_router_username','protected_router_user'].includes(issue))));
      if (valid) selection = [...ids].sort((a,b) => a-b);
      const title = document.createElement('p'); title.textContent = valid ? M("actions_entire_selection") + selection.map(value => '#' + value).join(', ') : groups.length === 0 ? M("select_at_least_one_entry") : M("actions_require_1_25_unique_completely"); bar.append(title);
      for (const action of ['restore_router','adopt_router','delete_database']) { const button = document.createElement('button'); button.type = 'button'; button.className = 'secondary-button'; button.dataset.routerBatchAction = action; button.setAttribute('data-router-batch-action',action); button.textContent = names[action] + M("entire_selection"); button.addEventListener('click',() => { if (!button.disabled) void preview(action); }); bar.append(button); }
      sync();
    }
    return { sync, load, controls, active };
  })`;
}

function routerUnifiedActionsBrowserInitializer(): string {
  return String.raw`(function(o) {
    const area=o.panel.querySelector('[data-router-batch]');
    if (!area) return { sync() {},load() {},controls() {},active() { return false; } };
    const find=key => area.querySelector('[data-router-batch-'+key+']');
    const dialog=find('dialog'), message=find('message'), statusButton=find('status'), selectionText=find('selection'), reasons=find('reasons'), results=find('results'), yes=find('yes'), no=find('no');
    const names={ adopt_router:M("router_database"),restore_router:M("database_router"),delete_database:M("delete_database_only"),delete_router:M("delete_router_only"),delete_guest:M("delete_database_router") };
    const labels={ preview_pending:M("preview_requested"),preview_running:M("creating_preview"),awaiting_confirmation:M("preview_ready_not_confirmed_yet"),execution_pending:M("waiting_execution_2"),executing:M("execution_running"),succeeded:M("completion_confirmed"),failed:M("preview_failed"),expired:M("preview_expired"),cancelled:M("preview_cancelled"),needs_review:M("review_required_partial_changes_possible") };
    const routes={ maintenance:['/api/maintenance/router-maintenance','router-maintenance-batch'],cleanup:['/api/maintenance/router-cleanup','router-cleanup-batch'],import:['/api/maintenance/router-import','router-import-batch'],deletion:['/api/maintenance/guest-deletion-takeover','guest-deletion-batch'] };
    const positive=value => Number.isSafeInteger(value) && value>0 && value<=2147483647;
    const record=value => typeof value==='string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value)<=9223372036854775807n;
    const uuid=value => typeof value==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
    const digest=value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
    const safe=value => typeof value==='string' && value.trim().length>0 && value.length<=2000 && !/[\x00-\x1f\x7f]/.test(value);
    const owner=name => { const match=typeof name==='string' && /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(name); return match && positive(Number(match[1])) && positive(Number(match[2])) ? [Number(match[1]),Number(match[2])] : null; };
    const routerId=value => typeof value==='string' && /^\*[a-fA-F0-9]+$/.test(value) && !/^\*0+$/.test(value);
    const used=new Set(); let groups=[],known=false,enabled=new Set(),batch=null,expected=null,preparing=false,writing=false,reading=false,uncertain=false,attempt=null,epoch=0,wasAuthorized=false,mayOpen=false,paused=false,until=0,next=0,refreshed=null;
    const alive=() => o.authorized();
    const reviewTargets=new Map();
    let settledSuccess=null,forceState=null,forcePlan=null,forceIds=[],forceSignature='',forceRequest=null,forceMessage='',forceApplied=false,forceRequested=false,forceEnabled=false;
    const overview=document.createElement('details'), overviewTitle=document.createElement('summary'), overviewRefresh=document.createElement('button'), overviewList=document.createElement('ul');
    overview.hidden=true;statusButton.hidden=true;overviewTitle.textContent=M("own_batch_jobs_also_after_reloading");overviewRefresh.type='button';overviewRefresh.className='secondary-button';overviewRefresh.textContent=M("refresh_job_list");overview.append(overviewTitle,overviewRefresh,overviewList);area.append(overview);
    overviewRefresh.addEventListener('click',() => { if (alive() && !preparing && !writing && !reading && !dialog.open) void readOverview(); });
    const terminal=() => !!batch && batch.jobs.every(job => ['succeeded','failed','expired','cancelled'].includes(job.status) || batch.confirmed && job.status==='needs_review');
    const unresolved=() => uncertain || !!expected && (!batch || !terminal());
    const active=() => alive() && (preparing || writing || forceState && forceState!=='released' || !forceState && (dialog.open && !batch?.confirmed && !uncertain || !paused && !!expected && (uncertain || !!batch && batch.jobs.some(job => ['preview_pending','preview_running','execution_pending','executing'].includes(job.status)))));
    function show(value) { message.textContent=value; message.hidden=!alive() || !value; }
    function list(node,values) { node.replaceChildren(); for (const value of values) { const item=document.createElement('li'); item.textContent=value; node.append(item); } }
    function scope(action) {
      if (!groups.length) return { error:M("select_at_least_one_entry") };
      if (groups.length>25) return { error:M("select_at_most_25_entries_entire") };
      const refs=[],orphans=[],targets=new Set(),absent=new Set(),keys=[];
      for (const group of groups) {
        if (!group || !Array.isArray(group.rows) || !group.rows.length) return { error:M("selection_no_longer_present_in_report") };
        const first=group.rows[0], knownGroup=!!first.reference, registration=first.reference?.registrationId;
        if (knownGroup && !positive(registration)) return { error:M("invalid_registration_assignment") };
        keys.push(knownGroup ? 'registration:'+registration : 'router:'+first.username);
        for (const row of group.rows) {
          const name=row.reference?.username ?? row.username, identity=owner(name);
          if (!identity || !!row.reference!==knownGroup || knownGroup && (row.reference.registrationId!==registration || identity[0]!==registration || identity[1]!==row.reference.deviceId) || !['users','sessions','cookies'].every(kind => Array.isArray(row[kind])) || !Array.isArray(row.issues) || row.issues.some(issue => ['invalid_database_reference','conflicting_database_reference','duplicate_router_username','protected_router_user','stored_id_reassigned'].includes(issue))) return { error:M("selection_contradictory_protected_router_lists_incomplete") };
          for (const kind of ['users','sessions','cookies']) if (row[kind].some(entry => !entry || !routerId(entry.id) || entry.username!==name)) return { error:M("router_identity_selection_not_confirmed_unambiguously") };
          if (row.reference?.userId && /^\*0+$/.test(row.reference.userId)) return { error:M("protected_router_target") };
          if (row.users.length+row.sessions.length+row.cookies.length) targets.add(name); else absent.add(name);
          (knownGroup ? refs : orphans).push(identity[0]);
        }
      }
      let internal=action,family='maintenance',params;
      if (action==='adopt_router' && groups.some(group => !group.rows.some(row => row.users.length === 1))) return { error:M("router_database_needs_existing_router_account") };
      if (action==='adopt_router' && orphans.length && !refs.length) { const selected=new Set(groups.flatMap(group => group.rows.map(row => row.username))), available=o.inventory(); if (available.some(row => !row.reference && orphans.includes(owner(row.username)?.[0]) && !selected.has(row.username))) return { error:M("router_database_always_imports_entire_registration") }; }
      if (action==='delete_router') { family='cleanup'; const values=[...targets].sort((a,b) => a.localeCompare(b)); if (!values.length) return { error:M("entire_selection_there_are_already_no") }; if (values.length>25) return { error:M("select_at_most_25_router_targets") }; params={ targets:values.map(username => ({ kind:'router',username })) }; }
      else {
        if (action==='adopt_router' && refs.length && orphans.length) return { error:M("router_database_select_known_guests_plain") };
        if (orphans.length && action!=='adopt_router') return { error:M("action_needs_existing_database_registration_each") };
        if (action==='adopt_router' && orphans.length) { internal='import_router'; family='import'; }
        if (action==='delete_guest') family='deletion';
        const ids=[...new Set(orphans.length ? orphans : refs)].sort((a,b) => a-b); if (!ids.length || ids.length>25) return { error:M("select_1_25_registrations_per_job") };
        params={ registrationIds:ids,...(family==='maintenance' ? { action:internal } : {}) };
      }
      return { action,internal,family,params,keys:keys.sort(),absent:action==='delete_router' ? [...absent].sort() : [],signature:JSON.stringify([internal,params,keys.sort(),action==='delete_router' ? [...absent].sort() : []]) };
    }
    function replaceable(action) {
      const value=scope(action);
      return !value.error && !!expected && Object.hasOwn(routes,expected.family) && value.family===expected.family && JSON.stringify(expected.family==='cleanup' ? expected.params.targets : expected.params.registrationIds)===JSON.stringify(expected.family==='cleanup' ? value.params.targets : value.params.registrationIds) && !!batch && !batch.confirmed && !uncertain && !used.has('cancel:'+batch.id) && JSON.stringify(expected.keys)===JSON.stringify(value.keys) && batch.jobs.every(job=>!job.confirmed && job.status==='awaiting_confirmation');
    }
    async function supersedePreview(action,current) {
      if (!replaceable(action)) return;
      const selected=batch;
      used.add('cancel:'+selected.id);attempt='cancel';uncertain=true;
      const data=await api('/batch/cancel',{id:selected.id,confirmed:true});
      if (current!==epoch || !alive()) throw new Error('Cancellation observation interrupted');
      const checked=validate(data.batch);
      if (checked.value.confirmed || !checked.value.jobs.every(job=>job.status==='cancelled')) throw new Error('Cancellation unconfirmed');
      accept(data);
      expected=null;batch=null;attempt=null;uncertain=false;results.replaceChildren();show('');
    }
    async function resumeSelection(chosen,current) {
      if (expected) return true;
      const response=await fetch('/api/maintenance/batch-overview',{cache:'no-store',headers:{Accept:'application/json'},signal:AbortSignal.timeout(15000)});
      if (response.status===403) { o.forbidden();throw new Error('Locked'); }
      if (!response.ok) throw new Error('Previous jobs unavailable');
      const data=await response.json();
      if (!data || !Array.isArray(data.entries) || data.entries.length>50 || data.truncated!==false) throw new Error('Previous jobs incomplete');
      if (current!==epoch || !alive() || !o.visible()) return false;
      for (const entry of data.entries) {
        if (!entry || entry.readable!==true || entry.family!==chosen.family || entry.action!==chosen.action || !record(entry.id) || !uuid(entry.requestId)) continue;
        const exact=JSON.stringify(chosen.family==='cleanup' ? entry.targets : entry.registrationIds)===JSON.stringify(chosen.family==='cleanup' ? chosen.params.targets : chosen.params.registrationIds);
        if (!exact) continue;
        expected={...chosen,requestId:entry.requestId};batch=null;attempt='status';uncertain=true;mayOpen=false;
        const observed=await api('/batch?id='+encodeURIComponent(entry.id));
        if (current!==epoch || !alive() || !o.visible()) return false;
        const checked=validate(observed.batch);
        if (checked.value.id!==entry.id) throw new Error('Previous job identity changed');
        const settled=checked.value.confirmed ? checked.value.jobs.every(job=>['succeeded','failed','expired','cancelled'].includes(job.status)) : checked.value.jobs.every(job=>['failed','expired','cancelled'].includes(job.status));
        if (settled) { expected=null;batch=null;attempt=null;uncertain=false;continue; }
        accept(observed);
        if (!replaceable(chosen.action)) { mayOpen=!batch.confirmed;paused=false;until=Date.now()+120000;next=Date.now()+3000;openStatus();return false; }
        await supersedePreview(chosen.action,current);
        if (current!==epoch || !alive() || !o.visible()) return false;
      }
      return true;
    }
    function reason(action) {
      if (!alive()) return M("superadmin_unlock_required");
      if (preparing || writing || reading || o.blocked() || dialog.open) return M("finish_current_request_preview_first");
      if (unresolved() && !replaceable(action)) return scope(action).error || ''; // Existing action opens status only.
      const value=scope(action); if (value.error) return value.error;
      // Review receipts are opened through the existing action and common dialog.
      if (!known) return M("loading_action_approvals_check_job_status");
      if (!enabled.has(value.internal)) return M("action_has_not_been_unlocked_on_2");
      return '';
    }
    function sameSelection() { return expected && scope(expected.action).signature===expected.signature; }
    function entries(value,reg,username) {
      if (!value || !['users','sessions','cookies'].every(kind => Array.isArray(value[kind]))) throw new Error('Incomplete router preview');
      let count=0; const lines=[];
      for (const kind of ['users','sessions','cookies']) { const ids=new Set(); for (const entry of value[kind]) { const id=owner(entry?.username); if (++count>100 || !entry || !routerId(entry.id) || ids.has(entry.id) || !id || username && entry.username!==username || reg && id[0]!==reg) throw new Error('Invalid router preview'); ids.add(entry.id); lines.push(({ users:M("router_account"),sessions:M("session"),cookies:'Cookie' })[kind]+' '+entry.id+' · '+entry.username); } }
      return lines;
    }
    function validate(value) {
      if (!expected || !value || !record(value.id) || !uuid(value.requestId) || value.requestId!==expected.requestId || value.action!==expected.internal || typeof value.confirmed!=='boolean' || typeof value.canConfirm!=='boolean' || !Array.isArray(value.jobs) || value.jobs.length<1 || value.jobs.length>25 || value.digest!==null && !digest(value.digest) || value.confirmationText!==null && !safe(value.confirmationText) || batch && value.id!==batch.id) throw new Error('Invalid common batch');
      const cleanup=expected.family==='cleanup', selection=cleanup ? expected.params.targets : expected.params.registrationIds;
      if (JSON.stringify(cleanup ? value.targets : value.registrationIds)!==JSON.stringify(selection) || value.jobs.length!==selection.length) throw new Error('Batch scope changed');
      if (batch?.confirmed && (!value.confirmed || value.digest!==batch.digest || value.confirmationText!==batch.confirmationText)) throw new Error('Confirmed batch changed');
      const children=new Set(), devices=new Set(), importedRouterIds=new Set(), lines=[];
      for (let index=0; index<value.jobs.length; index++) {
        const job=value.jobs[index]; if (!job || !(cleanup ? uuid(job.id) : record(job.id)) || children.has(job.id) || !cleanup && job.id===value.id || !Object.hasOwn(labels,job.status) || cleanup && job.username!==selection[index].username || !cleanup && (job.registrationId!==selection[index] || typeof job.confirmed!=='boolean' || job.confirmed!==value.confirmed)) throw new Error('Invalid batch child'); children.add(job.id);
        if (value.canConfirm && (value.confirmed || job.status!=='awaiting_confirmation' || !Number.isSafeInteger(cleanup ? value.expiresAt : job.expiresAt) || (cleanup ? value.expiresAt : job.expiresAt)<=Date.now() || (cleanup ? value.expiresAt : job.expiresAt)>Date.now()+120000)) throw new Error('Expired batch');
        if (!value.canConfirm) continue;
        if (!cleanup && (!digest(job.digest) || !Array.isArray(job.deviceIds) || job.deviceIds.length>1000 || !job.deviceIds.every(positive) || new Set(job.deviceIds).size!==job.deviceIds.length)) throw new Error('Invalid device scope');
        if (!cleanup) { for (const id of job.deviceIds) { if (devices.has(id)) throw new Error('Duplicate device'); devices.add(id); } lines.push(M("entire_registration")+job.registrationId+M("devices")+(job.deviceIds.map(id => '#'+id).join(', ') || M("none"))); }
        if (expected.family==='import') {
          if (!Array.isArray(job.targets) || job.targets.length<1 || job.targets.length>100 || !safe(job.confirmationText) || !Number.isSafeInteger(job.createdAt) || job.expiresAt<=job.createdAt || job.expiresAt-job.createdAt>120000) throw new Error('Invalid import preview');
          const ids=[]; for (const target of job.targets) { const id=owner(target?.username); if (!id || id[0]!==job.registrationId || !routerId(target.routerId) || importedRouterIds.has(target.routerId) || ids.includes(id[1])) throw new Error('Invalid import identity'); importedRouterIds.add(target.routerId); ids.push(id[1]); lines.push(target.username+M("router_id")+target.routerId+M("new_database_registration_router_unchanged")); } if (JSON.stringify(ids)!==JSON.stringify(job.deviceIds)) throw new Error('Import device mismatch'); lines.push(job.confirmationText);
        } else if (expected.family==='maintenance') {
          if (job.action!==expected.internal || !safe(job.confirmationText) || !Number.isSafeInteger(job.createdAt) || job.expiresAt<=job.createdAt || job.expiresAt-job.createdAt>120000 || !Array.isArray(job.effects) || job.effects.length>1000 || expected.internal==='delete_database' && job.effects.length) throw new Error('Invalid maintenance preview');
          const seen=new Set(); for (const effect of job.effects) { const id=owner(effect?.username); if (!id || id[0]!==job.registrationId || id[1]!==effect.deviceId || !job.deviceIds.includes(effect.deviceId) || seen.has(effect.deviceId) || effect.effect!==(expected.internal==='adopt_router' ? 'update_database_reference' : 'create_router_account')) throw new Error('Invalid maintenance effect'); seen.add(effect.deviceId); lines.push(effect.username+' · '+(effect.effect==='update_database_reference' ? M("adjust_database_assignment_router_unchanged") : M("create_router_account_do_not_extend"))); } if (expected.internal!=='delete_database' && !job.effects.length) throw new Error('Empty maintenance plan'); lines.push(job.confirmationText);
        } else if (expected.family==='deletion') { const changes=entries(job.preview,job.registrationId); lines.push(...(changes.length ? changes : [M("no_router_leftovers_in_report_worker")])); lines.push(M("permanently_delete_entire_registration_including_devices")+(job.requiresTakeover ? M("take_over_existing_deletion_job") : '.')); }
      }
      if (value.canConfirm && (!digest(value.digest) || !safe(value.confirmationText))) throw new Error('Missing batch confirmation');
      if (cleanup && value.canConfirm) { if (!Array.isArray(value.preview) || value.preview.length!==selection.length) throw new Error('Missing cleanup preview'); for (let index=0; index<value.preview.length; index++) { const item=value.preview[index]; if (!item || item.jobId!==value.jobs[index].id || item.username!==selection[index].username) throw new Error('Cleanup preview changed'); const changes=entries(item.entries,null,item.username); if (!changes.length) throw new Error('Empty cleanup target'); lines.push(...changes); } for (const name of expected.absent) lines.push(name+M("already_without_router_entries_no_router")); lines.push(M("guest_data_access_status_in_database")); }
      return { value,lines };
    }
    function ready() { return alive() && o.visible() && sameSelection() && !!batch?.canConfirm && !batch.confirmed && !uncertain && !used.has('confirm:'+batch.id+':'+batch.digest) && batch.jobs.every(job => job.status==='awaiting_confirmation' && (expected.family==='cleanup' ? batch.expiresAt : job.expiresAt)>Date.now()); }
    function accept(data) {
      if (!data || typeof data.executionEnabled!=='boolean') throw new Error('Invalid capabilities');
      const checked=validate(data.batch); batch=checked.value;
      for (const job of batch.jobs) {
        const key=expected.family+':'+batch.id+':'+job.id, id=job.registrationId ?? owner(job.username)?.[0];
        if (positive(id) && job.status==='needs_review') reviewTargets.set(key,{registrationId:id,expected:structuredClone(expected),batchId:batch.id});
        else if (['succeeded','failed','expired','cancelled'].includes(job.status)) reviewTargets.delete(key);
      }
      if (batch.confirmed || attempt==='preview' || batch.jobs.every(job => ['awaiting_confirmation','expired','cancelled'].includes(job.status)) && !batch.confirmed) uncertain=false;
      list(results,batch.jobs.map(jobText));
      const succeeded=batch.confirmed && batch.jobs.every(job=>job.status==='succeeded');
      if (succeeded && settledSuccess?.key!==expected.family+':'+batch.id) settledSuccess={key:expected.family+':'+batch.id,checkedAt:o.checkedAt(),reconciled:false};
      const running=batch.jobs.some(job=>['preview_pending','preview_running','execution_pending','executing'].includes(job.status));
      const review=batch.jobs.some(job=>job.status==='needs_review');
      const unsuccessful=batch.jobs.some(job=>['failed','expired','cancelled'].includes(job.status));
      const partial=batch.jobs.some(job=>job.status==='succeeded') && (review || unsuccessful);
      show(names[expected.action]+': '+(uncertain ? M("result_not_confirmed_yet") : succeeded ? 'Erfolgreich.' : running ? M("running") : partial ? M("not_completely_successful_partial_changes_possible") : review ? M("not_successful_changes_not_completely_confirmed") : unsuccessful ? M("not_successful_process_ended") : M("preview_ready_nothing_executed_yet")));
      const successKey=expected.family+':'+batch.id+':'+JSON.stringify(batch.jobs.filter(job=>job.status==='succeeded').map(job=>job.id));
      if (batch.confirmed && batch.jobs.some(job=>job.status==='succeeded') && refreshed!==successKey) { refreshed=successKey;o.afterSuccess(); }
      if (mayOpen && alive() && o.visible() && !batch.confirmed && !uncertain && !batch.jobs.some(job => ['preview_pending','preview_running'].includes(job.status))) { find('title').textContent=names[expected.action]+M("check_original_job"); find('text').textContent=(batch.confirmationText || M("no_confirmable_preview"))+(!sameSelection() ? M("selection_changed_confirmation_locked_original_preview") : ''); list(find('details'),checked.lines); yes.textContent=expected.action==='delete_database' ? M("yes_delete_database_only") : expected.action==='delete_router' ? M("yes_delete_router_only") : expected.action==='delete_guest' ? M("yes_delete_database_router") : expected.action==='adopt_router' ? M("yes_take_over_router_database") : M("yes_restore_database_router"); yes.dataset.actionRisk=['delete_database','delete_router','delete_guest'].includes(expected.action) ? 'warning' : 'neutral'; if (!dialog.open) dialog.showModal(); }
      if (terminal()) paused=true;
    }
    async function api(path,body) {
      if (!alive() || !expected) throw new Error('Locked');
      const route=routes[expected.family], response=await fetch(route[0]+path,{ method:body ? 'POST' : 'GET',cache:'no-store',headers:body ? { Accept:'application/json','Content-Type':'application/json','X-Guest-Admin-Action':path.split('/').pop()+'-'+route[1] } : { Accept:'application/json' },body:body ? JSON.stringify(body) : undefined,signal:AbortSignal.timeout(body ? 20000 : 15000) });
      if (response.status===403) { o.forbidden(); throw new Error('Locked'); }
      const data=await response.json(); if (!response.ok) { const error=new Error('Request unconfirmed'); error.publicMessage=safe(data?.error) ? data.error : M("request_not_confirmed_only_check_status"); error.publicCode=data?.code==='MAINTENANCE_OPERATION_IN_PROGRESS' ? data.code : null; error.rejected=[400,404,409,415,429].includes(response.status); throw error; } return data;
    }
    async function loadCapabilities(current) {
      const values=await Promise.allSettled(['/api/maintenance/router-maintenance','/api/maintenance/router-import','/api/maintenance/batch-capabilities'].map(async (url,index) => { const response=await fetch(url,{ cache:'no-store',headers:{ Accept:'application/json' },signal:AbortSignal.timeout(15000) }); if (response.status===403) { o.forbidden(); throw new Error('Locked'); } if (!response.ok) throw new Error('Unavailable'); const data=await response.json(); if (!data || index<2 && typeof data.executionEnabled!=='boolean' || !Array.isArray(data.actions) || index===2 && data.actions.some(action => !['delete_router','delete_guest'].includes(action))) throw new Error('Invalid capabilities'); return data; }));
      if (current!==epoch || !alive()) return; enabled.clear();
      const maintenance=values[0].status==='fulfilled' ? values[0].value : null, imports=values[1].status==='fulfilled' ? values[1].value : null, deletions=values[2].status==='fulfilled' ? values[2].value : null;
      known=maintenance!==null || imports!==null || deletions!==null; if (maintenance?.executionEnabled===true) for (const action of ['adopt_router','restore_router','delete_database']) if (maintenance.actions.includes(action)) enabled.add(action); if (imports?.executionEnabled===true && imports.actions.includes('import_router')) enabled.add('import_router');
      if (deletions) for (const action of ['delete_router','delete_guest']) if (deletions.actions.includes(action)) enabled.add(action);
    }
    async function readOverview() {
      if (!alive() || overviewRefresh.disabled) return;const current=epoch;overviewRefresh.disabled=true;
      try {
        const response=await fetch('/api/maintenance/batch-overview',{cache:'no-store',headers:{Accept:'application/json'},signal:AbortSignal.timeout(15000)});if(response.status===403){o.forbidden();return;}if(!response.ok)throw new Error('Overview unavailable');const data=await response.json();
        if(!data || !Array.isArray(data.entries) || data.entries.length>50 || typeof data.truncated!=='boolean')throw new Error('Invalid overview');if(current!==epoch || !alive())return;overviewList.replaceChildren();
        for(const entry of data.entries){
          if(!entry || !record(entry.id) || !Object.hasOwn(routes,entry.family) || typeof entry.readable!=='boolean')throw new Error('Invalid overview entry');const item=document.createElement('li');
          if(!entry.readable){item.textContent=M("job_2")+entry.id+M("record_damaged_no_release_retry");overviewList.append(item);continue;}
          if(!uuid(entry.requestId) || !Object.hasOwn(names,entry.action) || entry.family==='cleanup' && (!Array.isArray(entry.targets) || entry.targets.length<1 || entry.targets.length>25 || entry.targets.some(target => target?.kind!=='router' || !owner(target.username))) || entry.family!=='cleanup' && (!Array.isArray(entry.registrationIds) || entry.registrationIds.length<1 || entry.registrationIds.length>25 || !entry.registrationIds.every(positive)))throw new Error('Invalid overview scope');
          item.textContent=M("job_2")+entry.id+' · '+names[entry.action]+' · '+(entry.family==='cleanup' ? entry.targets.map(target=>target.username).join(', ') : entry.registrationIds.map(id=>M("registration")+id).join(', '))+' ';const open=document.createElement('button');open.type='button';open.className='secondary-button';open.textContent=M("open_individual_status");
          open.addEventListener('click',async()=>{if(!alive() || preparing || writing || reading || dialog.open || uncertain || batch?.jobs.some(job=>['execution_pending','executing'].includes(job.status)))return;const params=entry.family==='cleanup' ? {targets:entry.targets} : {registrationIds:entry.registrationIds,...(entry.family==='maintenance' ? {action:entry.action} : {})}, chosen=scope(entry.action);epoch++;expected={family:entry.family,action:entry.action,internal:entry.family==='import' ? 'import_router' : entry.action,params,requestId:entry.requestId,absent:[],signature:!chosen.error && chosen.family===entry.family && JSON.stringify(chosen.params)===JSON.stringify(params) ? chosen.signature : ''};batch=null;attempt='status';uncertain=false;mayOpen=true;await load();});item.append(open);overviewList.append(item);
        }
        if(!data.entries.length)list(overviewList,[M("no_own_batch_jobs_found")]);if(data.truncated){const item=document.createElement('li');item.textContent=M("display_limited_last_50_own_jobs");overviewList.append(item);}
      }catch{if(current===epoch && alive())list(overviewList,[M("job_overview_not_confirmed_no_change")]);}
      finally{overviewRefresh.disabled=false;}
    }
    async function load(automatic=false) {
      if(forceState) return;
      if (!alive() || preparing || writing || reading || dialog.open && batch?.canConfirm && !batch.confirmed && !uncertain) return; const current=epoch; reading=true;
      if (!automatic) { paused=false; until=Date.now()+120000; next=Date.now()+3000; mayOpen=true; } sync();
      try { if (!expected) { await loadCapabilities(current); await readOverview(); } else { const query=batch ? '?id='+encodeURIComponent(batch.id) : '?requestId='+encodeURIComponent(expected.requestId); const data=await api('/batch'+query); if (current===epoch && alive()) accept(data); } }
      catch (error) { if (current===epoch && alive()) { paused=true; show(error.publicMessage || M("status_not_confirmed_no_completion_proven")); } }
      finally { reading=false; sync(); }
    }
    async function preview(action) {
      if (reason(action) || !o.visible()) return;
      if(forceState&&forceState!=='released'){openStatus();return;}
      if(forceState==='released'){forceState=null;forcePlan=null;forceIds=[];forceRequest=null;forceSignature='';forceEnabled=false;forceRequested=false;expected=null;batch=null;attempt=null;uncertain=false;results.replaceChildren();}
      const chosen=scope(action);
      if (expected && (unresolved() && !replaceable(action) || batch?.confirmed && (batch.jobs.some(job=>job.status==='needs_review') || o.followupPending()))) {
        forceRequested=true;o.resumeFollowup();openStatus();await load();return;
      }
      if (!chosen.error) {
        const ids=chosen.family==='cleanup' ? chosen.params.targets.map(target=>owner(target.username)?.[0]) : chosen.params.registrationIds;
        const review=[...reviewTargets.values()].find(item=>ids.includes(item.registrationId));
        if (review) { epoch++;expected=structuredClone(review.expected);batch=null;attempt='status';uncertain=true;openStatus();await load();return; }
      }
      const previous=o.checkedAt(),current=++epoch; forceRequested=false;preparing=true;mayOpen=false;sync();
      try { if (!await resumeSelection(chosen,current)) return; await supersedePreview(action,current); const comparison=await o.refresh({reuseFresh:true}); if (current!==epoch || !alive() || !o.visible()) return; const status=comparison?.status; if (!status || status.checking!==false || !['aligned','differences','in_progress','needs_review'].includes(status.state) || !status.report || !Number.isSafeInteger(status.checkedAt) || status.checkedAt>Date.now() || Date.now()-status.checkedAt>=120000 || comparison.reusedForPreview!==true && Number.isSafeInteger(previous) && status.checkedAt<=previous || scope(action).signature!==chosen.signature) throw new Error('Selection or comparison changed');
        expected={ ...chosen,requestId:crypto.randomUUID() }; batch=null;attempt='preview';uncertain=true;mayOpen=true;paused=false;until=Date.now()+120000;next=Date.now()+3000;writing=true;o.setBusy(true);show(names[action]+M("requesting_shared_preview"));
        const data=await api('/batch/preview',{ requestId:expected.requestId,...expected.params }); if (current===epoch && alive()) accept(data);
      } catch (error) { if (current===epoch && alive()) { paused=true; if(error.publicCode==='MAINTENANCE_OPERATION_IN_PROGRESS'&&attempt==='preview'){uncertain=false;batch=null;attempt='blocked';mayOpen=false;show(error.publicMessage);openStatus();}else{if (error.rejected && attempt==='preview') { uncertain=false;expected=null;batch=null; } show(error.publicMessage || (expected ? M("preview_outcome_unclear_only_check_job") : M("no_current_preview_requested_check_selection")));} } }
      finally { preparing=false;writing=false;o.setBusy(false);sync(); }
    }
    function forceIdsForExpected() {
      if(!expected) return [];
      const values=expected.family==='cleanup' ? [...expected.params.targets.map(target=>owner(target.username)?.[0]),...(expected.absent||[]).map(name=>owner(name)?.[0])] : expected.params.registrationIds;
      if(!Array.isArray(values)||!values.length||!values.every(positive)) return [];
      const ids=[...new Set(values)].sort((a,b)=>a-b);return ids.length<=25?ids:[];
    }
    function forceCandidate() {
      return !!expected && sameSelection() && forceIdsForExpected().length>0 && (attempt==='blocked' || !!batch && batch.jobs.some(job=>job.status==='needs_review'||expected.family==='cleanup'&&job.failureReason==='CLEANUP_OPERATION_IN_PROGRESS') || forceRequested && (uncertain || !!batch?.confirmed && batch.jobs.some(job=>['execution_pending','executing'].includes(job.status))));
    }
    const forceKey=value=>'force-confirm:'+value.id+':'+value.digest;
    const forceCanonical=value=>JSON.stringify([value.id,value.requestId,value.registrationIds,value.digest,value.confirmationText,value.expiresAt,value.items.map(item=>[item.id,item.registrationId,item.action,item.status,item.previousActor,item.version])]);
    function forceReady() {return forceState==='preview' && forceEnabled && !!forcePlan?.canConfirm && forcePlan.status==='awaiting_confirmation' && forcePlan.expiresAt>Date.now() && !used.has(forceKey(forcePlan)) && sameSelection() && expected.signature===forceSignature;}
    function acceptForce(data) {
      const value=data?.release;
      if(data?.scope!=='maintenance'||typeof data.forceReleaseEnabled!=='boolean'||!value||!record(value.id)||value.requestId!==forceRequest||!digest(value.digest)||!safe(value.confirmationText)||JSON.stringify(value.registrationIds)!==JSON.stringify(forceIds)||!Array.isArray(value.items)||value.items.length<1||value.items.length>1000||!['awaiting_confirmation','released'].includes(value.status)||typeof value.canConfirm!=='boolean'||value.originalSuccessClaimed!==false||!Number.isSafeInteger(value.expiresAt)||value.status==='awaiting_confirmation'&&value.expiresAt>Date.now()+120000||value.status==='released'&&(value.canConfirm||!Number.isSafeInteger(value.releasedAt)||value.releasedAt>Date.now())) throw new Error('Invalid force release');
      const children=new Set();for(const item of value.items){if(!item||!record(item.id)||children.has(item.id)||!forceIds.includes(item.registrationId)||!['adopt_router','restore_router','delete_database'].includes(item.action)||!['execution_pending','executing','needs_review'].includes(item.status)||!safe(item.previousActor)||item.previousActor.length>256||!digest(item.version)) throw new Error('Invalid force target');children.add(item.id);}
      if(forcePlan&&forceCanonical(forcePlan)!==forceCanonical(value)) throw new Error('Force approval changed');
      forceEnabled=data.forceReleaseEnabled;forcePlan=value;
      if(value.status==='released'){
        forceState='released';forceMessage=M("maintenance_locks_lifted_administratively_does_not");
        const ids=new Set(value.items.map(item=>item.id));for(const key of reviewTargets.keys()) if(key.startsWith('maintenance:')&&ids.has(key.split(':').pop())) reviewTargets.delete(key);
        if(!forceApplied){forceApplied=true;o.afterSuccess();}
      }else if(used.has(forceKey(value))){forceState='error';forceMessage=M("no_release_proven_same_confirmation_not");}
      else{forceState='preview';forceMessage=M("forcibly_cancel_following_maintenance_jobs_entire");}
      show(forceMessage);
    }
    async function forceExchange(path,body) {
      if(!alive()) throw new Error('Locked');
      const response=await fetch('/api/maintenance/router-maintenance/force-release'+path,{method:body?'POST':'GET',cache:'no-store',headers:body?{Accept:'application/json','Content-Type':'application/json','X-Guest-Admin-Action':path.slice(1)+'-router-maintenance-force-release'}:{Accept:'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(body?20000:15000)});
      if(response.status===403){o.forbidden();throw new Error('Locked');}
      const data=await response.json();if(!response.ok){const error=new Error('Force release unconfirmed');error.publicMessage=safe(data?.error)?data.error:M("forced_release_not_confirmed_no_automatic");throw error;}return data;
    }
    async function forceStep() {
      if(!alive()||!o.visible()||!dialog.open||writing||reading||preparing) return;
      if(forceState==='released') return;
      const mode=forceState,current=epoch;let path,body;
      if(mode==='unknown'&&forcePlan){path='?id='+encodeURIComponent(forcePlan.id);}
      else if(mode==='preview'){
        if(!forceReady()) return;path='/confirm';body={id:forcePlan.id,digest:forcePlan.digest,confirmationText:forcePlan.confirmationText,confirmed:true};used.add(forceKey(forcePlan));forceState='unknown';
      }else{
        if(!forceCandidate()) return;forceIds=forceIdsForExpected();forceSignature=expected.signature;forceRequest=crypto.randomUUID();forcePlan=null;forceApplied=false;forceEnabled=false;forceState='loading';path='/preview';body={requestId:forceRequest,registrationIds:[...forceIds]};
      }
      writing=!!body;reading=!body;paused=true;mayOpen=false;forceMessage=path==='/confirm'?M("confirming_forced_release_no_retry_if"):M("reading_release_preview_release_status_no");o.setBusy(true);sync();
      try{const data=await forceExchange(path,body);if(current===epoch&&alive()) acceptForce(data);}
      catch(error){if(current===epoch&&alive()){forceState=forcePlan&&used.has(forceKey(forcePlan))?'unknown':'error';forceMessage=error.publicMessage||M("release_outcome_not_confirmed_only_read");show(forceMessage);}}
      finally{writing=false;reading=false;o.setBusy(false);sync();}
    }
    function paintForce() {
      find('title').textContent=M("maintenance_locks_administrative_forced_release");find('text').textContent=forceMessage;
      const values=[M("entire_release_selection")+forceIds.map(id=>M("registration")+id).join(', ')+'.'];
      if(forcePlan) for(const item of forcePlan.items) values.push(M("maintenance_job")+item.id+M("registration_2")+item.registrationId+' · '+names[item.action]+' · '+labels[item.status]+M("previous_admin")+item.previousActor);
      values.push(M("only_maintenance_jobs_shown_are_released"));
      values.push(M("router_request_already_running_may_still"));
      values.push(M("originally_chosen_action_not_confirmed_after"));
      if(forceState==='preview'&&!forceReady()) values.push(M("confirmation_locked_release_preview_expired_selection"));
      if(forceState==='released'&&o.followupPending()) values.push(o.followupText());list(find('details'),values);
      yes.hidden=forceState==='released';yes.dataset.actionRisk='warning';no.textContent=M("close");no.disabled=writing||reading;
      yes.textContent=forceState==='preview'?M("yes_forcibly_lift_maintenance_locks"):forceState==='unknown'?M("only_read_release_status"):forceState==='loading'?M("checking"):M("request_new_release_preview");
      yes.disabled=!alive()||writing||reading||preparing||(forceState==='preview'?!forceReady():forceState==='unknown'?!forcePlan:!forceCandidate());
    }
    yes.addEventListener('click',async () => {
      if(forceState||forceCandidate()){await forceStep();return;}
      if (writing || reading || preparing || !dialog.open || !ready()) return;
      const selected=batch,current=epoch,body={ id:selected.id,digest:selected.digest,confirmationText:selected.confirmationText,confirmed:true }; used.add('confirm:'+selected.id+':'+selected.digest);attempt='confirm';uncertain=true;writing=true;mayOpen=false;o.setBusy(true);sync();
      try { const data=await api('/batch/confirm',body); if (current===epoch && alive()) { if (data.batch?.confirmed!==true) throw new Error('Unconfirmed acceptance'); accept(data);paused=false;until=Date.now()+120000;next=Date.now()+3000; } }
      catch (error) { if (current===epoch && alive()) { paused=true;mayOpen=true;show(error.publicMessage || M("confirmation_outcome_unclear_only_check_job_2")); } }
      finally { writing=false;o.setBusy(false);sync(); }
    });
    no.addEventListener('click',async () => {
      if(dialog.open&&!writing&&!reading&&(forceState||forceCandidate())){mayOpen=false;dialog.close();sync();return;}
      if (dialog.open && !writing && (!batch || batch.confirmed || uncertain)) { mayOpen=false;dialog.close();sync();return; }
      if (!dialog.open || !batch || batch.confirmed || !alive() || writing || reading || uncertain || used.has('cancel:'+batch.id)) return;
      const selected=batch,current=epoch;used.add('cancel:'+selected.id);attempt='cancel';uncertain=true;writing=true;mayOpen=false;dialog.close();o.setBusy(true);sync();
      try { const data=await api('/batch/cancel',{ id:selected.id,confirmed:true }); if (current===epoch && alive()) { if (!data.batch?.jobs?.every(job => job.status==='cancelled')) throw new Error('Unconfirmed cancellation'); accept(data); } }
      catch (error) { if (current===epoch && alive()) { paused=true;show(error.publicMessage || M("cancellation_not_confirmed_only_check_job")); } }
      finally { writing=false;o.setBusy(false);sync(); }
    });
    function openStatus() {
      mayOpen=false;
      if (!dialog.open) dialog.showModal();
      paintStatus();sync();
    }
    function jobText(job) {
      const blocked=expected?.family==='cleanup' && job.status==='failed' && job.failureReason==='CLEANUP_OPERATION_IN_PROGRESS';
      return (job.username || M("registration")+job.registrationId)+' · '+(blocked
        ? M("preview_blocked_pending_unresolved_operation_registration")
        : labels[job.status])+(Number.isSafeInteger(job.removed) ? M("removed")+job.removed : '');
    }
    function paintStatus() {
      if (!dialog.open) return;
      if(forceState){paintForce();return;}
      const observing=attempt==='blocked' || !!batch?.confirmed || uncertain || !!batch && !batch.canConfirm;
      yes.hidden=observing;no.textContent=observing ? M("close") : M("cancel_preview");
      if (!observing) return;
      find('title').textContent=(expected ? names[expected.action] : M("job_3"))+' · '+(attempt==='blocked'||batch&&!batch.confirmed&&!batch.canConfirm?M("preview_job_lock"):M("execution_verification"));
      find('text').textContent=batch && !batch.confirmed && !uncertain && batch.jobs.some(job=>job.status==='failed')
        ? M("preview_failed_no_execution_batch_job")
        : message.textContent || M("read_original_job_no_new_execution");
      const values=batch ? batch.jobs.map(jobText) : [M("reading_job_status_no_repeated_confirmation")];
      if (batch) values.unshift(M("original_batch_job")+batch.id+M("entire_original_selection"));
      if (o.followupPending()) values.push(o.followupText());
      else if (settledSuccess?.reconciled && batch?.confirmed && batch.jobs.every(job=>job.status==='succeeded')) values.push(M("inventory_verification_completed")+(o.comparison()?.state==='aligned' ? M("no_differences") : M("note_current_report_with_remaining_differences")));
      if (batch?.jobs.some(job=>job.status==='needs_review')) values.push(M("job_unresolved_matching_inventory_does_not"));
      list(find('details'),values);
      if(forceCandidate()){yes.hidden=false;yes.textContent=M("check_lift_maintenance_locks");yes.dataset.actionRisk='warning';yes.disabled=!alive()||preparing||writing||reading;no.textContent=M("close");}
    }
    function leave() { mayOpen=false; if (dialog.open) dialog.close(); sync(); }
    dialog.addEventListener('cancel',event => { event.preventDefault();leave(); });
    document.addEventListener?.('guest-admin-tabchange',event => { if (event.detail?.tab!=='router') leave(); });
    document.addEventListener?.('visibilitychange',() => { if (!o.visible()) leave(); });
    statusButton.addEventListener('click',() => { if (!statusButton.disabled) void load(); });
    for (const button of area.querySelectorAll('[data-router-batch-action]')) button.addEventListener('click',() => { if (!button.disabled) void preview(button.dataset.routerBatchAction); });
    function sync() {
      if (!alive() && wasAuthorized) { wasAuthorized=false;epoch++;known=false;enabled.clear();batch=null;expected=null;groups=[];uncertain=false;attempt=null;mayOpen=false;paused=true;used.clear();dialog.close();find('text').textContent='';find('details').replaceChildren();results.replaceChildren();show(''); } else if (alive()) wasAuthorized=true;
      if(!alive()){overviewList.replaceChildren();reviewTargets.clear();settledSuccess=null;forceState=null;forcePlan=null;forceIds=[];forceRequest=null;forceSignature='';forceEnabled=false;forceRequested=false;}
      const explanation=[]; for (const button of area.querySelectorAll('[data-router-batch-action]')) { const why=reason(button.dataset.routerBatchAction);button.hidden=false;button.disabled=!!why;button.title=why || M("open_shared_preview_entire_selection");button.setAttribute('aria-disabled',String(!!why));if (why) explanation.push(names[button.dataset.routerBatchAction]+': '+why); }
      selectionText.textContent=groups.length ? groups.length+M("entry_entries_selected_also_with_active")+groups.map(group => group.rows[0]?.reference ? M("registration")+group.rows[0].reference.registrationId : group.rows[0]?.username || M("no_longer_present")).join('; ')+'.' : M("0_selected_select_at_least_one");list(reasons,[...new Set(explanation.map(value => value.slice(value.indexOf(': ')+2)))].filter(value => value!==M("select_at_least_one_entry")));
      statusButton.hidden=true;overview.hidden=true;
      statusButton.disabled=!alive() || preparing || writing || reading || dialog.open; statusButton.textContent=reading ? M("checking") : M("check_result");yes.disabled=preparing || writing || reading || !ready();no.disabled=writing || (!batch?.confirmed && !uncertain && reading);
      yes.hidden=!!batch?.confirmed || uncertain;paintStatus();
      const dialogWorking=alive() && (preparing || writing || reading || !forceState && !paused && !!batch && batch.jobs.some(job=>['preview_pending','preview_running','execution_pending','executing'].includes(job.status)) || o.comparison()?.checking===true);
      dialog.setAttribute('aria-busy',String(dialogWorking));
      yes.className='secondary-button';no.className='secondary-button';
      yes.dataset.dialogDelete=String(!forceState && !forceCandidate() && !yes.hidden && ['delete_database','delete_router','delete_guest'].includes(expected?.action));
      const progress=find('progress');
      if(progress){progress.hidden=!dialogWorking;progress.textContent=writing?M("sending_request"):reading?M("reading_status"):o.comparison()?.checking===true?M("inventory_check_running"):M("processing_job");}
      const hideSuccess=!!settledSuccess?.reconciled && !!expected && !!batch?.confirmed && settledSuccess.key===expected.family+':'+batch.id && batch.jobs.every(job=>job.status==='succeeded');
      area.setAttribute('aria-busy',String(preparing || writing || reading));results.hidden=hideSuccess || dialog.open;message.hidden=!alive() || !message.textContent || hideSuccess || dialog.open;
      if (dialog.open && batch && !batch.confirmed && !uncertain && batch.jobs.every(job=>job.status==='awaiting_confirmation') && !ready() && !preparing && !writing && !reading) show(M("preview_expired_selection_changed_no_confirmation"));
      const now=Date.now();if (expected && !terminal() && !paused && now>=until) { paused=true;show(M("automatic_status_check_paused_close_dialog")); }
      if (!forceState && alive() && o.visible() && expected && !terminal() && !paused && now>=next && !preparing && !writing && !reading && (!dialog.open || !batch?.canConfirm || batch.confirmed || uncertain) && !o.blocked()) { next=now+3000;void load(true); }
    }
    function controls(_container,selected) {
      groups=Array.isArray(selected) ? selected : [];const status=o.comparison();
      if (settledSuccess && !o.followupPending() && Number.isSafeInteger(settledSuccess.checkedAt) && ['aligned','differences','in_progress','needs_review'].includes(status?.state) && status.checking===false && status.report && Number.isSafeInteger(status.checkedAt) && status.checkedAt>settledSuccess.checkedAt && status.checkedAt<=Date.now() && Date.now()-status.checkedAt<120000) settledSuccess.reconciled=true;
      sync();
    }
    return { sync,load,controls,active };
  })`;
}

// Static markup and self-contained browser code. Browser initialization reads status but never starts cleanup.
export function routerReconciliationMarkup(): string {
  return `<section class="card" data-router-reconciliation aria-labelledby="router-workspace-title">
  <div class="card-header">
    <div class="card-title history-card-header">
      <h2 class="card-title" id="router-workspace-title">${t("html.router_amp_database")}</h2>
      <div class="history-card-references" data-superadmin-controls hidden>
        <button type="button" class="secondary-button" data-superadmin-lock hidden>${t("html.lock_again")}</button>
        <p class="actor" data-superadmin-expiry aria-live="polite"></p>
      </div>
    </div>
  </div>
  <div class="card-content">
    <section data-superadmin-login aria-label="${escapeHtmlAttribute(t("html.superadmin_approval"))}">
      <p data-superadmin-status role="status" aria-live="polite">${t("html.checking_unlock")}</p>
      <form data-superadmin-form hidden>
        <label>${t("html.superadmin_password")}
          <input class="field-input" type="password" data-superadmin-password autocomplete="off" maxlength="1024" required>
        </label>
        <div class="actions">
          <button type="submit" class="secondary-button" data-superadmin-unlock>${t("html.unlock")}</button>
        </div>
      </form>
    </section>
    <div data-router-workspace hidden>
    <section data-budget-reset aria-label="${escapeHtmlAttribute(t("html.budget_reset_title"))}">
      <h3>${t("html.budget_reset_title")}</h3>
      <p>${t("html.budget_reset_text")}</p>
      <div class="actions"><button type="button" class="secondary-button" data-budget-reset-button>${t("html.budget_reset_button")}</button></div>
      <p data-budget-reset-message role="status" aria-live="polite"></p>
    </section>
    <p data-router-warning role="status" hidden></p>
    <div class="actions">
      <button type="button" class="secondary-button" data-router-status-load hidden>${t("html.load_status")}</button>
      <button type="button" class="secondary-button" data-router-refresh disabled>${t("html.router_reconciliation")}</button>
    </div>
    <p data-router-status role="status" aria-live="polite">${t("html.status_not_loaded_yet")}</p>
    <p data-router-times></p>
    <div class="history-card-category" data-router-summary role="group" aria-label="${escapeHtmlAttribute(t("html.reconciliation_summary"))}"></div>
    <p data-cleanup-live-status role="status" aria-live="polite" hidden></p>
    <p data-guest-deletion-live-status role="status" aria-live="polite" hidden></p>
    <div class="history-controls" data-router-controls>
      <label>${t("html.view")}<select class="field-select" data-router-view><option value="all">${t("html.all_entries")}</option><option value="aligned">${t("html.matches")}</option><option value="differences">${t("html.differences")}</option><option value="orphans">${t("html.router_only")}</option><option value="database_only">${t("html.database_only")}</option><option value="pending">${t("html.pending_operations")}</option><option value="needs_review">${t("html.review_required")}</option></select></label>
      <label>${t("html.search")}<input class="field-input" type="search" data-router-search maxlength="160" placeholder="${escapeHtmlAttribute(t("html.name_phone_e_mail_id_mac"))}"></label>
    </div>
    <div class="history-list" data-router-issues role="list" aria-label="${escapeHtmlAttribute(t("html.differences_between_database_router"))}"></div>
    <section data-router-batch aria-label="${escapeHtmlAttribute(t("html.actions_selected_entries"))}">
      <div class="actions" role="toolbar" aria-label="${escapeHtmlAttribute(t("html.router_database_actions"))}">
        <button type="button" class="secondary-button" data-router-batch-action="restore_router" disabled>${t("html.database_router")}</button>
        <button type="button" class="secondary-button" data-router-batch-action="adopt_router" disabled>${t("html.router_database")}</button>
        <button type="button" class="secondary-button" data-router-batch-action="delete_database" disabled>${t("html.delete_database_only")}</button>
        <button type="button" class="secondary-button" data-router-batch-action="delete_router" disabled>${t("html.delete_router_only")}</button>
        <button type="button" class="secondary-button" data-router-batch-action="delete_guest" disabled>${t("html.delete_database_amp_router")}</button>
      </div>
      <p data-router-batch-selection role="status" aria-live="polite">${t("html.0_selected_select_at_least_one")}</p>
      <ul data-router-batch-reasons aria-label="${escapeHtmlAttribute(t("html.reasons_disabled_actions"))}"></ul>
      <p data-router-batch-message role="status" aria-live="polite" hidden></p>
      <ul data-router-batch-results aria-label="${escapeHtmlAttribute(t("html.individual_status_selected_targets"))}"></ul>
      <button type="button" class="secondary-button" data-router-batch-status>${t("html.check_shared_job_status")}</button>
      <dialog data-router-batch-dialog aria-labelledby="router-batch-dialog-title">
        <h3 id="router-batch-dialog-title" data-router-batch-title>${t("html.confirm_entire_selection")}</h3>
        <p data-router-batch-text></p>
        <p data-router-batch-progress role="status" aria-live="polite" hidden></p>
        <ul data-router-batch-details aria-label="${escapeHtmlAttribute(t("html.complete_shared_preview"))}"></ul>
        <p>${t("html.confirmation_only_applies_step_shown_lifting")}</p>
        <div class="actions"><button type="button" class="secondary-button" data-router-batch-no>${t("html.cancel_preview")}</button><button type="button" class="primary-button" data-router-batch-yes disabled>${t("html.yes_confirm_entire_selection")}</button></div>
      </dialog>
    </section>

    <dialog data-cleanup-dialog aria-labelledby="cleanup-dialog-title">
      <h3 id="cleanup-dialog-title">${t("html.delete_router_only")}</h3>
      <p>${t("html.router_accounts_sessions_cookies_shown_target")}</p>
      <p data-cleanup-dialog-status role="status" aria-live="polite"></p>
      <ul data-cleanup-dialog-entries aria-label="${escapeHtmlAttribute(t("html.affected_router_entries"))}"></ul>
      <div class="actions">
        <button type="button" class="secondary-button" data-cleanup-dialog-status-load>${t("html.load_preview_job_status")}</button>
        <button type="button" class="secondary-button" data-cleanup-dialog-no>${t("html.close_do_not_confirm")}</button>
        <button type="button" class="primary-button" data-cleanup-dialog-yes disabled>${t("html.yes_remove_router_entries_only")}</button>
      </div>
    </dialog>
    <div data-router-expert hidden>
    <section data-router-cleanup hidden aria-hidden="true">
      <!-- Internal cleanup state nodes; visible actions live on the selected entry and in its dialog. -->
      <div class="actions">
        <button type="button" class="secondary-button" data-cleanup-preview disabled>${t("html.request_cleanup_preview")}</button>
        <button type="button" class="secondary-button" data-cleanup-status-load disabled>${t("html.load_job_status")}</button>
        <button type="button" class="secondary-button" data-cleanup-confirm disabled>${t("html.open_confirmation_dialog")}</button>
        <button type="button" class="secondary-button" data-cleanup-cancel disabled>${t("html.cancel_job_that_has_not_started")}</button>
      </div>
      <p>${t("html.selected_router_leftovers_without_database_assignment")}</p>
      <label>${t("html.router_leftover")} <select class="field-select" data-cleanup-target disabled><option value="">${t("html.select_router_leftover")}</option></select></label>
      <div class="actions">
      </div>
      <p data-cleanup-message role="status" aria-live="polite">${t("html.no_cleanup_job_loaded_yet")}</p>
      <ul data-cleanup-entries></ul>
      <label hidden>${t("html.internal_target_name")} <input class="field-input" type="text" data-cleanup-confirm-name maxlength="160" autocomplete="off" disabled></label>
      <div class="actions">
      </div>
    </section>
    </div>
    <section data-guest-deletion-takeover hidden>
      <div data-takeover-manual hidden aria-hidden="true">
      <label>${t("html.registration_id_from_guest_details_not")} <input class="field-input" type="number" min="1" max="2147483647" step="1" data-takeover-registration disabled></label>
      </div>
      <p data-takeover-message hidden></p>
      <ul data-takeover-entries hidden></ul>
      <p data-takeover-phrase hidden></p>
      <label hidden>${t("html.internal_confirmation")} <input class="field-input" type="text" maxlength="96" autocomplete="off" data-takeover-confirm-text disabled></label>
      <dialog data-takeover-dialog aria-labelledby="takeover-confirm-title" aria-describedby="takeover-confirm-description">
        <h3 id="takeover-confirm-title" data-takeover-dialog-title>${t("html.delete_guest_permanently")}</h3>
        <p id="takeover-confirm-description" data-takeover-dialog-text></p>
        <h4>${t("html.affected_devices")}</h4>
        <ul data-takeover-dialog-devices></ul>
        <h4>${t("html.affected_router_entries")}</h4>
        <ul data-takeover-dialog-entries></ul>
        <p>${t("html.entire_registration_all_related_devices_are")}</p>
        <div class="actions">
          <button type="button" class="secondary-button" data-takeover-no>${t("html.no_cancel")}</button>
          <button type="button" class="primary-button" data-takeover-yes>${t("html.yes_take_over_delete")}</button>
        </div>
      </dialog>

    </section>
    </div>
  </div>
</section>`;
}

// Part of the dashboard script (/admin.js); adds no script tag or inline handler.
export function routerReconciliationBrowserScript(): string {
  return `(() => {
${browserMessagesPrelude("GUEST_ADMIN_CONFIG")}
    const panel = document.querySelector("[data-router-reconciliation]");
    if (!panel || panel.dataset.routerReconciliationReady === "true") return;
    panel.dataset.routerReconciliationReady = "true";
    const loadButton = panel.querySelector("[data-router-status-load]");
    const refreshButton = panel.querySelector("[data-router-refresh]");
    const output = panel.querySelector("[data-router-status]");
    const warning = panel.querySelector("[data-router-warning]");
    const times = panel.querySelector("[data-router-times]");
    const summary = panel.querySelector("[data-router-summary]");
    const issues = panel.querySelector("[data-router-issues]");
    const viewSelect = panel.querySelector("[data-router-view]");
    const searchField = panel.querySelector("[data-router-search]");
    let displayedData = null;
    const selectedGroupKeys = new Set();
    function previewItems(destination, texts) {
      if (!destination) return;
      destination.replaceChildren();
      for (const text of texts) { const item = document.createElement("li"); item.textContent = text; destination.append(item); }
    }
    const routerTargetLabel = value => { const match = /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(String(value)); return match ? M("guest") + match[1] + M("device_3") + match[2] : M("selected_router_entry"); };
    const referenceContexts = new Map();
    const expiryContexts = new Map();
    const expiryKey = ref => JSON.stringify([ref?.registrationId, ref?.deviceId, ref?.username, ref?.userId]);
    const expiryLabels = { matched: M("end_times_match"), different: M("end_times_differ"), database_missing: M("db_end_time_not_unambiguously_available"), database_invalid: M("db_end_time_invalid"), marker_missing: M("router_end_time_marker_missing"), marker_invalid: M("router_end_time_marker_invalid") };
    const expiryFor = row => row.reference ? expiryContexts.get(expiryKey(row.reference)) : null;
    const expiryDifferent = row => !!expiryFor(row) && expiryFor(row).state !== "matched";
    function readExpiryComparisons(report) {
      expiryContexts.clear();
      if (report.expiryComparisons === undefined) return;
      if (!Array.isArray(report.expiryComparisons) || report.expiryComparisons.length > 10000) throw new Error("Invalid expiry comparisons");
      for (const item of report.expiryComparisons) {
        const ref = item?.reference, value = item?.comparison;
        if (!ref || !Number.isSafeInteger(ref.registrationId) || ref.registrationId < 1 || !Number.isSafeInteger(ref.deviceId) || ref.deviceId < 1 || typeof ref.username !== "string" || typeof ref.userId !== "string" || !value || !Object.hasOwn(expiryLabels, value.state)) throw new Error("Invalid expiry comparison");
        for (const date of [value.databaseEndsAt, value.routerEndsAt]) {
          if (date !== null && (typeof date !== "string" || date.length !== 24 || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date)) throw new Error("Invalid expiry date");
        }
        if (value.state === "matched" && (!value.databaseEndsAt || !value.routerEndsAt || value.databaseEndsAt.slice(0, 16) !== value.routerEndsAt.slice(0, 16))) throw new Error("Invalid expiry match");
        const key = expiryKey(ref);
        if (expiryContexts.has(key)) throw new Error("Duplicate expiry comparison");
        expiryContexts.set(key, value);
      }
    }
    const referenceKey = reference => reference ? JSON.stringify([reference.registrationId, reference.deviceId, reference.username]) : "";
    function readReferenceContexts(observations) {
      referenceContexts.clear();
      if (observations === undefined || observations === null) return;
      if (!Array.isArray(observations) || observations.length > 10000) throw new Error("Invalid observation inventory");
      const sources = { hotspot_login: M("access"), activation: M("activation"), revocation: M("lock_deletion_job"), reactivation: M("reactivation_title") };
      const states = { prepared: M("state_prepared"), pending: M("state_waiting"), running: M("processing_reported"), retry_pending: M("retry_pending"),
        cleanup_pending: M("cleanup_pending"), needs_review: M("review_required"), succeeded: M("state_completed"), cancelled: M("state_cancelled") };
      for (const item of observations) {
        const ref = item?.reference;
        if (!ref || !Number.isSafeInteger(ref.registrationId) || ref.registrationId < 1 || ref.registrationId > 2147483647 || !Number.isSafeInteger(ref.deviceId) ||
            ref.deviceId < 1 || ref.deviceId > 2147483647 || typeof ref.username !== "string" || !ref.username.trim() || ref.username.length > 160 ||
            typeof item.source !== "string" || !Object.hasOwn(sources, item.source) ||
            typeof item.inProgress !== "boolean" || typeof item.requiresReview !== "boolean" ||
            item.operationStatus !== null && (typeof item.operationStatus !== "string" || !/^[a-z][a-z_]{0,63}$/.test(item.operationStatus))) throw new Error("Invalid observation context");
        const key = referenceKey(ref);
        const context = referenceContexts.get(key) || { messages: new Set(), inProgress: false, requiresReview: false, unresolved: false };
        if (item.guest !== undefined && item.guest !== null) {
          if (typeof item.guest !== "object" || Array.isArray(item.guest)) throw new Error("Invalid guest details");
          const limits = { fullName: 500, hostGuestName: 80, email: 320, phone: 64, clientMac: 32, lastIp: 64, registrationStatus: 64, deviceStatus: 64 };
          const guest = {};
          for (const [field, limit] of Object.entries(limits)) {
            const value = item.guest[field];
            if (value !== undefined && value !== null && (typeof value !== "string" || value.length > limit ||
                Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) throw new Error("Invalid guest field");
            guest[field] = typeof value === "string" ? value.trim() || null : null;
          }
          if (context.guest && JSON.stringify(context.guest) !== JSON.stringify(guest)) {
            context.guest = null; context.guestConflict = true;
          } else if (!context.guestConflict) context.guest = guest;
        }
        context.inProgress ||= item.inProgress;
        context.requiresReview ||= item.requiresReview;
        context.unresolved ||= item.operationStatus !== null && !["succeeded", "cancelled"].includes(item.operationStatus);
        if (item.operationStatus !== null) context.messages.add(sources[item.source] + ": " +
          (Object.hasOwn(states, item.operationStatus) ? states[item.operationStatus] : M("unknown_status_review_required")));
        referenceContexts.set(key, context);
      }
    }
    function comparisonDetails(row) {
      const context = referenceContexts.get(referenceKey(row.reference));
      const attention = !!context && (context.inProgress || context.requiresReview || context.unresolved);
      const complete = ["users", "sessions", "cookies"].every(kind => Array.isArray(row[kind]));
      const owned = complete ? row.users.length + row.sessions.length + row.cookies.length : null;
      const issues = Array.isArray(row.issues) ? row.issues : [];
      let cause, next;
      if (!complete) {
        cause = M("router_lists_row_not_completely_confirmed");
        next = M("run_router_reconciliation_do_not_interpret");
      } else if (issues.some(issue => ["invalid_database_reference", "conflicting_database_reference", "duplicate_router_username", "protected_router_user"].includes(issue))) {
        cause = M("assignment_contradictory_ambiguous_protected");
        next = M("clarify_identity_first_do_not_derive");
      } else if (!row.reference) {
        cause = M("only_present_on_router_no_database");
        next = M("if_router_account_exists_choose_router");
      } else if (row.reference.expectedPresence === "absent" && owned === 0 && attention) {
        cause = M("router_already_cleaned_up_database_operation");
        next = M("check_pending_operation_if_guest_deletion");
      } else if (row.reference.expectedPresence === "absent" && owned > 0) {
        cause = M("router_leftovers_present_although_database_expects");
        next = M("complete_commissioned_guest_deletion_database_router");
      } else if (row.reference.expectedPresence === "absent" && owned === 0) {
        cause = M("no_difference_access_should_no_longer");
        next = M("no_cleanup_required");
      } else if (row.users.length === 0) {
        cause = row.sessions.length + row.cookies.length > 0 ? M("session_cookie_without_related_router_account") : M("database_expects_account_that_missing_on");
        next = M("if_needed_choose_database_router_preview");
      } else if (issues.some(issue => ["router_id_changed", "stored_id_reassigned", "stored_id_missing"].includes(issue))) {
        cause = M("stored_current_router_identity_differ");
        next = M("router_database_checks_assignment_known_guest");
      } else if (expiryDifferent(row)) {
        cause = expiryLabels[expiryFor(row).state];
        next = M("check_database_router_end_time_do");
      } else {
        cause = attention ? M("no_router_difference_pending_database_operation") : M("reconciliation_assignment_without_detected_router_difference");
        next = attention ? M("check_pending_operation_before_choosing_change") : M("no_cleanup_from_report_required");
      }
      const operation = context ? context.messages.size ? [...context.messages].join("; ") : M("no_pending_operation_status_reported_assignment")
        : M("no_operation_details_assignment_in_report");
      return { context, attention, cause, next, operation: operation + (attention ? M("reported_status_no_proof_currently_held") : "") };
    }
    function rowState(row) {
      const context = comparisonDetails(row).context;
      const complete = ["users", "sessions", "cookies"].every(kind => Array.isArray(row[kind]));
      if (!complete || !Array.isArray(row.issues) || context?.requiresReview || context?.guestConflict || row.issues.some(issue => ["invalid_database_reference", "conflicting_database_reference", "duplicate_router_username", "protected_router_user", "stored_id_reassigned"].includes(issue))) return "needs_review";
      if (context?.inProgress || context?.unresolved) return "pending";
      if (!row.reference) return "orphans";
      return row.issues.length || expiryDifferent(row) ? "differences" : "aligned";
    }
    const cardStateLabels = { aligned: M("matches"), differences: M("difference"), orphans: M("router_only"), pending: M("operation_pending"), needs_review: M("review_required") };
    const cardStateRank = { aligned: 0, orphans: 1, differences: 2, pending: 3, needs_review: 4 };
    const endpoint = "/api/maintenance/router-reconciliation";
    const labels = { aligned: M("reconciliation_without_differences"), differences: M("differences_detected"),
      in_progress: M("guest_operations_running_result_not_final"), needs_review: M("technical_review_required"),
      unknown: M("router_state_not_confirmed"), stale: M("stored_reconciliation_outdated") };
    const reasons = { not_checked: M("no_reconciliation_run_yet"), database_unavailable: M("database_not_available"),
      database_inventory_invalid: M("database_inventory_not_reliable"), router_unavailable: M("router_query_failed"),
      router_snapshot_invalid: M("router_response_incomplete_invalid"), database_changed_during_check: M("inventory_changed_during_check"),
      comparison_failed: M("comparison_failed"), stale_result: M("result_no_longer_current") };
    const issueLabels = { invalid_database_reference: M("invalid_database_assignment"), conflicting_database_reference: M("contradictory_assignments"),
      router_user_missing: M("router_account_missing"), stored_id_missing: M("stored_router_id_missing"), router_id_changed: M("router_id_different"),
      stored_id_reassigned: M("stored_router_id_belongs_another_account"), duplicate_router_username: M("ambiguous_router_name"),
      protected_router_user: M("protected_router_account"), dynamic_state_without_user: M("session_cookie_without_account"),
      database_reference_missing: M("no_database_assignment"), unexpected_router_presence: M("router_leftovers_despite_expected_absence") };
    let enabled = false, busy = false, reading = false, sequence = 0, reconcileAfterChange = false;
    let changeRevision=0, followupNext=0, followupBaseline=null, followupState='idle';
    function markChanged() { changeRevision++;reconcileAfterChange=true;followupBaseline=Date.now();followupNext=0;followupState='pending'; }
    function followupText() {
      if (!reconcileAfterChange) return '';
      const seconds=Math.max(0,Math.ceil((refreshLimitedUntil-Date.now())/1000));
      return M("confirmed_changes_carried_out_inventory_not")+(seconds ? M("automatic_inventory_check_in")+seconds+M("seconds") : followupState==='running' ? M("inventory_check_running") : followupState==='paused' ? M("verification_not_confirmed_close_dialog_open") : M("automatic_inventory_check_pending"));
    }
    function settleFollowup(status,revision) {
      if (!reconcileAfterChange || revision!==changeRevision || status?.checking!==false || !['aligned','differences','in_progress','needs_review'].includes(status.state) || !status.report || !Array.isArray(status.report.rows) || !Array.isArray(status.report.orphans) || !Number.isSafeInteger(status.checkedAt) || status.checkedAt>Date.now() || Date.now()-status.checkedAt>=120000 || status.checkedAt<=followupBaseline) return;
      reconcileAfterChange=false;followupNext=0;followupState='idle';
    }
    let elevated = false, expiresAt = 0, authBusy = false;
    const authEndpoint = "/api/maintenance/godmode";
    const authOutput = panel.querySelector("[data-superadmin-status]");
    const authForm = panel.querySelector("[data-superadmin-form]");
    const passwordField = panel.querySelector("[data-superadmin-password]");
    const unlockButton = panel.querySelector("[data-superadmin-unlock]");
    const lockButton = panel.querySelector("[data-superadmin-lock]");
    const loginArea = panel.querySelector("[data-superadmin-login]");
    const workArea = panel.querySelector("[data-router-workspace]");
    const lockArea = panel.querySelector("[data-superadmin-controls]");
    const expiryOutput = panel.querySelector("[data-superadmin-expiry]");
    const takeover = initializeTakeover();
    const cleanup = initializeCleanup();
    const maintenance = panel.querySelector('[data-router-batch]') ? { sync() {}, load() {}, active() { return false; } } : ${routerMaintenanceBrowserInitializer()}({
      panel, issues: { querySelectorAll: selector => [...issues.querySelectorAll(selector)].filter(button => button.dataset.maintenanceAction !== 'import_router') },
      authorized: () => elevated && Date.now() < expiresAt,
      visible: () => visible(),
      blocked: () => busy || reading || authBusy || !enabled,
      setBusy: value => { busy = value; authControls(); },
      checkedAt: () => displayedData?.status?.checkedAt,
      refresh: () => refreshRouter(true),
      forbidden: () => applyElevation({ enabled: true, active: false, expiresAt: null }),
      afterSuccess: markChanged,
      attention: row => comparisonDetails(row).attention,
      repaint: () => repaint()
    });
    const routerImport = panel.querySelector('[data-router-batch]') ? { sync() {}, load() {}, active() { return false; } } : ${routerMaintenanceBrowserInitializer()}({
      panel, importMode: true,
      issues: { querySelectorAll: selector => [...issues.querySelectorAll(selector)].filter(button => button.dataset.maintenanceAction === 'import_router') },
      authorized: () => elevated && Date.now() < expiresAt,
      visible: () => visible(),
      blocked: () => busy || reading || authBusy || !enabled,
      setBusy: value => { busy = value; authControls(); },
      checkedAt: () => displayedData?.status?.checkedAt,
      refresh: () => refreshRouter(true),
      forbidden: () => applyElevation({ enabled: true, active: false, expiresAt: null }),
      afterSuccess: markChanged, repaint: () => repaint()
    });
    const batch = ${routerUnifiedActionsBrowserInitializer()}({
      comparison: () => displayedData?.status,
      inventory: () => (displayedData?.status?.report?.rows || []).concat(displayedData?.status?.report?.orphans || []),
      panel, issues, authorized: () => elevated && Date.now() < expiresAt, visible: () => visible(),
      blocked: () => busy || reading || authBusy || !enabled,
      setBusy: value => { busy = value; authControls(); }, checkedAt: () => displayedData?.status?.checkedAt,
      followupPending: () => reconcileAfterChange,followupText,
      resumeFollowup: () => { if (reconcileAfterChange && followupState==='paused') { followupNext=0;followupState='pending'; } },
      refresh: options => refreshRouter(true, options?.reuseFresh === true), forbidden: () => applyElevation({ enabled: true, active: false, expiresAt: null }),
      afterSuccess: markChanged, repaint: () => repaint()
    });
    function initializeTakeover() {
      if (panel.querySelector('[data-router-batch]')) return { sync() {}, load() {}, card() { return null; }, active() { return false; } };
      const area = panel.querySelector("[data-guest-deletion-takeover]");
      if (!area) return { sync() {}, load() {}, card() { return null; } };
      const target = area.querySelector("[data-takeover-registration]");
      const phrase = area.querySelector("[data-takeover-confirm-text]");
      const hint = area.querySelector("[data-takeover-phrase]");
      const message = area.querySelector("[data-takeover-message]");
      const list = area.querySelector("[data-takeover-entries]");
      const dialog = area.querySelector("[data-takeover-dialog]");
      const dialogText = area.querySelector("[data-takeover-dialog-text]");
      const dialogTitle = area.querySelector("[data-takeover-dialog-title]");
      const dialogDevices = area.querySelector("[data-takeover-dialog-devices]");
      const dialogEntries = area.querySelector("[data-takeover-dialog-entries]");
      const liveStatus = panel.querySelector("[data-guest-deletion-live-status]");
      const yesButton = area.querySelector("[data-takeover-yes]");
      const noButton = area.querySelector("[data-takeover-no]");
      let preparing = false, settleDialog = null, refreshAfterJob = null;
      const base = "/api/maintenance/guest-deletion-takeover";
      const labels = { awaiting_confirmation: M("preview_ready_nothing_deleted_yet"),
        execution_pending: M("deletion_confirmed_waiting_execution"), executing: M("deletion_running"),
        succeeded: M("guest_deletion_confirmed_after_checked_router"),
        expired: M("preview_expired_reconcile_again_request_new"),
        needs_review: M("review_required_partial_changes_possible_no") };
      const kinds = { users: M("router_account"), sessions: M("session"), cookies: "Cookie" };
      let job = null, jobId = null, pendingPreview = null, rejectedDigest = null;
      let working = false, epoch = 0, selected = false, uncertainConfirmation = false;
      let watchedId = null, watchUntil = 0, nextPollAt = 0, watchPaused = false;
      const validId = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
      const alive = () => elevated && !authBusy && Date.now() < expiresAt;
      const executing = () => job && ["execution_pending", "executing"].includes(job.status);
      const progressing = () => alive() && !watchPaused && (working || preparing && !settleDialog || !!executing() || uncertainConfirmation);
      const ready = () => !uncertainConfirmation && job?.canConfirm === true && job.status === "awaiting_confirmation" &&
        job.expiresAt > Date.now() && job.digest !== rejectedDigest && typeof job.digest === "string" &&
        /^[a-f0-9]{64}$/.test(job.digest) && Number(target.value) === job.registrationId;
      function sync() {
        area.hidden = !elevated;
        if (!alive()) { epoch++; job = null; list.replaceChildren(); hint.textContent = ""; phrase.value = "";
          message.textContent = M("guest_deletion_takeover_locked_no_confirmation"); }
        if (!alive() && settleDialog) settleDialog(false);
        const blocked = !alive() || working || preparing || busy || reading;
        const now = Date.now(), running = !!executing() || uncertainConfirmation;
        if (alive() && running && jobId !== watchedId) { watchedId = jobId; watchUntil = now + 120000; nextPollAt = now + 5000; watchPaused = false; }
        if (alive() && running && !watchPaused && now >= watchUntil) { watchPaused = true; message.textContent = M("automatic_status_check_paused_deletion_completion"); }
        const progress = progressing();
        const progressText = working ? M("checking_status_request") : preparing && !settleDialog ? M("preparing_deletion") : uncertainConfirmation ? M("checking_confirmation") : job?.status === "execution_pending" ? M("waiting_execution") : M("guest_deletion_running");
        if (yesButton) yesButton.setAttribute("aria-busy", String(working));
        area.setAttribute("aria-busy", String(progress));
        target.disabled = blocked || !!executing() || uncertainConfirmation;
        if (yesButton) yesButton.disabled = !alive() || !ready();
        phrase.disabled = blocked || !ready();
        for (const button of issues.querySelectorAll("[data-takeover-row]")) {
          button.disabled = blocked || !!executing() || uncertainConfirmation;
          const ownProgress = progress && Number(button.dataset.takeoverRegistration) === Number(target.value);
          button.setAttribute("aria-busy", String(ownProgress));
          button.textContent = ownProgress ? progressText : M("delete_database_router");
        }
        if (job?.status === "awaiting_confirmation" && job.expiresAt <= Date.now()) {
          message.textContent = labels.expired; hint.textContent = ""; list.replaceChildren(); phrase.value = "";
        }
        if (liveStatus) {
          liveStatus.hidden = !alive() || !(selected || jobId || pendingPreview || uncertainConfirmation);
          liveStatus.textContent = liveStatus.hidden ? "" : M("database_router_2") + message.textContent;
        }
        if (running && progress && visible() && !working && !preparing && !busy && !reading && !authBusy && now >= nextPollAt) {
          nextPollAt = now + 5000; void load(true);
        }
      }
      function renderJob(value) {
        if (value !== null && (!value || typeof value.id !== "string" || !/^[1-9][0-9]{0,18}$/.test(value.id) ||
            !validId(value.registrationId) || !Object.hasOwn(labels, value.status) || typeof value.confirmed !== "boolean" ||
            value.confirmationText !== "DELETE REGISTRATION " + value.registrationId + " PERMANENTLY" ||
            !Array.isArray(value.deviceIds) || value.deviceIds.length > 1000 || !value.deviceIds.every(validId) || value.requiresTakeover !== undefined && typeof value.requiresTakeover !== "boolean")) throw new Error("Invalid takeover status");
        if (value?.canConfirm === true) {
          const own = new RegExp("^guest-" + value.registrationId + "-[1-9][0-9]*-[a-f0-9]{8}$");
          for (const kind of Object.keys(kinds)) {
            const entries = value.preview?.[kind];
            if (!Array.isArray(entries) || entries.length > 100 || entries.some(entry => !entry ||
                typeof entry.id !== "string" || entry.id[0] !== "*" || !/^[a-fA-F0-9]+$/.test(entry.id.slice(1)) ||
                /^0+$/.test(entry.id.slice(1)) || typeof entry.username !== "string" || !own.test(entry.username))) throw new Error("Invalid takeover preview");
          }
        }
        if (job?.id !== value?.id || job?.digest !== value?.digest || job?.status !== value?.status) phrase.value = "";
        job = value; list.replaceChildren(); hint.textContent = "";
        if (!job) { message.textContent = M("no_own_takeover_job_found_unclear"); sync(); return; }
        jobId = job.id; pendingPreview = null; target.value = String(job.registrationId);
        if (job.confirmed || job.status === "expired") uncertainConfirmation = false;
        if (job.confirmed && ["execution_pending", "executing"].includes(job.status)) refreshAfterJob = job.id;
        if (job.status === "succeeded" && refreshAfterJob === job.id) { refreshAfterJob = null; markChanged(); }
        message.textContent = M("guest") + job.registrationId + " · " + labels[job.status];
        if (job.confirmed && job.status === "expired") message.textContent = M("registration") + job.registrationId + M("confirmation_stored_preview_period_expired_does");
        if (uncertainConfirmation) message.textContent = M("outcome_confirmation_still_unclear_only_load");
        if (typeof job.errorCode === "string" && /^[A-Z_]{1,64}$/.test(job.errorCode)) message.textContent += M("technical_review_required_error_details_in");
        if (ready()) {
          hint.textContent = M("type_exactly_confirm") + job.confirmationText;
          const devices = document.createElement("li");
          devices.textContent = M("all_devices_registration") + (job.deviceIds.length ? job.deviceIds.map(id => "#" + id).join(", ") : M("none")) + M("not_only_device_on_selected_card"); list.append(devices);
          let count = 0;
          for (const kind of Object.keys(kinds)) for (const entry of job.preview[kind]) {
            count++; const item = document.createElement("li"); item.textContent = kinds[kind] + " " + entry.id + " · " + entry.username; list.append(item);
          }
          if (!count) { const item = document.createElement("li"); item.textContent = M("no_managed_router_leftovers_registration_in"); list.append(item); }
        } else if (job.status === "awaiting_confirmation" && !uncertainConfirmation) message.textContent += M("new_preview_required_no_confirmation_approved");
        if (job.status === "succeeded" && Number.isSafeInteger(job.result?.devicesRemoved)) message.textContent += M("devices_removed") + job.result.devicesRemoved;
        sync();
      }
      async function exchange(path, action, body) {
        if (!alive() || working) return;
        const current = epoch; working = true; sync();
        let problem = M("request_not_confirmed_load_status_no");
        try {
          const suffix = body ? "" : jobId ? "?id=" + encodeURIComponent(jobId) : pendingPreview ? "?requestId=" + encodeURIComponent(pendingPreview.requestId) : "";
          const response = await fetch(base + path + suffix, { method: body ? "POST" : "GET", cache: "no-store",
            headers: body ? { "Content-Type": "application/json", "X-Guest-Admin-Action": action } : { Accept: "application/json" },
            body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(body ? 20000 : 15000) });
          if (response.status === 403) { applyElevation({ enabled: true, active: false, expiresAt: null }); return; }
          const data = await response.json();
          if (!response.ok) {
            if (typeof data.error === "string" && data.error.length < 500) problem = data.error;
            if (current === epoch && body && [400,409,429].includes(response.status)) {
              if (path === "/preview") pendingPreview = null;
              if (path === "/confirm") { uncertainConfirmation = false; if (response.status !== 429) rejectedDigest = body.digest; }
            }
            throw new Error("Takeover request rejected");
          }
          if (body && !data.job) throw new Error("Takeover request unconfirmed");
          if (current === epoch && alive()) { renderJob(data.job); return job; }
        } catch {
          if (current === epoch) { if (!body) watchPaused = true; job = null; list.replaceChildren(); hint.textContent = ""; phrase.value = ""; message.textContent = problem; }
        } finally { working = false; sync(); }
      }
      async function beginPreview(id) {
        if (!alive() || !visible() || working || preparing || busy || reading || executing() || uncertainConfirmation || !validId(id)) return;
        selected = true; const current = ++epoch; preparing = true; job = null; jobId = null; rejectedDigest = null;
        phrase.value = ""; hint.textContent = ""; list.replaceChildren(); target.value = String(id); sync();
        try {
          message.textContent = M("registration") + id + M("reading_router_reconciling_it_with_database");
          if (!await refreshRouter(true) || current !== epoch || !alive() || !visible()) {
            if (current === epoch) message.textContent = M("no_current_reconciliation_confirmed_no_deletion");
            return;
          }
          if (pendingPreview?.registrationId !== id) pendingPreview = { requestId: crypto.randomUUID(), registrationId: id };
          const value = await exchange("/preview", "preview-guest-deletion-takeover", pendingPreview);
          if (!value || current !== epoch || !visible() || !ready()) return;
          if (!dialog || typeof dialog.showModal !== "function") { message.textContent = M("confirmation_dialog_not_available_no_deletion"); return; }
          const body = { id: job.id, registrationId: id, digest: job.digest, confirmationText: job.confirmationText, confirmed: true };
          const counts = Object.keys(kinds).map(kind => job.preview[kind].length + " " + kinds[kind] + M("entries")).join(", ");
          const needsTakeover = job.requiresTakeover !== false;
          if (dialogTitle) dialogTitle.textContent = needsTakeover ? M("take_over_job_delete_guest_permanently") : M("delete_guest_permanently");
          yesButton.textContent = needsTakeover ? M("yes_take_over_delete") : M("yes_delete_guest_permanently");
          dialogText.textContent = M("entire_registration") + id + ": " + job.deviceIds.length + M("device_s_2") + counts + ". " +
            (needsTakeover ? M("take_over_existing_job_its_lock") : M("bindingly_confirm_new_guest_deletion_job"));
          previewItems(dialogDevices, job.deviceIds.length ? job.deviceIds.map(value => M("device") + value) : [M("no_devices_stored")]);
          previewItems(dialogEntries, [...list.children].slice(1).map(item => item.textContent));
          const accepted = await new Promise(resolve => {
            settleDialog = answer => { settleDialog = null; yesButton.onclick = null; noButton.onclick = null; dialog.oncancel = null; dialog.close(); resolve(answer); };
            yesButton.onclick = () => { if (ready() && alive()) settleDialog(true); };
            noButton.onclick = () => settleDialog(false);
            dialog.oncancel = event => { event.preventDefault(); settleDialog(false); };
            dialog.showModal();
          });
          if (!accepted) { if (current === epoch) message.textContent = needsTakeover ? M("no_takeover_confirmed_without_takeover_deletion") : M("no_deletion_confirmed_guest_data_router"); return; }
          if (current !== epoch || !alive() || !visible() || !ready() || job.id !== body.id || job.digest !== body.digest) {
            message.textContent = M("preview_unlock_expired_no_deletion_confirmed"); return;
          }
          refreshAfterJob = body.id; uncertainConfirmation = true;
          message.textContent = M("sending_confirmation_execution_not_confirmed_yet");
          await exchange("/confirm", "confirm-guest-deletion-takeover", body);
        } catch {
          if (settleDialog) settleDialog(false);
          if (current === epoch) message.textContent = M("preparation_confirmation_not_completed_no_further");
        } finally { preparing = false; sync(); }
      }
      function load(automatic = false) {
        if (!preparing && (!selected || jobId || pendingPreview)) {
          if (!automatic) { watchPaused = false; watchUntil = Date.now() + 120000; nextPollAt = Date.now() + 5000; }
          return exchange("", null, undefined);
        }
      }
      function completedId() {
        return job?.status === "succeeded" && job.confirmed === true && !job.errorCode && !uncertainConfirmation ? job.id : null;
      }
      function settleCompleted(id) {
        if (!id || completedId() !== id || working || preparing || pendingPreview || settleDialog) return;
        epoch++;
        job = null; jobId = null; refreshAfterJob = null; rejectedDigest = null;
        selected = false; uncertainConfirmation = false;
        target.value = ""; phrase.value = "";
        hint.textContent = ""; message.textContent = ""; list.replaceChildren();
        sync();
      }
      function leave() { if (preparing && !uncertainConfirmation) { epoch++; if (settleDialog) settleDialog(false); } }
      function card(row) {
        const id = row.reference?.registrationId;
        if (!validId(id) || !["users", "sessions", "cookies"].every(kind => Array.isArray(row[kind])) ||
            !Array.isArray(row.issues) || row.issues.includes("protected_router_user") ||
            row.users.some(entry => /^[*]0+$/.test(entry.id))) return null;
        const button = document.createElement("button"); button.type = "button"; button.className = "secondary-button";
        button.textContent = M("delete_database_router");
        button.dataset.takeoverRegistration = String(id);
        button.setAttribute("data-takeover-row", ""); button.disabled = !alive() || working || busy || reading || !!executing() || uncertainConfirmation;
        button.addEventListener("click", () => { if (!button.disabled) beginPreview(id); }); return button;
      }
      target.addEventListener("input", () => {
        if (working || executing() || uncertainConfirmation) return;
        selected = true; epoch++; job = null; jobId = null; pendingPreview = null; phrase.value = ""; hint.textContent = ""; list.replaceChildren();
        message.textContent = M("registration_selected_delete_checks_database_router"); sync();
      });
      phrase.addEventListener("input", sync);
      return { sync, load, card, leave, completedId, settleCompleted, active: progressing };
    }
    function initializeCleanup() {
      const area = panel.querySelector("[data-router-cleanup]");
      if (!area) return { targets() {}, sync() {}, load() {}, card() { return null; } };
      const target = area.querySelector("[data-cleanup-target]");
      const previewButton = area.querySelector("[data-cleanup-preview]");
      const statusButton = area.querySelector("[data-cleanup-status-load]");
      const confirmButton = area.querySelector("[data-cleanup-confirm]");
      const cancelButton = area.querySelector("[data-cleanup-cancel]");
      const confirmName = area.querySelector("[data-cleanup-confirm-name]");
      const message = area.querySelector("[data-cleanup-message]");
      const list = area.querySelector("[data-cleanup-entries]");
      const dialog = panel.querySelector("[data-cleanup-dialog]");
      const dialogStatus = panel.querySelector("[data-cleanup-dialog-status]");
      const dialogEntries = panel.querySelector("[data-cleanup-dialog-entries]");
      const dialogYes = panel.querySelector("[data-cleanup-dialog-yes]");
      const dialogNo = panel.querySelector("[data-cleanup-dialog-no]");
      // Preserve cancellation in the shared dialog, not in a second cleanup surface.
      if (dialog && cancelButton) dialog.querySelector(".actions")?.append(cancelButton);
      const liveStatus = panel.querySelector("[data-cleanup-live-status]");
      let dialogTarget = null, confirmationUncertain = false;
      const base = "/api/maintenance/router-cleanup";
      const kinds = { users: M("router_account"), sessions: M("session"), cookies: "Cookie" };
      const labels = { preview_pending: M("preview_requested"), preview_running: M("creating_preview"),
        awaiting_confirmation: M("preview_ready_nothing_deleted_yet"), execution_pending: M("cleanup_confirmed_requested"),
        executing: M("cleanup_running"), succeeded: M("router_cleanup_confirmed"),
        needs_review: M("review_required_partial_changes_are_possible"),
        failed: M("preview_failed_cleanup_not_started"), expired: M("preview_expired"), cancelled: M("job_cancelled") };
      let names = new Set(), job = null, jobId = null, pendingPreview = null;
      let writing = false, loading = false, epoch = 0;
      let watchedId = null, watchUntil = 0, nextPollAt = 0, watchPaused = false;
      const alive = () => !panel.querySelector('[data-router-batch]') && elevated && !authBusy && Date.now() < expiresAt;
      const progressing = () => alive() && !watchPaused && (writing || confirmationUncertain || !!job && ["preview_pending", "preview_running", "execution_pending", "executing"].includes(job.status));
      const open = () => job && ["preview_pending", "preview_running", "awaiting_confirmation", "execution_pending", "executing"].includes(job.status);
      const ready = () => job?.canConfirm === true && job.status === "awaiting_confirmation" &&
        new Date(job.expiresAt).getTime() > Date.now() && typeof job.digest === "string" && /^[a-f0-9]{64}$/.test(job.digest);
      function sync() {
        // Keep internal state nodes mounted: the row action uses this same controller.
        area.hidden = true;
        if (!alive()) {
          epoch++; job = null; list.replaceChildren(); confirmName.value = "";
          message.textContent = M("cleanup_locked_do_not_show_any");
        }
        const blocked = !alive() || writing || loading || busy || reading;
        const now = Date.now();
        const running = confirmationUncertain || !!job && ["preview_pending", "preview_running", "execution_pending", "executing"].includes(job.status);
        if (alive() && running && jobId !== watchedId) { watchedId = jobId; watchUntil = now + 120000; nextPollAt = now + 5000; watchPaused = false; }
        if (alive() && running && !watchPaused && now >= watchUntil) { watchPaused = true; message.textContent = M("automatic_status_check_paused_outcome_not_2"); }
        const progress = progressing();
        const progressText = writing ? M("sending_request") : job?.status?.startsWith("preview_") ? M("creating_preview_2") : job?.status === "execution_pending" ? M("waiting_execution") : confirmationUncertain ? M("checking_confirmation") : M("cleanup_running_2");
        area.setAttribute("aria-busy", String(loading || progress));
        target.disabled = blocked || !!open() || !!pendingPreview;
        if (job && ["execution_pending", "executing", "succeeded", "failed", "expired", "cancelled", "needs_review"].includes(job.status)) confirmationUncertain = false;
        if (liveStatus) {
          liveStatus.hidden = !alive() || !(jobId || pendingPreview || confirmationUncertain);
          liveStatus.textContent = liveStatus.hidden ? "" : M("router_only_2") + message.textContent;
        }
        if (dialog?.open) {
          if (!alive()) dialog.close();
          dialogStatus.textContent = message.textContent;
          dialogNo.textContent = M("close");
          previewItems(dialogEntries, list.children.length ? [...list.children].map(item => item.textContent) : ready() ? [M("preview_contains_no_router_entries")] : []);
          dialogYes.disabled = blocked || confirmationUncertain || !ready() || job.username !== dialogTarget;
          dialogYes.setAttribute("aria-busy", String(progress));
          const statusLoad = panel.querySelector("[data-cleanup-dialog-status-load]"); if (statusLoad) statusLoad.disabled = blocked;
        }
        previewButton.disabled = blocked || !!open() || confirmationUncertain || !names.has(target.value);
        previewButton.setAttribute("aria-busy", String(progress));
        previewButton.textContent = progress ? progressText : M("request_cleanup_preview");
        statusButton.disabled = blocked;
        statusButton.setAttribute("aria-busy", String(loading || progress));
        confirmButton.disabled = blocked || confirmationUncertain || !ready();
        cancelButton.disabled = blocked || !job || !["preview_pending", "awaiting_confirmation", "execution_pending"].includes(job.status);
        confirmName.disabled = blocked || !ready();
        if (open() && names.has(job.username)) target.value = job.username;
        else if (!target.value && names.size === 1) target.value = [...names][0];
        for (const button of issues.querySelectorAll("[data-cleanup-row-preview]")) {
          button.disabled = blocked || running || (!!open() && job.username !== button.dataset.cleanupUsername) || !names.has(button.dataset.cleanupUsername) ||
            !!pendingPreview && pendingPreview.username !== button.dataset.cleanupUsername;
          const selected = progress && button.dataset.cleanupUsername === (job?.username || pendingPreview?.username || dialogTarget);
          button.setAttribute("aria-busy", String(selected));
          if (selected) { button.dataset.cleanupIdleLabel ??= button.textContent; button.textContent = progressText; }
          else if (typeof button.dataset.cleanupIdleLabel === "string") { button.textContent = button.dataset.cleanupIdleLabel; delete button.dataset.cleanupIdleLabel; }
        }
        if (running && progress && visible() && !writing && !loading && !busy && !reading && !authBusy && now >= nextPollAt) {
          nextPollAt = now + 5000; void load(true);
        }
      }
      function eligible(row) {
        const name = row.reference ? row.reference.username : row.username;
        const ids = String(name).split("-").slice(1, 3).map(Number);
        return typeof name === "string" && /^guest-[1-9][0-9]*-[1-9][0-9]*-[a-f0-9]{8}$/.test(name) &&
          ids.every(value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647) &&
          ["users", "sessions", "cookies"].every(kind => Array.isArray(row[kind])) &&
          (["users", "sessions", "cookies"].some(kind => row[kind].length > 0) ||
            Number.isSafeInteger(row.reference?.registrationId) && row.reference.registrationId > 0 && row.reference.registrationId <= 2147483647 &&
            Number.isSafeInteger(row.reference?.deviceId) && row.reference.deviceId > 0 && row.reference.deviceId <= 2147483647) &&
          Array.isArray(row.issues) && !row.issues.includes("protected_router_user") &&
          !row.users.some(entry => /^[*]0+$/.test(entry.id)) &&
          !/^[*]0+$/.test(row.reference?.userId ?? "");
      }
      function targets(rows) {
        const selected = target.value;
        target.replaceChildren(); names = new Set();
        const empty = document.createElement("option"); empty.value = ""; empty.textContent = M("select_router_leftover"); target.append(empty);
        for (const row of Array.isArray(rows) ? rows : []) {
          if (!eligible(row)) continue;
          const name = row.reference ? row.reference.username : row.username;
          if (names.has(name)) continue;
          names.add(name);
          const parts = name.split("-");
          const registrationId = row.reference ? row.reference.registrationId : parts[1];
          const deviceId = row.reference ? row.reference.deviceId : parts[2];
          const option = document.createElement("option"); option.value = name;
          option.textContent = M("reg") + registrationId + M("device_2") + deviceId +
            (row.reference ? M("router_leftover_with_database_assignment") : M("only_on_router_ids_from_name"));
          target.append(option);
        }
        if (names.has(selected)) target.value = selected;
        sync();
      }
      function renderJob(value) {
        if (value !== null && (!value || typeof value.id !== "string" || typeof value.username !== "string" || !Object.hasOwn(labels, value.status))) {
          throw new Error("Invalid cleanup status");
        }
        if (job?.id !== value?.id || job?.digest !== value?.digest || job?.status !== value?.status) confirmName.value = "";
        const completedNow = value?.status === "succeeded" && (job?.id !== value.id || job?.status !== "succeeded");
        job = value; list.replaceChildren();
        if (!job) { message.textContent = M("no_own_cleanup_job_found"); sync(); return; }
        jobId = job.id;
        if (pendingPreview?.requestId === job.id) pendingPreview = null;
        if (completedNow && !job.errorCode && job.result?.auditConfirmed !== false) markChanged();
        message.textContent = routerTargetLabel(job.username) + " · " + labels[job.status];
        if (job.result && Number.isSafeInteger(job.result.removed)) message.textContent += M("confirmed_removed") + job.result.removed;
        if (job.result?.auditConfirmed === false) message.textContent += M("logging_not_confirmed");
        if (job.status === "awaiting_confirmation" && !ready()) message.textContent += M("no_longer_confirmable_new_preview_required");
        let previewCount = 0;
        if (ready()) for (const kind of Object.keys(kinds)) {
          const entries = job.preview?.[kind];
          if (!Array.isArray(entries) || entries.length > 100) throw new Error("Invalid cleanup preview");
          const seen = new Set();
          for (const entry of entries) {
            if (!entry || typeof entry.id !== "string" || entry.id[0] !== "*" || !/^[a-fA-F0-9]+$/.test(entry.id.slice(1)) ||
                /^0+$/.test(entry.id.slice(1)) || entry.username !== job.username || seen.has(entry.id) ||
                ++previewCount > 100) throw new Error("Invalid cleanup target");
            seen.add(entry.id);
            const item = document.createElement("li"); item.textContent = kinds[kind] + " " + entry.id + " · " + entry.username; list.append(item);
          }
        }
        if (ready() && previewCount === 0) throw new Error("Empty cleanup preview");
        sync();
      }
      function completedId() {
        return job?.status === "succeeded" && !job.errorCode && job.result?.auditConfirmed !== false && !confirmationUncertain ? job.id : null;
      }
      function settleCompleted(id) {
        if (!id || completedId() !== id || writing || loading || pendingPreview) return;
        epoch++;
        if (dialog?.open) dialog.close();
        job = null; jobId = null; pendingPreview = null; dialogTarget = null; confirmationUncertain = false;
        target.value = ""; confirmName.value = ""; message.textContent = ""; list.replaceChildren();
        sync();
      }
      function failedPreviewId() {
        return job?.status === "failed" && !confirmationUncertain && job.result?.auditConfirmed !== false ? job.id : null;
      }
      function settleFailedPreview(id, status) {
        if (!id || failedPreviewId() !== id || writing || loading || pendingPreview || !Array.isArray(status.observations)) return;
        const match = /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(job.username);
        if (!match || ![match[1], match[2]].every(value => Number.isSafeInteger(Number(value)) && Number(value) <= 2147483647)) return;
        const entries = status.report.rows.concat(status.report.orphans);
        if (entries.some(row => !Array.isArray(row.issues) ||
            Object.keys(kinds).some(kind => !Array.isArray(row[kind])))) return;
        if (status.observations.some(observation => observation.reference.registrationId === Number(match[1]) &&
            comparisonDetails({ reference: observation.reference }).attention)) return;
        const targetRows = entries.filter(row => (row.reference ? row.reference.username : row.username) === job.username);
        if (targetRows.some(row => row.reference?.expectedPresence !== "absent" ||
            row.issues.length || comparisonDetails(row).attention ||
            Object.keys(kinds).some(kind => row[kind].length > 0))) return;
        epoch++;
        if (dialog?.open) dialog.close();
        job = null; jobId = null; pendingPreview = null; dialogTarget = null; confirmationUncertain = false;
        target.value = ""; confirmName.value = ""; message.textContent = ""; list.replaceChildren();
        sync();
      }
      async function load(automatic = false) {
        if (!alive() || writing || loading) return;
        if (!automatic) { watchPaused = false; watchUntil = Date.now() + 120000; nextPollAt = Date.now() + 5000; }
        const current = epoch; loading = true; sync();
        try {
          const response = await fetch(base + (jobId ? "?id=" + encodeURIComponent(jobId) : ""), {
            cache: "no-store", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
          if (response.status === 403) { applyElevation({ enabled: true, active: false, expiresAt: null }); return; }
          if (!response.ok) throw new Error("Cleanup status unavailable");
          const data = await response.json();
          if (current === epoch && alive()) renderJob(data.job);
        } catch {
          if (current === epoch) { watchPaused = true; job = null; list.replaceChildren(); confirmName.value = "";
            message.textContent = M("job_status_not_available_no_deletion"); }
        } finally { loading = false; sync(); }
      }
      async function post(path, action, body) {
        if (!alive() || writing || loading) return;
        const current = ++epoch; writing = true; sync();
        let problem = M("request_not_confirmed_load_status_there");
        try {
          const response = await fetch(base + path, { method: "POST", cache: "no-store",
            headers: { "Content-Type": "application/json", "X-Guest-Admin-Action": action },
            body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
          if (response.status === 403) { applyElevation({ enabled: true, active: false, expiresAt: null }); return; }
          const data = await response.json();
          if (!response.ok) {
            if (typeof data.error === "string" && data.error.length < 500) problem = data.error;
            if (path === "/preview" && response.status === 409) { pendingPreview = null; jobId = null; }
            throw new Error("Cleanup request rejected");
          }
          if (!data.job) throw new Error("Cleanup request unconfirmed");
          if (current === epoch && alive()) renderJob(data.job);
        } catch {
          if (current === epoch) { job = null; list.replaceChildren(); confirmName.value = ""; message.textContent = problem; }
        } finally { writing = false; sync(); }
      }
      function beginPreview(name) {
        if (!alive() || writing || loading || busy || reading || confirmationUncertain || !names.has(name)) return;
        if (open()) {
          if (job.username !== name || !dialog || typeof dialog.showModal !== "function") return;
          dialogTarget = name;
          if (!dialog.open) dialog.showModal();
          sync();
          void load();
          return;
        }
        if (pendingPreview && pendingPreview.username !== name) return;
        target.value = name;
        pendingPreview = pendingPreview || { requestId: crypto.randomUUID(), username: name };
        jobId = pendingPreview.requestId;
        if (dialog) {
          if (typeof dialog.showModal !== "function") { message.textContent = M("dialog_not_available_no_preview_requested"); return; }
          dialogTarget = name;
          message.textContent = M("preview") + routerTargetLabel(name) + M("being_requested_no_deletion_confirmed_yet");
          dialog.showModal(); sync();
        }
        void post("/preview", "preview-router-cleanup", pendingPreview);
        if (!dialog) {
          const expert = panel.querySelector("[data-router-expert]");
          if (expert) expert.open = true;
          area.scrollIntoView({ block: "nearest" });
        }
      }
      function card(row, openDetailKeys = new Set()) {
        const name = row.reference ? row.reference.username : row.username;
        const parts = String(name).split("-");
        const registrationId = row.reference ? row.reference.registrationId : parts[1];
        const deviceId = row.reference ? row.reference.deviceId : parts[2];
        const node = (className, text) => {
          const value = document.createElement("span"); value.className = className;
          if (text !== undefined) value.textContent = String(text);
          return value;
        };
        const item = document.createElement("article"); item.className = "history-item"; item.setAttribute("role", "listitem");
        const detail = comparisonDetails(row);
        const header = node("history-card-header");
        header.append(node("history-card-title", row.reference ? M("registration") + registrationId : M("router_entry_reg") + registrationId + M("from_name")),
          node("badge " + (detail.attention ? "pending" : row.issues.length || expiryDifferent(row) || !row.reference ? "expired" : "active"), detail.context?.requiresReview ? M("review_required") : detail.attention ? M("operation_pending") : !row.reference ? M("only_on_router") : row.issues.length || expiryDifferent(row) ? M("difference") : M("matches")));
        const category = node("history-card-category");
        category.append(node("history-card-chip", M("device") + deviceId),
          node("history-card-chip", row.reference ? M("database_assignment_present") : M("no_database_assignment")));
        const routerState = !Array.isArray(row.users) ? M("router_account_not_confirmed")
          : row.issues.some(issue => ["duplicate_router_username", "protected_router_user", "conflicting_database_reference", "invalid_database_reference", "stored_id_reassigned"].includes(issue)) ? M("check_router_assignment")
          : row.users.length > 0 ? M("router_account_found") : M("no_router_account_found");
        category.append(node("history-card-chip", routerState));
        const lines = node("history-card-lines");
        const overview = document.createElement("details");
        const overviewTitle = document.createElement("summary"); overviewTitle.textContent = M("guest_data");
        const technical = document.createElement("details");
        technical.dataset.routerDetailKey = row.reference ? referenceKey(row.reference) : JSON.stringify(["router", name]);
        technical.open = openDetailKeys.has(technical.dataset.routerDetailKey);
        const technicalTitle = document.createElement("summary"); technicalTitle.textContent = M("technical_details");
        overview.dataset.routerDetailKey = technical.dataset.routerDetailKey + ":overview";
        overview.open = openDetailKeys.has(overview.dataset.routerDetailKey);
        overview.append(overviewTitle, lines);
        const technicalLines = node("history-card-lines"); technical.append(technicalTitle, technicalLines);
        const line = (label, text, container = lines) => {
          const value = node("history-card-row");
          value.append(node("history-card-label", label), node("history-card-value", text)); container.append(value);
        };
        line(M("router_name"), name, technicalLines);
        line(M("operation_details"), detail.operation, technicalLines);
        const routerCount = (kind, label) => Array.isArray(row[kind])
          ? row[kind].length + " " + label : label + M("not_confirmed");
        const matchingAccount = row.reference && Array.isArray(row.users) && row.users.length === 1 && row.users[0].id === row.reference.userId && row.users[0].username === row.reference.username;
        line(M("account_assignment"), !row.reference ? M("no_database_assignment_present")
          : !Array.isArray(row.users) ? M("not_confirmed_yet_router_account_list")
          : !row.users.length ? M("no_router_account_found_2")
          : matchingAccount ? M("stored_found_router_account_match")
          : M("account_assignment_not_confirmed_unambiguously_check"), technicalLines);
        const diagnostics = document.createElement("details");
        diagnostics.dataset.routerDetailKey = technical.dataset.routerDetailKey + ":comparison";
        diagnostics.open = openDetailKeys.has(diagnostics.dataset.routerDetailKey);
        const diagnosticsTitle = document.createElement("summary"); diagnosticsTitle.textContent = M("reconciliation");
        const diagnosticsLines = node("history-card-lines"); diagnostics.append(diagnosticsTitle, diagnosticsLines);
        line(M("database"), row.reference ? "Vorhanden" : M("no_assignment"), diagnosticsLines);
        line(M("router_account_expected"), row.reference ? row.reference.expectedPresence === "absent" ? M("no") : M("yes") : M("not_determinable"), diagnosticsLines);
        line(M("router_account_found"), !Array.isArray(row.users) ? M("not_confirmed_2") : row.issues.some(issue => ["duplicate_router_username", "protected_router_user", "conflicting_database_reference", "invalid_database_reference", "stored_id_reassigned"].includes(issue)) ? M("check_assignment") : row.users.length ? M("yes") : M("no"), diagnosticsLines);
        line(M("result"), detail.cause, diagnosticsLines);
        line("Empfehlung", detail.next, diagnosticsLines);
        if (detail.attention) line(M("pending_operation"), detail.operation, diagnosticsLines);
        const expiry = expiryFor(row);
        if (expiry) {
          line(M("valid_until_according_database"), expiry.databaseEndsAt ? formatTime(Date.parse(expiry.databaseEndsAt)) : M("not_confirmed_2"), diagnosticsLines);
          line(M("valid_until_according_router"), expiry.routerEndsAt ? formatTime(Date.parse(expiry.routerEndsAt)) : M("not_confirmed_2"), diagnosticsLines);
          line("Endzeitvergleich", expiryLabels[expiry.state], diagnosticsLines);
        } else {
          line("Endzeitvergleich", row.reference?.expectedPresence === "absent"
            ? M("not_carried_out_database_expects_router") : M("not_confirmed_in_report"), diagnosticsLines);
        }
        line(M("sessions"), routerCount("sessions", M("found")), technicalLines);
        line("Cookies", routerCount("cookies", M("found")), technicalLines);
        line(M("origin_assignment"), row.reference ? M("database_reference_see_above_account_assignment")
          : M("registration_device_number_come_from_router"), technicalLines);

        const guest = detail.context?.guest;
        if (row.reference && guest) {
          line("E-Mail", guest.email || M("not_stored"));
          line(M("phone"), guest.phone || M("not_stored"));
          line(M("mac_address"), guest.clientMac || M("not_stored"));
          line(M("last_known_ip"), guest.lastIp || M("not_stored"));
        } else line(M("guest_data"), detail.context?.guestConflict ? M("details_contradictory_check") : M("not_available_2"));
        line(M("check_details"), row.issues.length ? row.issues.map(issue => Object.hasOwn(issueLabels, issue) ? issueLabels[issue] : M("technical_review_required")).join("; ") : expiryDifferent(row) ? expiryLabels[expiryFor(row).state] : M("no_router_difference_in_report"), technicalLines);
        const footer = node("history-card-footer");
        if (!panel.querySelector("[data-router-batch]") && eligible(row) && ["users", "sessions", "cookies"].every(kind => Array.isArray(row[kind]))) {
          const actions = document.createElement("div"); actions.className = "actions";
          const button = document.createElement("button"); button.type = "button"; button.className = "secondary-button";
          button.textContent = M("delete_router_only");
          button.setAttribute("data-cleanup-row-preview", ""); button.dataset.cleanupUsername = name;
          button.disabled = !alive() || writing || loading || busy || reading || (!!open() && job.username !== name) || !names.has(name) ||
            !!pendingPreview && pendingPreview.username !== name;
          button.addEventListener("click", () => { if (!button.disabled) beginPreview(name); });
          actions.append(button); footer.append(actions);
          footer.append(node("history-card-row", M("router_only_guest_data_in_database")));
        }
        const takeoverButton = panel.querySelector("[data-router-batch]") ? null : takeover.card(row);
        if (takeoverButton) {
          const actions = document.createElement("div"); actions.className = "actions";
          actions.append(takeoverButton); footer.append(actions);
          const scope = node("history-card-row", M("all_devices_guest_database_router"));
          footer.append(scope);
        }
        item.append(category, overview, diagnostics, technical, footer);
        return item;
      }
      panel.querySelector("[data-cleanup-dialog-status-load]")?.addEventListener("click", () => {
        if (!dialog?.open || !alive() || writing || loading || busy || reading) return;
        void load();
      });
      dialogNo?.addEventListener("click", () => { dialog.close(); });
      if (dialog) dialog.oncancel = event => { event.preventDefault(); dialog.close(); };
      dialogYes?.addEventListener("click", () => {
        if (!dialog.open || dialogYes.disabled || !alive() || writing || loading || busy || reading || confirmationUncertain || !ready() || job.username !== dialogTarget) return;
        const body = { id: job.id, username: job.username, digest: job.digest, confirmed: true };
        confirmationUncertain = true;
        dialogYes.disabled = true;
        message.textContent = M("sending_confirmation_execution_not_confirmed_yet");
        confirmName.value = "";
        void post("/confirm", "confirm-router-cleanup", body);
      });
      if (dialog) document.addEventListener?.("guest-admin-tabchange", event => {
        if (event.detail?.tab !== "router" && dialog.open) dialog.close();
      });
      previewButton.addEventListener("click", () => { if (!previewButton.disabled) beginPreview(target.value); });
      statusButton.addEventListener("click", () => { if (!statusButton.disabled) void load(); });
      confirmButton.addEventListener("click", () => {
        if (confirmButton.disabled || !alive() || !ready() || !dialog || dialog.open) return;
        dialogTarget = job.username; dialog.showModal(); sync();
      });
      cancelButton.addEventListener("click", () => {
        if (cancelButton.disabled || !job || !window.confirm(M("job_not_yet_started") + job.username + M("text_2"))) return;
        void post("/cancel", "cancel-router-cleanup", { id: job.id, confirmed: true });
      });
      confirmName.addEventListener("input", sync); target.addEventListener("change", sync);
      target.addEventListener("change", () => {
        if (writing || loading || busy || reading || confirmationUncertain || open()) return;
        if (dialog?.open) dialog.close();
        sync();
      });
      return { targets, sync, load, card, completedId, settleCompleted, failedPreviewId, settleFailedPreview, active: progressing };
    }
    function syncRefreshButton() {
      const active = elevated && Date.now() < expiresAt;
      refreshButton.disabled = busy || reading || authBusy || !enabled || !active;
      refreshButton.setAttribute("aria-busy", String(busy || reading));
      refreshButton.textContent = busy ? M("reconciliation_running") : reading ? M("checking_status") : M("router_reconciliation");
      refreshButton.title = !active ? M("superadmin_unlock_required") : !enabled ? M("router_reconciliation_not_configured_not_loaded") : busy || reading || authBusy ? M("finish_current_request_first") : M("refresh_job_status_router_inventory_pending");
    }
    function authControls() {
      const active = elevated && Date.now() < expiresAt;
      if (loginArea) loginArea.hidden = active;
      if (workArea) workArea.hidden = !active;
      if (lockArea) lockArea.hidden = !active;
      if (expiryOutput && !active) expiryOutput.textContent = "";
      unlockButton.disabled = authBusy || busy || reading;
      passwordField.disabled = authBusy || busy || reading;
      lockButton.disabled = authBusy;
      loadButton.disabled = busy || reading || authBusy;
      syncRefreshButton();
      if (viewSelect) viewSelect.disabled = !active || busy || reading || authBusy;
      if (searchField) searchField.disabled = !active || busy || reading || authBusy;
      for (const radio of issues.querySelectorAll("[data-router-selection]")) radio.disabled = !active || busy || reading || authBusy;
      cleanup.sync();
      takeover.sync();
      maintenance.sync();
      routerImport.sync();
      batch.sync();
    }
    function applyElevation(data) {
      if (!data || typeof data.enabled !== "boolean" || typeof data.active !== "boolean" ||
          data.active && (!data.enabled || typeof data.expiresAt !== "number" || !Number.isFinite(data.expiresAt))) {
        throw new Error("Invalid elevation status");
      }
      elevated = data.enabled && data.active && data.expiresAt > Date.now();
      expiresAt = elevated ? data.expiresAt : 0;
      authForm.hidden = elevated || !data.enabled;
      lockButton.hidden = !elevated;
      if (expiryOutput) expiryOutput.textContent = elevated ? M("unlocked_until") +
        new Intl.DateTimeFormat(uiLocale, { timeStyle: "medium" }).format(new Date(expiresAt)) : "";
      authOutput.textContent = elevated ? "" :
        data.enabled ? M("enter_superadmin_password_continue") : M("superadmin_password_not_configured_on_server");
      if (!elevated) {
        sequence++;changeRevision++;reconcileAfterChange=false;followupState='idle';followupNext=0;
        failed(M("router_reconciliation_locked_no_maintenance_approval"));
      }
      authControls();
    }
    authForm.addEventListener("submit", async event => {
      event.preventDefault();
      if (authBusy || busy || reading) return;
      const password = passwordField.value;
      passwordField.value = "";
      if (!password || password.length > 1024) return;
      authBusy = true; authControls();
      authOutput.textContent = M("checking_superadmin_unlock");
      let unlocked = false;
      try {
        const response = await fetch(authEndpoint + "/unlock", { method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Guest-Admin-Action": "godmode-unlock" },
          body: JSON.stringify({ password }), signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error("Unlock rejected");
        const result = await response.json();
        if (result.status !== "unlocked") throw new Error("Unlock unconfirmed");
        applyElevation({ enabled: true, active: true, expiresAt: result.expiresAt });
        unlocked = elevated;
      } catch {
        applyElevation({ enabled: true, active: false, expiresAt: null });
        authOutput.textContent = M("unlock_not_confirmed_check_password_load");
      } finally {
        authBusy = false; authControls();
      }
      if (unlocked) void loadStatus();
    });
    lockButton.addEventListener("click", async () => {
      if (authBusy) return;
      authBusy = true;
      applyElevation({ enabled: true, active: false, expiresAt: null });
      try {
        const response = await fetch(authEndpoint + "/lock", { method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Guest-Admin-Action": "godmode-lock" },
          body: JSON.stringify({ confirmed: true }), signal: AbortSignal.timeout(15000) });
        if (!response.ok || (await response.json()).status !== "locked") throw new Error("Lock unconfirmed");
        authOutput.textContent = M("superadmin_locked_again");
      } catch {
        authOutput.textContent = M("view_locked_locally_lock_on_server");
      } finally { authBusy = false; authControls(); }
    });
    window.setInterval(() => {
      if (elevated && Date.now() >= expiresAt) applyElevation({ enabled: true, active: false, expiresAt: null });
      cleanup.sync();
      takeover.sync();
      maintenance.sync();
      routerImport.sync();
      batch.sync();
      syncRefreshButton();
      if (reconcileAfterChange && Date.now()>=followupNext && Date.now()>=refreshLimitedUntil && visible() && elevated && Date.now() < expiresAt && !busy && !reading && !authBusy &&
          !maintenance.active?.() && !routerImport.active?.() && !cleanup.active?.() && !takeover.active?.() && !batch.active?.()) {
        followupNext=Infinity;void refreshRouter(true);
      }
    }, 1000);
    const formatTime = value => typeof value === "number" && Number.isFinite(value)
      ? new Intl.DateTimeFormat(uiLocale, { dateStyle: "short", timeStyle: "medium" }).format(new Date(value)) : "—";
    function failed(message) {
      refreshButton.disabled = true;
      displayedData = null; selectedGroupKeys.clear();
      output.textContent = message; times.textContent = ""; summary.textContent = "";
      referenceContexts.clear();
      expiryContexts.clear();
      warning.textContent = ""; warning.hidden = true; issues.replaceChildren();
      cleanup.targets([]); batch.controls(null,[]);
    }
    function render(data) {
      if (!elevated) return;
      if (!data || typeof data.enabled !== "boolean" ||
          data.enabled && (!data.status || !Object.hasOwn(labels, data.status.state))) throw new Error("Invalid status");
      enabled = data.enabled;
      displayedData = data;
      refreshButton.disabled = busy || !enabled || !elevated;
      warning.textContent = typeof data.warning === "string" ? data.warning : "";
      warning.hidden = !warning.textContent;
      referenceContexts.clear();
      const openDetailKeys = new Set([...issues.querySelectorAll("details[data-router-detail-key][open]")]
        .map(element => element.dataset.routerDetailKey));
      issues.replaceChildren(); summary.textContent = ""; times.textContent = "";
      if (!enabled) { cleanup.targets([]); batch.controls(null,[]); output.textContent = M("router_reconciliation_not_configured"); return; }
      const status = data.status;
      const readable = !status.checking && !["unknown", "stale"].includes(status.state);
      output.textContent = (status.checking ? M("reading") : readable ? M("state_read_at") + formatTime(status.checkedAt) + " — " : "") + labels[status.state] +
        (Object.hasOwn(reasons, status.reason) ? ": " + reasons[status.reason] : "");
      times.textContent = M("last_successful_reconciliation") + formatTime(status.lastSuccessfulAt);
      if (status.state === "unknown" || status.state === "stale") { cleanup.targets([]); batch.controls(null,[]); return; }
      const report = status.report;
      if (!report || !Array.isArray(report.rows) || !Array.isArray(report.orphans)) throw new Error("Invalid report");
      readReferenceContexts(status.observations);
      readExpiryComparisons(report);
      const different = report.rows.filter(row => Array.isArray(row.issues) && (row.issues.length > 0 || expiryDifferent(row)));
      const pending = report.rows.filter(row => comparisonDetails(row).attention);
      const allEntries = report.rows.concat(report.orphans);
      const mode = viewSelect?.value || "differences";
      const query = String(searchField?.value || "").trim().toLowerCase();
      const entries = allEntries.filter(row => {
        const attention = comparisonDetails(row).attention;
        const state = rowState(row);
        if (mode === "aligned" && state !== "aligned" || mode === "needs_review" && state !== "needs_review" ||
            mode === "differences" && row.reference && !row.issues?.length && !expiryDifferent(row) && !attention ||
            mode === "pending" && state !== "pending" || mode === "orphans" && row.reference ||
            mode === "database_only" && (!row.reference || !["users", "sessions", "cookies"].every(kind => Array.isArray(row[kind]) && row[kind].length === 0))) return false;
        const guest = referenceContexts.get(referenceKey(row.reference))?.guest;
        return !query || [row.reference?.username ?? row.username, row.reference?.registrationId, row.reference?.deviceId, guest?.fullName, guest?.hostGuestName, guest?.clientMac, guest?.lastIp, guest?.email, guest?.phone].join(" ").toLowerCase().includes(query);
      });
      cleanup.targets(allEntries);
      summary.replaceChildren();
      // Per-card inventory replaces the ambiguous aggregate counters.
      const groupKey = row => row.reference ? "registration:" + row.reference.registrationId : "router:" + row.username;
      for (const key of selectedGroupKeys) if (!allEntries.some(row => groupKey(row) === key)) selectedGroupKeys.delete(key);
      const groups = new Map();
      for (const row of entries.slice(0, 200)) {
        const key = groupKey(row);
        let group = groups.get(key);
        if (!group) {
          const rows = allEntries.filter(value => groupKey(value) === key);
          const node = document.createElement("section"); node.className = "history-item history-card-header" + (selectedGroupKeys.has(key) ? " is-preparing-access" : ""); node.setAttribute("role", "listitem");
          const label = document.createElement("label"); label.className = "history-card-row";
          const radio = document.createElement("input"); radio.type = "checkbox"; radio.name = "router-maintenance-selection"; radio.value = key;
          radio.setAttribute("data-router-selection", ""); radio.checked = selectedGroupKeys.has(key);
          radio.disabled = !elevated || busy || reading || authBusy;
          const caption = document.createElement("span");
          caption.className = "history-card-title";
          const guest = referenceContexts.get(referenceKey(row.reference))?.guest;
          const devices = new Set(rows.filter(value => value.reference).map(value => value.reference.deviceId));
          caption.textContent = row.reference ? ([...new Set([guest?.fullName, guest?.hostGuestName].filter(Boolean))].join(" / ") || M("guest_without_name")) + M("registration_4") + row.reference.registrationId : M("router_entry") + row.username;
          radio.setAttribute("aria-label", caption.textContent);
          const content = document.createElement("div"); content.className = "history-list";
          const selectionState = document.createElement("span"); selectionState.className = "history-card-chip"; selectionState.textContent = radio.checked ? M("selected") : M("select_guest");
          const titleRow = document.createElement("div"); titleRow.className = "history-card-header";
          const state = rows.map(rowState).reduce((current, value) => cardStateRank[value] > cardStateRank[current] ? value : current, "aligned");
          const badge = document.createElement("span"); badge.className = "badge " + (state === "aligned" ? "active" : state === "pending" ? "pending" : "expired");
          badge.textContent = cardStateLabels[state];
          titleRow.append(caption, badge);
          label.append(radio, selectionState); content.append(titleRow);
          const deviceCount = document.createElement("span"); deviceCount.className = "history-card-chip";
          deviceCount.textContent = (row.reference ? devices.size : 1) + M("device_s_in_report");
          content.append(deviceCount);
          const actions = document.createElement("div"); actions.className = "actions"; actions.hidden = !selectedGroupKeys.has(key);
          const blocked = rows.some(value => !Array.isArray(value.issues) || value.issues.some(issue => ["invalid_database_reference", "conflicting_database_reference", "duplicate_router_username", "protected_router_user"].includes(issue)) || referenceContexts.get(referenceKey(value.reference))?.guestConflict);
          group = { key, node, content, actions, radio, selectionState, rows, blocked, hasTakeover: false, routerNames: new Set() };
          groups.set(key, group); node.append(label, content); issues.append(node);
          radio.addEventListener("change", () => {
            if (!elevated || Date.now() >= expiresAt || busy || reading || authBusy) return;
            if (radio.checked) selectedGroupKeys.add(key); else selectedGroupKeys.delete(key);
            for (const value of groups.values()) {
              value.radio.checked = selectedGroupKeys.has(value.key); value.actions.hidden = !selectedGroupKeys.has(value.key);
              value.node.className = "history-item history-card-header" + (selectedGroupKeys.has(value.key) ? " is-preparing-access" : "");
              value.selectionState.textContent = selectedGroupKeys.has(value.key) ? M("selected") : M("select_guest");
              if (value.actionTitle) value.actionTitle.hidden = value.actions.hidden;
            }
            syncBatchBar();
          });
        }
        const card = cleanup.card(row, openDetailKeys);
        if (!card) {
          const item = document.createElement("p");
          item.textContent = String(row.reference?.username ?? row.username) + " · " + comparisonDetails(row).cause;
          group.content.append(item); continue;
        }
        card.setAttribute("role", "group");
        const routerButton = card.querySelector("[data-cleanup-row-preview]");
        card.className = "history-list";
        const takeoverButton = card.querySelector("[data-takeover-row]");
        if (routerButton) {
          const username = row.reference?.username ?? row.username;
          if (!group.routerNames.has(username)) {
            group.routerNames.add(username);
            routerButton.textContent = M("delete_router_only");
            group.actions.append(routerButton);
          }
        }
        if (takeoverButton && !group.hasTakeover) {
          group.hasTakeover = true; group.actions.append(takeoverButton);
        }
        const footer = card.querySelector(".history-card-footer");
        if (footer) { footer.replaceChildren(); footer.hidden = true; }
        group.content.append(card);
      }
      const actionBar = document.createElement("section"); actionBar.className = "history-list";
      actionBar.setAttribute("aria-label", M("actions_selected_entries"));
      actionBar.setAttribute("data-router-selection-actions", ""); actionBar.hidden = !!panel.querySelector("[data-router-batch]");
      issues.append(actionBar);
      function syncBatchBar() { batch.controls(actionBar,[...selectedGroupKeys].map(key => ({ rows: allEntries.filter(row => groupKey(row) === key) }))); }
      syncBatchBar();
      for (const group of (panel.querySelector("[data-router-batch]") ? [] : groups.values())) {
        for (const button of maintenance.buttons(group.rows, group.blocked)) group.actions.append(button);
        for (const button of routerImport.buttons(group.rows, group.blocked)) group.actions.append(button);
        const actionOrder = { restore_router: 0, adopt_router: 1, import_router: 1, delete_database: 2 };
        const actionRank = button => {
          return button.dataset.maintenanceAction ? actionOrder[button.dataset.maintenanceAction] ?? 5 : button.dataset.takeoverRegistration ? 4 : 3;
        };
        for (const button of [...group.actions.children].sort((a, b) => actionRank(a) - actionRank(b))) group.actions.append(button);
        if (group.blocked) {
          const note = document.createElement("p"); note.textContent = M("assignment_contradictory_cleanup_preview_remains_available");
          group.actions.append(note);
        }
        const actionTitle = document.createElement("p");
        actionTitle.textContent = M("actions") + (group.rows[0]?.reference ? M("registration") + group.rows[0].reference.registrationId : M("router_entry") + group.rows[0]?.username);
        actionTitle.hidden = group.actions.hidden; group.actionTitle = actionTitle;
        actionBar.append(actionTitle, group.actions);
      }
      if (!entries.length) {
        const notice = document.createElement("span"); notice.className = "history-card-chip";
        notice.textContent = allEntries.length ? M("no_matches_view_search_change_view") : status.state === "aligned" && !status.checking
          ? M("no_differences_pending_operations_in_report")
          : M("no_entries_shown_note_reconciliation_status");
        summary.append(notice);
      }
      if (entries.length > 200) {
        const limit = document.createElement("span"); limit.textContent = M("display_limited_first_200_entries_use"); summary.append(limit);
      }
    }
    async function loadStatus() {
      if (busy || reading || authBusy) return;
      reading = true; loadButton.disabled = true;
      const current = ++sequence;
      try {
        const authResponse = await fetch(authEndpoint, { cache: "no-store", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10000) });
        if (!authResponse.ok) throw new Error("Elevation unavailable");
        const authData = await authResponse.json();
        if (current !== sequence) return;
        applyElevation(authData);
        if (!elevated) return;
        const response = await fetch(endpoint, { cache: "no-store", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10000) });
        if (response.status === 403) { applyElevation({ enabled: true, active: false, expiresAt: null }); return; }
        if (!response.ok) throw new Error("Status unavailable");
        const data = await response.json();
        if (current === sequence) {
          render(data);
          await Promise.allSettled([cleanup.load(), takeover.load(), maintenance.load(), routerImport.load(), batch.load()]);
        }
      } catch {
        if (current === sequence) {
          applyElevation({ enabled: true, active: false, expiresAt: null });
          authOutput.textContent = M("maintenance_status_not_available_no_approval");
        }
      } finally { reading = false; authControls(); }
    }
    loadButton.addEventListener("click", () => { void loadStatus(); });
    let refreshLimitedUntil = 0;
    async function refreshRouter(waitForResult = false, reuseFresh = false) {
      if (busy || reading || authBusy || !enabled || !elevated || Date.now() >= expiresAt) return null;
      const cached = displayedData?.status;
      if (reuseFresh && !reconcileAfterChange && cached?.checking === false && cached.report &&
          ["aligned", "differences", "in_progress", "needs_review"].includes(cached.state) &&
          Number.isSafeInteger(cached.checkedAt) && cached.checkedAt <= Date.now() && Date.now() - cached.checkedAt < 60000) {
        return { ...displayedData, reusedForPreview: true };
      }
      if (Date.now() < refreshLimitedUntil) {
        output.textContent = M("router_reconciliation_temporarily_limited_deliberately_try") + Math.ceil((refreshLimitedUntil - Date.now()) / 1000) + M("seconds_no_new_preview_execution_requested");
        return null;
      }
      let rateLimited = false;
      busy = true; authControls();
      const current = ++sequence, deadline = Date.now() + 120000, revision=changeRevision;
      const previousCheckedAt = displayedData?.status?.checkedAt;
      const failedCleanupPreview = cleanup.failedPreviewId?.();
      const completedCleanup = cleanup.completedId?.();
      const completedTakeover = takeover.completedId?.();
      if (reconcileAfterChange) { followupNext=Infinity;followupState='running'; }
      output.textContent = M("reading_router_reconciling_it_with_database_2"); summary.textContent = ""; issues.replaceChildren();
      panel.setAttribute("aria-busy", "true");
      try {
        let response = await fetch(endpoint + "/refresh", { method: "POST", cache: "no-store",
          headers: { Accept: "application/json", "Content-Type": "application/json", "X-Guest-Admin-Action": "refresh-router-state" },
          body: JSON.stringify({ confirmed: true }), signal: AbortSignal.timeout(120000) });
        if (response.status === 403) { applyElevation({ enabled: true, active: false, expiresAt: null }); return null; }
        if (response.status === 429) {
          rateLimited = true;
          const retry = Number(response.headers.get("Retry-After"));
          const seconds = Number.isFinite(retry) && retry > 0 ? Math.min(3600, Math.ceil(retry)) : 60;
          refreshLimitedUntil = Date.now() + seconds * 1000;
          throw new Error("Refresh rate limited");
        }
        if (!response.ok) throw new Error("Refresh unavailable");
        let data = await response.json();
        while (waitForResult && data.status?.checking) {
          if (current !== sequence || !elevated || Date.now() >= expiresAt) return null;
          if (Date.now() >= deadline) throw new Error("Refresh deadline exceeded");
          await new Promise(resolve => window.setTimeout(resolve, 1000));
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error("Refresh deadline exceeded");
          response = await fetch(endpoint, { cache: "no-store", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(Math.min(10000, remaining)) });
          if (response.status === 403) { applyElevation({ enabled: true, active: false, expiresAt: null }); return null; }
          if (!response.ok) throw new Error("Refresh status unavailable");
          data = await response.json();
        }
        if (current !== sequence || !elevated || Date.now() >= expiresAt) return null;
        render(data);
        settleFollowup(data.status,revision);
        if (!reconcileAfterChange) batch.controls(null,[...selectedGroupKeys].map(key=>({rows:((data.status?.report?.rows || []).concat(data.status?.report?.orphans || [])).filter(row=>(row.reference ? "registration:"+row.reference.registrationId : "router:"+row.username)===key)})));
        if (waitForResult && (!data.status?.report || ["unknown", "stale"].includes(data.status.state))) return null;
        if (waitForResult && data.status?.checking === false && ["aligned", "differences"].includes(data.status.state) &&
            Number.isSafeInteger(data.status.checkedAt) &&
            (!Number.isSafeInteger(previousCheckedAt) || data.status.checkedAt > previousCheckedAt)) {
          cleanup.settleCompleted?.(completedCleanup);
          cleanup.settleFailedPreview?.(failedCleanupPreview, data.status);
          takeover.settleCompleted?.(completedTakeover);
        }
        return data;
      } catch {
        if (current === sequence) {
          if (rateLimited) {
            if (displayedData) render(displayedData);
            if (reconcileAfterChange) { followupNext=refreshLimitedUntil;followupState='pending'; }
            output.textContent = M("router_reconciliation_temporarily_limited_http_429") + Math.ceil((refreshLimitedUntil - Date.now()) / 1000) + M("seconds_report_selection_are_kept_no");
          } else {
            if (reconcileAfterChange) {
              if (displayedData) render(displayedData);
              followupNext=Infinity;followupState='paused';
              output.textContent=M("inventory_verification_not_confirmed_note_job");
            } else failed(M("reconciliation_not_confirmed_no_deletion_approved"));
          }
        }
        return null;
      } finally {
        if (reconcileAfterChange && followupState==='running') followupState='paused';
        if (reconcileAfterChange && revision!==changeRevision) { followupNext=0;followupState='pending'; }
        busy = false; authControls();
        panel.setAttribute("aria-busy", "false");
      }
    }
    refreshButton.addEventListener("click", async () => {
      if (busy || reading || authBusy || !enabled || !elevated || Date.now() >= expiresAt) return;
      reading = true; authControls();
      try {
        await Promise.allSettled([cleanup.load(), takeover.load(), maintenance.load(), routerImport.load(), batch.load()]);
      } finally { reading = false; authControls(); }
      if (elevated && Date.now() < expiresAt) await refreshRouter(true);
    });
    const repaint = () => {
      if (!displayedData || !elevated || Date.now() >= expiresAt || busy || reading || authBusy) return;
      render(displayedData); authControls();
    };
    viewSelect?.addEventListener("change", repaint);
    searchField?.addEventListener("input", repaint);
    const visible = () => !document.hidden &&
      (panel.closest("[data-router-panel]")?.classList?.contains("active") ||
        panel.open && panel.closest("[data-history-panel]")?.classList?.contains("active") && panel.closest("[data-history-list-view]")?.hidden !== true);
    panel.addEventListener("toggle", () => { if (visible()) void loadStatus(); });
    if (typeof document.addEventListener === "function") document.addEventListener("guest-admin-tabchange", event => {
      if (event.detail?.tab === "router") { void loadStatus(); }
      else takeover.leave?.();
    });
    void loadStatus();
    // Workspace refresh is explicit; do not rebuild cards on an idle polling timer.
  })();`;
}
