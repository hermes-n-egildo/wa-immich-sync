// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let state: {
  revision: string; users: { id: string; name: string; enabled: boolean }[];
  routes: { jid: string; target: string; album?: string; backfill?: boolean }[];
  groups: { jid: string; name: string }[]; pendingRestart: boolean; restarting: boolean; connected: boolean; groupsReady: boolean; restartError?: string;
};
let submitted: Record<string, any>[];
let rejectNext: string | undefined;
const input = (form: string, name: string) => document.querySelector<HTMLInputElement>(`${form} [name="${name}"]`)!;
const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
const submit = (selector: string) => document.querySelector(selector)!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
async function boot() {
  new Function(readFileSync(join(process.cwd(), 'src/admin/ui.js'), 'utf8'))();
  await vi.waitFor(() => expect(document.querySelector('#connection')!.textContent).toBe('WhatsApp connected'));
  expect(document.querySelector('#message')!.textContent).not.toContain('Cannot load settings');
}
beforeEach(() => {
  submitted = []; rejectNext = undefined;
  state = { revision: 'r1', users: [], routes: [], groups: [{ jid: '111@g.us', name: '<Family>' }], pendingRestart: false, restarting: false, connected: true, groupsReady: true };
  const html = readFileSync(join(process.cwd(), 'src/admin/ui.html'), 'utf8');
  document.documentElement.innerHTML = html.replace(/<!doctype html>|<link[^>]*>|<script[^>]*><\/script>/gi, '');
  vi.stubGlobal('confirm', vi.fn(() => true));
  vi.stubGlobal('fetch', vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/api/state') return new Response(JSON.stringify(state));
    const body = JSON.parse(options!.body as string); submitted.push(body);
    if ((options!.headers as Record<string, string>)['If-Match'] !== state.revision) return new Response(JSON.stringify({ error: 'Settings changed. Reload before saving.' }), { status: 409 });
    if (path === '/api/apply') { state.restarting = true; return new Response(JSON.stringify({ restarting: true })); }
    if (path === '/api/refresh-groups') return new Response(JSON.stringify({ refreshed: true }));
    if (rejectNext) { const error = rejectNext; rejectNext = undefined; return new Response(JSON.stringify({ error }), { status: 400 }); }
    if (body.action === 'addUser') state.users.push({ id: 'alice', name: body.name, enabled: true });
    if (body.action === 'setEnabled') state.users.find((u) => u.id === body.id)!.enabled = body.enabled;
    if (body.action === 'saveRoute') {
      state.routes = state.routes.filter((r) => r.jid !== body.jid);
      state.routes.push({ jid: body.jid, target: body.target, album: body.album, backfill: body.backfill });
    }
    state.revision += 'x'; state.pendingRestart = true;
    return new Response(JSON.stringify({ saved: true }));
  }));
});
afterEach(() => { window.dispatchEvent(new Event('pagehide')); vi.useRealTimers(); vi.unstubAllGlobals(); document.documentElement.innerHTML = ''; });

it('connects Add user and the group form without retaining the submitted key in the page', async () => {
  await boot(); click('#show-add');
  input('#add-user', 'name').value = '<Alice>';
  input('#add-user', 'apiKey').value = 'private-alice-key';
  submit('#add-user');
  await vi.waitFor(() => expect(document.querySelectorAll('.user')).toHaveLength(1));
  expect(submitted[0]).toEqual({ action: 'addUser', name: '<Alice>', apiKey: 'private-alice-key' });
  expect(input('#add-user', 'apiKey').value).toBe('');
  expect(document.body.innerHTML).not.toContain('private-alice-key');
  expect(document.querySelector('.user h3')!.textContent).toBe('<Alice>');
  expect(document.querySelector('.user h3 alice')).toBeNull();
  input('#route-form', 'jid').value = '111@g.us'; input('#route-form', 'target').value = 'alice';
  submit('#route-form');
  await vi.waitFor(() => expect(document.querySelectorAll('.route')).toHaveLength(1));
  expect(submitted[1]).toEqual({ action: 'saveRoute', jid: '111@g.us', target: 'alice', backfill: false, confirmReassign: false });
  expect(document.querySelector('.route strong')!.textContent).toBe('<Family>');
  expect((document.querySelector('#pending') as HTMLElement).hidden).toBe(false);
});
it('removes a user through confirmation and offers restore, while keeping the group visible', async () => {
  state.users = [{ id: 'alice', name: 'Alice', enabled: true }];
  state.routes = [{ jid: '111@g.us', target: 'alice', album: 'Family' }];
  await boot(); click('.user .danger');
  await vi.waitFor(() => expect(document.querySelector('.user .badge')!.textContent).toBe('Removed'));
  expect(submitted[0]).toEqual({ action: 'setEnabled', id: 'alice', enabled: false });
  expect(confirm).toHaveBeenCalledOnce();
  expect(document.querySelector('.route')!.textContent).toContain('Alice (removed)');
  expect(document.querySelector('.user')!.textContent).toContain('Restore user');
});
it('shows key-replacement failures inside the open dialog and clears the key input', async () => {
  state.users = [{ id: 'alice', name: 'Alice', enabled: true }];
  await boot(); click('.user .secondary');
  input('#rotate-key', 'apiKey').value = 'wrong-owner-key'; rejectNext = 'That key belongs to a different Immich owner.';
  submit('#rotate-key');
  await vi.waitFor(() => expect(document.querySelector('#key-error')!.textContent).toContain('different Immich owner'));
  expect((document.querySelector('#key-dialog') as HTMLDialogElement).open).toBe(true);
  expect(input('#rotate-key', 'apiKey').value).toBe('');
  expect(document.body.innerHTML).not.toContain('wrong-owner-key');
});
it('resets hidden album validation after a named-album save and confirms owner reassignment', async () => {
  state.users = [{ id: 'alice', name: 'Alice', enabled: true }, { id: 'bob', name: 'Bob', enabled: true }];
  state.routes = [{ jid: '111@g.us', target: 'alice' }]; await boot();
  click('.route .secondary'); input('#route-form', 'target').value = 'bob';
  const albumMode = input('#route-form', 'albumMode'); albumMode.value = 'named'; albumMode.dispatchEvent(new Event('change'));
  expect(input('#route-form', 'album').required).toBe(true);
  input('#route-form', 'album').value = 'Bob’s photos'; submit('#route-form');
  await vi.waitFor(() => expect(document.querySelector('.route p')!.textContent).toContain('Bob’s photos'));
  expect(submitted[0]!.confirmReassign).toBe(true); expect(confirm).toHaveBeenCalledOnce();
  expect(input('#route-form', 'album').required).toBe(false);
  expect((document.querySelector('#album-label') as HTMLElement).hidden).toBe(true);
});

it('retains the route draft revision through Refresh and other successful saves', async () => {
  state.users = [{ id: 'alice', name: 'Alice', enabled: true }];
  state.routes = [{ jid: '111@g.us', target: 'alice', album: 'Original', backfill: false }];
  await boot(); click('.route .secondary'); input('#route-form', 'album').value = 'Draft';
  state.routes[0]!.backfill = true; state.revision = 'concurrent-change';
  click('#refresh');
  await vi.waitFor(() => expect(document.querySelector('.route p')!.textContent).toContain('ZIP imports allowed'));
  submit('#route-form');
  await vi.waitFor(() => {
    expect(submitted.filter((a) => a.action === 'saveRoute')).toHaveLength(1);
    expect(document.querySelector<HTMLButtonElement>('.route .secondary')!.disabled).toBe(false);
    expect(document.querySelector('#message')!.textContent).toBe('Settings changed. Reload before saving.');
  });
  expect(state.routes[0]!.backfill).toBe(true); expect(state.routes[0]!.album).toBe('Original');
  click('.route .secondary'); input('#route-form', 'album').value = 'Fresh draft';
  submit('#route-form');
  await vi.waitFor(() => expect(state.routes[0]!.album).toBe('Fresh draft'));
  expect(state.routes[0]!.backfill).toBe(true);
});


it('keeps the pending Apply action explicit and reserves its measured height', async () => {
  state.pendingRestart = true;
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 148 } as DOMRect);
  try {
    await boot();
    expect(document.querySelector<HTMLElement>('#pending')!.hidden).toBe(false);
    expect(document.querySelector('#pending-title')!.textContent).toBe('Restart required');
    expect(document.querySelector('#pending-copy')!.textContent).toContain('Saved changes are not active');
    expect(document.body.style.getPropertyValue('--pending-space')).toBe('148px');
    rect.mockReturnValue({ height: 216 } as DOMRect); window.dispatchEvent(new Event('resize'));
    expect(document.body.style.getPropertyValue('--pending-space')).toBe('216px');
  } finally { rect.mockRestore(); }
});
it('refreshes names automatically after an initial group lookup while retaining stale draft protection', async () => {
  vi.useFakeTimers(); state.groupsReady = false; state.groups = [];
  state.users = [{ id: 'alice', name: 'Alice', enabled: true }];
  state.routes = [{ jid: '111@g.us', target: 'alice', album: 'Original' }];
  await boot(); click('.route .secondary'); input('#route-form', 'album').value = 'Draft';
  expect(document.querySelector('.route strong')!.textContent).toBe('111@g.us');
  state.groupsReady = true; state.groups = [{ jid: '111@g.us', name: 'Family' }]; state.revision = 'concurrent';
  await vi.advanceTimersByTimeAsync(2000);
  expect(document.querySelector('.route strong')!.textContent).toBe('Family');
  expect(document.querySelector<HTMLOptionElement>('#group-options option')!.label).toBe('Family');
  expect(submitted).toEqual([]); // Automatic discovery never saves or restarts.
  submit('#route-form'); await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector('#message')!.textContent).toBe('Settings changed. Reload before saving.');
  expect(state.routes[0]!.album).toBe('Original');
});
it.each([true, false])('waits for connection AND completed lookup after Apply, including no joined groups (%s)', async (hasGroups) => {
  vi.useFakeTimers(); state.pendingRestart = true;
  await boot(); click('#apply'); await vi.advanceTimersByTimeAsync(0);
  expect(state.restarting).toBe(true);
  state.pendingRestart = false; state.restarting = false; state.connected = false; state.groupsReady = false; state.groups = [];
  await vi.advanceTimersByTimeAsync(2000);
  expect(document.querySelector<HTMLElement>('#pending')!.hidden).toBe(false);
  expect(document.querySelector<HTMLButtonElement>('#apply')!.disabled).toBe(true);
  expect(document.querySelector('#message')!.textContent).not.toContain('Changes applied. WhatsApp');
  state.connected = true;
  await vi.advanceTimersByTimeAsync(2000);
  expect(document.querySelector<HTMLButtonElement>('#apply')!.disabled).toBe(true);
  state.groupsReady = true; state.groups = hasGroups ? [{ jid: '111@g.us', name: 'Refreshed group' }] : [];
  await vi.advanceTimersByTimeAsync(2000);
  expect(document.querySelector<HTMLElement>('#pending')!.hidden).toBe(true);
  expect(document.querySelector<HTMLButtonElement>('#apply')!.disabled).toBe(false);
  expect(document.querySelector('#message')!.textContent).toContain('group names are refreshed');
  expect(document.querySelectorAll('#group-options option')).toHaveLength(hasGroups ? 1 : 0);
  if (!hasGroups) expect(document.querySelector('#groups-help')!.textContent).toContain('No joined groups');
  expect(submitted).toEqual([{}]);
});
it('bounds failed restart polling, keeps Apply visible, and permits a later retry', async () => {
  vi.useFakeTimers(); state.pendingRestart = true; await boot(); click('#apply');
  await vi.advanceTimersByTimeAsync(0);
  vi.mocked(fetch).mockRejectedValue(new Error('offline'));
  await vi.advanceTimersByTimeAsync(90_000);
  expect(document.querySelector('#message')!.textContent).toContain('Could not confirm the restart');
  expect(document.querySelector<HTMLElement>('#pending')!.hidden).toBe(false);
  expect(document.querySelector<HTMLButtonElement>('#apply')!.disabled).toBe(false);
  const calls = vi.mocked(fetch).mock.calls.length;
  await vi.advanceTimersByTimeAsync(20_000); expect(vi.mocked(fetch)).toHaveBeenCalledTimes(calls);
});
it('reports a cancelled delayed restart without claiming the groups were refreshed', async () => {
  vi.useFakeTimers(); state.pendingRestart = true; await boot(); click('#apply');
  await vi.advanceTimersByTimeAsync(0);
  state.restarting = false; state.restartError = 'Photos are still being captured. Retry Apply.';
  await vi.advanceTimersByTimeAsync(2000);
  expect(document.querySelector('#message')!.textContent).toBe(state.restartError);
  expect(document.querySelector<HTMLButtonElement>('#apply')!.disabled).toBe(false);
  expect(document.querySelector<HTMLElement>('#pending')!.hidden).toBe(false);
});

it('keeps Apply polling in charge when an earlier manual Refresh completes during restart', async () => {
  vi.useFakeTimers(); state.pendingRestart = true; state.groupsReady = false;
  await boot();
  const originalFetch = vi.mocked(fetch).getMockImplementation()!;
  let completeRefresh!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation((path, options) => path === '/api/refresh-groups'
    ? new Promise<Response>((resolve) => { completeRefresh = resolve; })
    : originalFetch(path, options));
  click('#refresh'); await vi.advanceTimersByTimeAsync(0);
  click('#apply'); await vi.advanceTimersByTimeAsync(0);
  expect(state.restarting).toBe(true);
  completeRefresh(new Response(JSON.stringify({ refreshed: true })));
  await vi.advanceTimersByTimeAsync(0);
  state.pendingRestart = false; state.restarting = false; state.connected = true; state.groupsReady = true;
  await vi.advanceTimersByTimeAsync(2000);
  expect(document.querySelector<HTMLButtonElement>('#apply')!.disabled).toBe(false);
  expect(document.querySelector<HTMLElement>('#pending')!.hidden).toBe(true);
  expect(document.querySelector('#message')!.textContent).toContain('group names are refreshed');
  vi.mocked(fetch).mockImplementation(originalFetch);
  click('#refresh'); await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector('#message')!.textContent).toBe('Users and WhatsApp groups refreshed.');
});
