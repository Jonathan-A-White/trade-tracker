// A worker waiting behind the one in control shows 'Update ready, tap to reload'; the tap
// tells it to take over (SKIP_WAITING) and the page reloads once when it has; the app looks for an
// update on start, on return to the foreground and every 30 minutes.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { startAppUpdates, TAKE_OVER_PATIENCE_MS, UPDATE_CHECK_EVERY_MS } from 'pwa-kit/app-update';
import { UpdateBanner } from '@/components/feedback/update-banner';
import { fakeSetup, fakeWorker, type FakeSetup } from '@/test/fake-registration';
import { appUpdateOptions, readServedChangelog, runningVersion } from '@/services/app-update-options';

let stop: (() => void) | undefined;

function start(setup: FakeSetup) {
  const updates = startAppUpdates({ container: setup.container, registration: setup.registration, reload: setup.reload });
  stop = updates.stop;
  return updates;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  stop?.();
  stop = undefined;
  cleanup();
  vi.useRealTimers();
});

describe('the update banner', () => {
  it('is hidden when no worker is waiting', () => {
    start(fakeSetup());
    render(<UpdateBanner />);
    expect(screen.queryByText('Update ready, tap to reload')).toBeNull();
  });

  it('shows when a worker is already waiting at start', () => {
    start(fakeSetup({ waiting: fakeWorker() }));
    render(<UpdateBanner />);
    expect(screen.getByRole('button', { name: 'Update ready, tap to reload' })).toBeEnabled();
  });

  it('shows once a newly found worker has installed and waits', () => {
    const setup = fakeSetup();
    start(setup);
    render(<UpdateBanner />);
    expect(screen.queryByText('Update ready, tap to reload')).toBeNull();
    act(() => void setup.newWorkerWaits());
    expect(screen.getByRole('button', { name: 'Update ready, tap to reload' })).toBeInTheDocument();
  });

  it('does not show for the very first worker, which has nothing to wait behind', () => {
    const setup = fakeSetup({ controlled: false });
    start(setup);
    render(<UpdateBanner />);
    act(() => void setup.newWorkerWaits());
    expect(screen.queryByText('Update ready, tap to reload')).toBeNull();
  });

  it('a tap posts SKIP_WAITING to the waiting worker, goes dead saying what is happening, and does not reload yet', () => {
    const waiting = fakeWorker();
    const setup = fakeSetup({ waiting });
    start(setup);
    render(<UpdateBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Update ready, tap to reload' }));
    expect(waiting.postMessage).toHaveBeenCalledTimes(1);
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(setup.reload).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Updating…' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Updating…' }));
    expect(waiting.postMessage).toHaveBeenCalledTimes(1);
  });

  it('reloads exactly once when the new worker takes control, however many times the controller changes', () => {
    const setup = fakeSetup({ waiting: fakeWorker() });
    start(setup);
    render(<UpdateBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Update ready, tap to reload' }));
    act(() => {
      setup.controllerChanges();
      setup.controllerChanges();
    });
    expect(setup.reload).toHaveBeenCalledTimes(1);
  });

  it('never reloads on a controller change he did not ask for (a first install claiming the page)', () => {
    const setup = fakeSetup();
    start(setup);
    setup.controllerChanges();
    expect(setup.reload).not.toHaveBeenCalled();
  });

  it('reloads anyway when the new worker has not taken over within the patience, and the banner reads Updating… meanwhile', () => {
    const setup = fakeSetup({ waiting: fakeWorker() });
    start(setup);
    render(<UpdateBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Update ready, tap to reload' }));
    expect(TAKE_OVER_PATIENCE_MS).toBe(10_000);
    act(() => void vi.advanceTimersByTime(TAKE_OVER_PATIENCE_MS - 1));
    expect(setup.reload).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Updating…' })).toBeDisabled();
    act(() => void vi.advanceTimersByTime(1));
    expect(setup.reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Updating…' })).toBeDisabled();
    act(() => void vi.advanceTimersByTime(60_000));
    expect(setup.reload).toHaveBeenCalledTimes(1);
  });

  it('still reloads, and only once, when the controller changes after the patience has run out', () => {
    const setup = fakeSetup({ waiting: fakeWorker() });
    start(setup);
    render(<UpdateBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Update ready, tap to reload' }));
    act(() => void vi.advanceTimersByTime(TAKE_OVER_PATIENCE_MS));
    expect(setup.reload).toHaveBeenCalledTimes(1);
    act(() => {
      setup.controllerChanges();
      setup.controllerChanges();
    });
    expect(setup.reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload a second time on the patience when the controller already changed in time', () => {
    const setup = fakeSetup({ waiting: fakeWorker() });
    start(setup);
    render(<UpdateBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Update ready, tap to reload' }));
    act(() => void setup.controllerChanges());
    act(() => void vi.advanceTimersByTime(60_000));
    expect(setup.reload).toHaveBeenCalledTimes(1);
  });
});

describe('looking for an update', () => {
  it('asks the registration on start', () => {
    const setup = fakeSetup();
    start(setup);
    expect(setup.registration.update).toHaveBeenCalledTimes(1);
  });

  it('asks again when the app comes back to the foreground, not when it goes away', () => {
    const setup = fakeSetup();
    start(setup);
    setup.registration.update.mockClear();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(setup.registration.update).not.toHaveBeenCalled();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(setup.registration.update).toHaveBeenCalledTimes(1);
  });

  it('asks every 30 minutes', () => {
    const setup = fakeSetup();
    start(setup);
    setup.registration.update.mockClear();
    expect(UPDATE_CHECK_EVERY_MS).toBe(30 * 60_000);
    vi.advanceTimersByTime(UPDATE_CHECK_EVERY_MS * 2);
    expect(setup.registration.update).toHaveBeenCalledTimes(2);
  });

  it('survives a check that fails (offline) and goes on asking', async () => {
    const setup = fakeSetup();
    setup.registration.update.mockRejectedValue(new Error('offline'));
    start(setup);
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_EVERY_MS);
    expect(setup.registration.update).toHaveBeenCalledTimes(2);
  });

  it('stops asking once stopped', () => {
    const setup = fakeSetup();
    const updates = start(setup);
    updates.stop();
    setup.registration.update.mockClear();
    vi.advanceTimersByTime(UPDATE_CHECK_EVERY_MS);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(setup.registration.update).not.toHaveBeenCalled();
  });
});

// A waiting build is judged by pwa-kit's hasNewsSince over the WAITING build's changelog.md, read fresh from the server
// (src/services/app-update-options.ts): no line after the running version, no banner and a quiet take-over.
describe('a waiting build judged by its changelog', () => {
  const RUNNING = '0.1.116';
  const WITH_NEWS = "# What's new\n\n## 0.1.117\n_2026-11-13_\n- Fixed: The scan button works again.\n\n## 0.1.116\n_2026-11-12_\n- New: Older line.\n";
  const WITHOUT_NEWS = "# What's new\n\n## 0.1.117\n_2026-11-13_\n- No visible change\n\n## 0.1.116\n_2026-11-12_\n- New: Older line.\n";

  function served(body: string, ok = true) {
    return vi.fn<typeof fetch>(async () => ({ ok, text: async () => body }) as unknown as Response);
  }

  function startJudged(setup: FakeSetup, fetcher: typeof fetch) {
    const options = appUpdateOptions(readServedChangelog(fetcher, '/changelog.md'), RUNNING);
    render(<UpdateBanner />);
    let updates!: ReturnType<typeof startAppUpdates>;
    act(() => {
      updates = startAppUpdates({ container: setup.container, registration: setup.registration, reload: setup.reload }, options);
    });
    stop = updates.stop;
    return updates;
  }

  async function settle() {
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
  }

  afterEach(() => {
    act(() => {
      stop?.();
      stop = undefined;
    });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('reads the running version out of the build string', () => {
    expect(runningVersion(`v${RUNNING} · 2026-11-12 10:00Z · abc1234`)).toBe(RUNNING);
    expect(runningVersion('dev')).toBe('');
  });

  it('raises no banner for a waiting build whose changelog has no line after the running version, and takes it quietly', async () => {
    const waiting = fakeWorker();
    const setup = fakeSetup({ waiting });
    const fetcher = served(WITHOUT_NEWS);
    startJudged(setup, fetcher);
    await settle();
    expect(fetcher).toHaveBeenCalledWith('/changelog.md', { cache: 'no-store', signal: expect.any(AbortSignal) });
    expect(screen.queryByText('Update ready, tap to reload')).toBeNull();
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
  });

  it('raises the banner for a waiting build whose changelog has a line after the running version, and does not take it', async () => {
    const waiting = fakeWorker();
    const setup = fakeSetup({ waiting });
    startJudged(setup, served(WITH_NEWS));
    await settle();
    expect(screen.getByRole('button', { name: 'Update ready, tap to reload' })).toBeEnabled();
    expect(waiting.postMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['the server answers an error', served('', false)],
    ['the server answers a page that is not a changelog', served('<!doctype html><html></html>')],
    ['the read fails', vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch],
  ])('offers the build, never takes it quietly, when %s', async (_name, fetcher) => {
    const waiting = fakeWorker();
    startJudged(fakeSetup({ waiting }), fetcher as typeof fetch);
    await settle();
    expect(screen.getByRole('button', { name: 'Update ready, tap to reload' })).toBeEnabled();
    expect(waiting.postMessage).not.toHaveBeenCalled();
  });
});
