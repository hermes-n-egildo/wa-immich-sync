'use strict';
const $ = (selector) => document.querySelector(selector);
let state; let keyUser; let keyRevision; let routeRevision; let busy = false;
let applying = false; let discoveryTimer; let pollGeneration = 0; let refreshSequence = 0;
const message = (text, error = false) => { const el = $('#message'); el.textContent = text; el.className = error ? 'error' : ''; el.hidden = false; };
function el(tag, text, className) { const e = document.createElement(tag); if (text) e.textContent = text; if (className) e.className = className; return e; }
function option(label, value) { const e = el('option', label); e.value = value; return e; }
function button(text, fn, className = 'secondary') { const b = el('button', text, className); b.type = 'button'; b.addEventListener('click', fn); return b; }
const userName = (id) => state.users.find((u) => u.id === id)?.name ?? id;
const groupName = (jid) => state.groups.find((g) => g.jid === jid)?.name || jid;
async function request(path, action, revision = state?.revision) {
  const response = await fetch(path, action ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Action': '1', 'If-Match': revision }, body: JSON.stringify(action) } : {});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The request failed.');
  return data;
}
async function refresh() {
  const sequence = ++refreshSequence;
  const next = await request('/api/state');
  if (sequence === refreshSequence) { state = next; render(); }
}
const groupsReady = () => state.connected && state.groupsReady;
function sizePendingBar() {
  const bar = $('#pending');
  document.body.style.setProperty('--pending-space', `${bar.hidden ? 0 : bar.getBoundingClientRect().height}px`);
}
function renderPending() {
  $('#pending').hidden = !(state.pendingRestart || state.restarting || applying);
  $('#pending-title').textContent = applying ? (!state.pendingRestart && !state.restarting ? 'Changes applied. Loading groups…' : 'Applying changes…') : 'Restart required';
  $('#pending-copy').textContent = applying ? 'Waiting for WhatsApp to reconnect and refresh group names. Pairing and queued media are kept.' : 'Saved changes are not active. Apply them before sending media to a new group.';
  sizePendingBar();
}
function stopPolling() { ++pollGeneration; clearTimeout(discoveryTimer); }
function pollForReady(afterApply = false) {
  if (applying && !afterApply) return;
  stopPolling(); const generation = pollGeneration; let remaining = 45;
  const finish = (error) => {
    if (afterApply) {
      applying = false; busy = false; $('#apply').disabled = false; renderPending();
      message(error || 'Changes applied. WhatsApp is connected and group names are refreshed.', !!error);
    } else if (error) { $('#groups-help').textContent = error; }
  };
  const reconnect = async () => {
    if (generation !== pollGeneration) return;
    try {
      await refresh();
      if (generation !== pollGeneration) return;
      if (afterApply && state.restartError) { finish(state.restartError); return; }
      if ((!afterApply || (!state.pendingRestart && !state.restarting)) && groupsReady()) { finish(); return; }
    } catch { /* The supervised process may still be restarting. */ }
    if (generation !== pollGeneration) return;
    if (--remaining > 0) discoveryTimer = setTimeout(reconnect, 2000);
    else finish(afterApply ? (!state.pendingRestart && !state.restarting ? 'Changes applied, but WhatsApp groups are not ready. Use Refresh to retry.' : 'Could not confirm the restart. Check the container or supervisor, then use Refresh.') : 'WhatsApp groups are still unavailable. Use Refresh to retry.');
  };
  discoveryTimer = setTimeout(reconnect, 2000);
}
const pendingObserver = new ResizeObserver(sizePendingBar);
pendingObserver.observe($('#pending'));
window.addEventListener('resize', sizePendingBar);
window.addEventListener('pagehide', () => { stopPolling(); pendingObserver.disconnect(); window.removeEventListener('resize', sizePendingBar); }, { once: true });
async function save(action, success, revision = state.revision) {
  if (busy) return false;
  busy = true; document.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try { await request('/api/change', action, revision); await refresh(); message(success); return true; }
  catch (error) { message(error.message, true); return false; }
  finally { busy = false; document.querySelectorAll('button').forEach((b) => { b.disabled = false; }); }
}
function render() {
  $('#connection').textContent = state.connected ? 'WhatsApp connected' : 'WhatsApp disconnected';
  renderPending();
  $('#groups-help').textContent = groupsReady() ? (state.groups.length ? 'Choose a joined WhatsApp group, or paste its exact ID.' : 'No joined groups found. Add the bridge WhatsApp account to your group, then use Refresh.') : 'Waiting for WhatsApp to connect and load group names…';
  const users = $('#users'); users.replaceChildren();
  if (!state.users.length) users.append(el('p', 'Add your first Immich user, then connect a WhatsApp group.'));
  for (const u of state.users) {
    const card = el('article', '', `user${u.enabled ? '' : ' paused'}`);
    const heading = el('div', '', 'user-heading'); heading.append(el('h3', u.name), el('span', u.enabled ? 'Active' : 'Removed', 'badge'));
    const count = state.routes.filter((r) => r.target === u.id).length;
    card.append(heading, el('p', u.enabled ? `${count} group${count === 1 ? '' : 's'} connected` : 'Uploads and new captures paused. Queued photos kept.'));
    const actions = el('div', '', 'actions');
    actions.append(button('Replace key', () => {
      keyUser = u.id; keyRevision = state.revision; $('#key-user').textContent = u.name; $('#key-error').hidden = true; $('#rotate-key').reset(); $('#key-dialog').showModal();
    }));
    actions.append(button(u.enabled ? 'Remove user' : 'Restore user', async () => {
      if (u.enabled && !confirm(`Remove ${u.name}? Uploads and captures from their groups pause after you apply. Queued photos and their original destination are kept.`)) return;
      await save({ action: 'setEnabled', id: u.id, enabled: !u.enabled }, u.enabled ? 'User removed. Apply changes to pause syncing.' : 'User restored. Apply changes to resume syncing.');
    }, u.enabled ? 'danger' : 'secondary'));
    card.append(actions); users.append(card);
  }
  const select = $('#route-form select[name="target"]'); const selected = select.value;
  select.replaceChildren(option('Choose a user', ''));
  for (const u of state.users.filter((u) => u.enabled)) select.add(option(u.name, u.id));
  select.value = selected;
  const options = $('#group-options'); options.replaceChildren();
  for (const g of state.groups) { const option = el('option'); option.value = g.jid; option.label = g.name; options.append(option); }
  const routes = $('#routes'); routes.replaceChildren();
  if (!state.routes.length) routes.append(el('p', 'No groups connected yet. Choose a group and its destination.'));
  for (const r of state.routes) {
    const row = el('article', '', 'route'); const target = state.users.find((u) => u.id === r.target);
    row.append(el('strong', groupName(r.jid)), el('p', `${userName(r.target)}${target?.enabled ? '' : ' (removed)'} · ${r.album === '' ? 'No album' : r.album ?? 'Bridge album setting'}${r.backfill ? ' · ZIP imports allowed' : ''}`));
    const actions = el('div', '', 'actions');
    actions.append(button('Edit', () => {
      routeRevision = state.revision;
      const f = $('#route-form'); f.elements.jid.value = r.jid; f.elements.target.value = r.target;
      f.elements.albumMode.value = r.album === undefined ? 'default' : r.album === '' ? 'none' : 'named';
      f.elements.album.value = r.album ?? ''; f.elements.backfill.checked = !!r.backfill;
      f.elements.album.required = f.elements.albumMode.value === 'named';
      $('#album-label').hidden = f.elements.albumMode.value !== 'named'; f.elements.jid.focus();
    }), button('Disconnect', async () => {
      if (confirm(`Stop capturing new photos from ${groupName(r.jid)}? Previously queued photos keep their original destination.`)) await save({ action: 'removeRoute', jid: r.jid }, 'Group disconnected. Apply changes to stop new captures.');
    }));
    row.append(actions); routes.append(row);
  }
}
$('#show-add').addEventListener('click', () => { $('#add-panel').hidden = false; $('#add-user input').focus(); });
$('#cancel-add').addEventListener('click', () => { $('#add-panel').hidden = true; $('#add-user').reset(); $('#show-add').focus(); });
$('#refresh').addEventListener('click', async () => {
  if (busy) return;
  $('#refresh').disabled = true;
  try {
    let groupError;
    try { await request('/api/refresh-groups', {}); } catch (e) { groupError = e.message; }
    await refresh(); message(groupError ? `Settings refreshed. ${groupError}` : 'Users and WhatsApp groups refreshed.', !!groupError);
    if (!groupsReady()) pollForReady();
  }
  catch (e) { message(e.message, true); }
  finally { $('#refresh').disabled = false; }
});
$('#add-user').addEventListener('submit', async (event) => {
  event.preventDefault(); const form = event.currentTarget;
  const action = { action: 'addUser', name: form.elements.name.value.trim(), apiKey: form.elements.apiKey.value };
  form.elements.apiKey.value = '';
  if (await save(action, 'User added. Connect a group, then apply your changes.')) { form.reset(); $('#add-panel').hidden = true; }
});
for (const event of ['input', 'change']) $('#route-form').addEventListener(event, () => { routeRevision ??= state.revision; });
$('#route-form select[name="albumMode"]').addEventListener('change', (e) => { $('#album-label').hidden = e.target.value !== 'named'; $('#route-form input[name="album"]').required = e.target.value === 'named'; });
$('#route-form').addEventListener('submit', async (event) => {
  event.preventDefault(); const f = event.currentTarget.elements;
  const jid = f.jid.value.trim(); const previous = state.routes.find((r) => r.jid === jid);
  const reassign = previous && previous.target !== f.target.value;
  if (reassign && !confirm(`Send NEW photos from ${groupName(jid)} to ${userName(f.target.value)}? Previously captured photos stay with ${userName(previous.target)}.`)) return;
  const action = { action: 'saveRoute', jid, target: f.target.value, backfill: f.backfill.checked, confirmReassign: !!reassign };
  if (f.albumMode.value !== 'default') action.album = f.albumMode.value === 'none' ? '' : f.album.value.trim();
  if (await save(action, 'Group saved. Apply changes to start using this destination.', routeRevision ?? state.revision)) { routeRevision = undefined; event.target.reset(); f.album.required = false; $('#album-label').hidden = true; }
});
$('#cancel-key').addEventListener('click', () => { $('#rotate-key').reset(); $('#key-dialog').close(); });
$('#key-dialog').addEventListener('close', () => $('#rotate-key').reset());
$('#rotate-key').addEventListener('submit', async (event) => {
  event.preventDefault(); const input = event.currentTarget.elements.apiKey; const apiKey = input.value; input.value = '';
  if (await save({ action: 'rotateKey', id: keyUser, apiKey }, 'Key replaced for the same owner. Apply changes to use it.', keyRevision)) $('#key-dialog').close();
  else { $('#key-error').textContent = $('#message').textContent; $('#key-error').hidden = false; input.focus(); }
});
$('#apply').addEventListener('click', async () => {
  if (busy || !confirm('Restart the bridge to apply these settings? Pairing and queued photos are preserved.')) return;
  busy = true; applying = true; $('#apply').disabled = true; renderPending();
  try {
    await request('/api/apply', {}); message('Restarting. Group names will refresh automatically.');
    pollForReady(true);
  } catch (e) { applying = false; busy = false; $('#apply').disabled = false; renderPending(); message(e.message, true); }
});
refresh().then(() => { if (!groupsReady()) pollForReady(); }).catch((e) => message(`Cannot load settings: ${e.message}`, true));
