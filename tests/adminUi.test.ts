// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let state: {
  revision: string; users: { id: string; name: string; enabled: boolean }[];
  routes: { jid: string; target: string; album?: string; backfill?: boolean }[];
  groups: { jid: string; name: string }[]; pendingRestart: boolean; restarting: boolean; connected: boolean;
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
  state = { revision: 'r1', users: [], routes: [], groups: [{ jid: '111@g.us', name: '<Family>' }], pendingRestart: false, restarting: false, connected: true };
  const html = readFileSync(join(process.cwd(), 'src/admin/ui.html'), 'utf8');
  document.documentElement.innerHTML = html.replace(/<!doctype html>|<link[^>]*>|<script[^>]*><\/script>/gi, '');
  vi.stubGlobal('confirm', vi.fn(() => true));
  vi.stubGlobal('fetch', vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/api/state') return new Response(JSON.stringify(state));
    const body = JSON.parse(options!.body as string); submitted.push(body);
    if ((options!.headers as Record<string, string>)['If-Match'] !== state.revision) return new Response(JSON.stringify({ error: 'Settings changed. Reload before saving.' }), { status: 409 });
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
afterEach(() => { vi.unstubAllGlobals(); document.documentElement.innerHTML = ''; });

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
