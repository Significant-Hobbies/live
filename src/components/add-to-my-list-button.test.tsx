import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addBucketListItem } from '~/lib/actions/bucket-list';
import * as records from '~/lib/local-record-store';
import { LOCAL_DREAMS_KEY } from '~/lib/local-dreams';
import { StorageModeProvider } from './storage-mode-provider';
import { AddToMyListButton } from './add-to-my-list-button';

vi.mock('~/lib/actions/bucket-list', () => ({ addBucketListItem: vi.fn() }));

let root: Root;
let host: HTMLDivElement;
const get = vi.fn<records.LocalRecordAdapter['get']>();
const put = vi.fn();
const remove = vi.fn();
const record = {
  key: LOCAL_DREAMS_KEY,
  domain: 'bucket-list',
  schemaVersion: 1,
  installationId: 'test',
  updatedAt: '2026-12-15',
  value: { items: ['Visit Paris', { title: 'Learn calligraphy' }] },
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  get.mockReset().mockResolvedValue(record);
  vi.spyOn(records, 'browserRecordAdapter').mockReturnValue({ get, put, remove });
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const button = () => host.querySelector('button')!;
const render = (title = 'Learn calligraphy', mode: 'local' | 'account' = 'local') =>
  act(async () => root.render(<AddToMyListButton title={title} mode={mode} variant="primary" />));

it('matches object and legacy titles on return and forgets a removed item on page restore', async () => {
  await render('Learn-Calligraphy');
  expect(button().textContent).toBe('In my list');
  expect(button().disabled).toBe(true);
  expect(get).toHaveBeenCalledExactlyOnceWith(LOCAL_DREAMS_KEY);
  await render('visit PARIS');
  expect(button().disabled).toBe(true);
  get.mockRejectedValueOnce(new Error('temporarily unavailable'));
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(button().disabled).toBe(true);
  get.mockResolvedValue(undefined);
  await act(async () => {
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  expect(button().disabled).toBe(false);
  expect(put).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it('isolates title and mode changes even when an older lookup arrives late', async () => {
  let reply!: (value: unknown) => void;
  get.mockReturnValueOnce(
    new Promise((resolve) => {
      reply = resolve;
    })
  );
  await render();
  await render('Swim');
  await act(async () => reply(record));
  expect(button().disabled).toBe(false);
  await render();
  expect(button().disabled).toBe(true);
  await render('Learn calligraphy', 'account');
  expect(button().disabled).toBe(false);
  await act(async () =>
    root.render(
      Array.from({ length: 20 }, (_, i) => <AddToMyListButton key={i} title={String(i)} />)
    )
  );
  expect(host.querySelectorAll('button')).toHaveLength(20);
  expect(get).toHaveBeenCalledTimes(3);
});

it('does not undo a successful save when a stale read completes', async () => {
  let reply!: (value: unknown) => void;
  get
    .mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      })
    )
    .mockResolvedValue(undefined);
  await render();
  await act(async () => button().click());
  expect(put).toHaveBeenCalledOnce();
  await act(async () => reply(undefined));
  expect(button().textContent).toBe('In my list');
  expect(button().disabled).toBe(true);
});

it('does not quarantine or rewrite invalid records while browsing', async () => {
  for (const [i, invalid] of [
    { ...record, domain: 'other' },
    { ...record, schemaVersion: 2 },
    { ...record, value: { items: 42 } },
  ].entries()) {
    get.mockResolvedValue(invalid);
    await render(`Visit Paris${' '.repeat(i)}`);
    expect(button().disabled).toBe(false);
  }
  expect(get).toHaveBeenCalledTimes(3);
  expect(put).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it('leaves retry available when storage cannot be opened', async () => {
  get.mockRejectedValue(new Error('blocked'));
  await render();
  expect(button().disabled).toBe(false);
  expect(host.querySelector('[role=status]')).toBeNull();
  await act(async () => button().click());
  expect(host.textContent).toContain('Please try again');
  get.mockResolvedValue(undefined);
  await act(async () => button().click());
  expect(button().disabled).toBe(true);
  expect(put).toHaveBeenCalledOnce();
});

it('does not expose local data during session detection or when the provider becomes account-backed', async () => {
  const view = (mode: 'account' | 'local') => (
    <StorageModeProvider mode={mode}>
      <AddToMyListButton variant="primary" title="Visit Paris" mode="local" />
      <AddToMyListButton variant="primary" title="Visit Paris" />
    </StorageModeProvider>
  );
  await act(async () => root.render(view('local')));
  expect(host.querySelectorAll('button:disabled')).toHaveLength(1);
  expect(host.textContent).toContain('Saves privately on this device.');
  await act(async () => root.render(view('account')));
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(host.querySelectorAll('button:disabled')).toHaveLength(0);
  expect(host.textContent).toContain('Saves privately to your account.');
  expect(host.textContent).not.toContain('on this device');
  vi.mocked(addBucketListItem).mockResolvedValueOnce({ success: true });
  await act(async () => button().click());
  expect(addBucketListItem).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ title: 'Visit Paris' })
  );
  expect(button().disabled).toBe(true);
  expect(put).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledOnce();
});

it('never falls back to a guest write if the server indicated an account but its session expired', async () => {
  vi.mocked(addBucketListItem).mockRejectedValueOnce(new Error('Not authenticated'));
  await render('Learn calligraphy', 'account');
  expect(host.textContent).toContain('Saves privately to your account.');
  await act(async () => button().click());
  expect(addBucketListItem).toHaveBeenCalledOnce();
  expect(host.textContent).toContain('Please try again');
  expect(button().disabled).toBe(false);
  expect(get).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

function famousList(storage: 'local' | 'account', mode: 'local' | 'account' = 'local') {
  return (
    <StorageModeProvider mode={storage}>
      {['Visit Paris', 'Swim', 'Sing'].map((title) => (
        <AddToMyListButton
          key={title}
          title={title}
          sourceSlug="ideas"
          sourceItemTitle={title}
          mode={mode}
        />
      ))}
    </StorageModeProvider>
  );
}

it('restores guest list ideas with one read and preserves two quick saves', async () => {
  let stored = record;
  get.mockImplementation(async () => stored);
  put.mockImplementation(async (_key, data) => {
    stored = data;
  });
  await act(async () => root.render(famousList('local')));
  expect(get).toHaveBeenCalledTimes(1);
  const buttons = host.querySelectorAll('button');
  expect(buttons).toHaveLength(2);
  await act(async () => {
    buttons[0]!.click();
    buttons[1]!.click();
  });
  expect(stored.value.items).toEqual([
    ...record.value.items,
    expect.objectContaining({ title: 'Swim', sourceSlug: 'ideas' }),
    expect.objectContaining({ title: 'Sing', sourceSlug: 'ideas' }),
  ]);
  expect(host.querySelectorAll('button')).toHaveLength(0);
  expect(addBucketListItem).not.toHaveBeenCalled();
});

it('keeps famous list saves account-backed when either session signal is signed in', async () => {
  vi.mocked(addBucketListItem).mockResolvedValue({ success: true });
  for (const view of [famousList('local', 'account'), famousList('account')]) {
    await act(async () => root.render(view));
    await act(async () => button().click());
    await act(async () => root.render(null));
  }
  expect(addBucketListItem).toHaveBeenCalledTimes(2);
  expect(get).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it('keeps the next guest save usable after a failed write', async () => {
  put.mockRejectedValueOnce(new Error('Storage full')).mockResolvedValue(undefined);
  await act(async () => root.render(famousList('local')));
  const buttons = host.querySelectorAll('button');
  await act(async () => {
    buttons[0]!.click();
    buttons[1]!.click();
  });
  expect(button().textContent).toContain('retry');
  expect(host.querySelectorAll('button')).toHaveLength(1);
  await act(async () => button().click());
  expect(host.querySelectorAll('button')).toHaveLength(0);
  expect(put).toHaveBeenCalledTimes(3);
  expect(addBucketListItem).not.toHaveBeenCalled();
});
