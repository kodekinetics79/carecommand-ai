import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiRequestMock = vi.hoisted(() => vi.fn());

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api');
  return { ...actual, apiRequest: apiRequestMock };
});

import { ApiError } from '../lib/api';
import Revenue from './Revenue';

/**
 * The defect this screen was built out of.
 *
 * Every money tile read `?? 0` off a request that had not answered yet, and the
 * page badge said "Loading" while the tiles underneath said "Unavailable". A
 * clinic owner on a slow connection read six confident negative claims about
 * their own finances before the server had said anything at all. Worse, the
 * figures behind them came from RevenueSnapshot — a table with no writer
 * anywhere in the product — so on a real tenant they never stopped being wrong.
 *
 * These tests hold the line structurally: while a request is in flight or has
 * failed, no numeral may reach the screen.
 */

/** Any bare figure a tile might leak: 430, $430, 12%, -3. */
const BARE_FIGURE = /^\$?-?[\d,]+(\.\d+)?%?$/;

const SUMMARY = {
  paymentsDueToday: 1,
  copaysExpected: 130,
  depositsCollected: 40,
  unpaidBalances: 130,
  failedPayments: 0,
  revenueProtected: 430,
  revenueAtRisk: 0,
  timezone: 'America/New_York',
  currency: 'USD',
  mixedCurrency: false,
};

const TREND = {
  timezone: 'America/New_York',
  months: 6,
  points: [
    {
      periodStart: '2026-08-01',
      label: 'Aug 2026',
      collected: [{ currency: 'USD', amount: 390 }],
      campaignAttributed: [],
      bookedValue: [{ currency: 'USD', amount: 660 }],
      lostValue: [{ currency: 'USD', amount: 220 }],
    },
  ],
};

const BY_SERVICE = {
  from: '2026-08-01T04:00:00.000Z',
  to: '2026-09-01T04:00:00.000Z',
  timezone: 'America/New_York',
  truncated: false,
  rows: [{ service: 'Skin Consultation', appointments: 3, value: 660, currency: 'USD' }],
};

const BRANCHES = [{ id: 'branch-1', name: 'Harness Downtown' }];

function renderPage() {
  return render(<MemoryRouter><Revenue /></MemoryRouter>);
}

/** Every text node that is nothing but a figure. */
function bareFigures(): string[] {
  return screen.queryAllByText(BARE_FIGURE).map(el => el.textContent ?? '');
}

beforeEach(() => {
  apiRequestMock.mockReset();
});

describe('Revenue while the server has not answered', () => {
  it('prints no figure, no zero and no "unavailable" claim', async () => {
    // A promise that never settles: the exact window the old build filled with
    // "$0" and "Unavailable".
    apiRequestMock.mockImplementation(() => new Promise(() => {}));
    renderPage();

    await screen.findByText('Revenue');

    expect(bareFigures()).toEqual([]);
    expect(screen.queryByText(/unavailable/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^\$0$/)).not.toBeInTheDocument();
    // No claim about the workspace can be made before it has answered.
    expect(screen.queryByText(/no months to chart/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no completed appointments/i)).not.toBeInTheDocument();
  });
});

describe('Revenue when the server fails', () => {
  it('names the failure, offers a retry, and still prints no figure', async () => {
    apiRequestMock.mockImplementation((path: string) => {
      if (path.startsWith('/v1/branches')) return Promise.resolve(BRANCHES);
      return Promise.reject(new ApiError(500, 'Internal Server Error', 'INTERNAL_SERVER_ERROR'));
    });
    renderPage();

    await screen.findByText(/Revenue totals could not be loaded/i);

    expect(bareFigures()).toEqual([]);
    expect(screen.getAllByRole('button', { name: /retry|try again/i }).length).toBeGreaterThan(0);
    // A failed request is not an empty workspace.
    expect(screen.queryByText(/no months to chart/i)).not.toBeInTheDocument();
  });
});

describe('Revenue when the workspace is genuinely empty', () => {
  it('claims emptiness only after a response that said so', async () => {
    apiRequestMock.mockImplementation((path: string) => {
      if (path.startsWith('/v1/branches')) return Promise.resolve(BRANCHES);
      if (path.startsWith('/v1/revenue/summary')) {
        return Promise.resolve({ ...SUMMARY, revenueProtected: 0, unpaidBalances: 0, depositsCollected: 0, paymentsDueToday: 0, revenueAtRisk: 0 });
      }
      if (path.startsWith('/v1/revenue/trend')) return Promise.resolve({ ...TREND, points: [] });
      if (path.startsWith('/v1/revenue/by-service')) return Promise.resolve({ ...BY_SERVICE, rows: [] });
      return Promise.resolve({});
    });
    renderPage();

    expect(await screen.findByText(/No months to chart yet/i)).toBeInTheDocument();
    expect(await screen.findByText(/No completed appointments this month/i)).toBeInTheDocument();
    // A measured zero IS printable — the distinction the whole contract exists for.
    expect(screen.getAllByText('$0').length).toBeGreaterThan(0);
  });
});

describe('Revenue with recorded money', () => {
  beforeEach(() => {
    apiRequestMock.mockImplementation((path: string) => {
      if (path.startsWith('/v1/branches')) return Promise.resolve(BRANCHES);
      if (path.startsWith('/v1/revenue/summary')) return Promise.resolve(SUMMARY);
      if (path.startsWith('/v1/revenue/trend')) return Promise.resolve(TREND);
      if (path.startsWith('/v1/revenue/by-service')) return Promise.resolve(BY_SERVICE);
      return Promise.resolve({});
    });
  });

  it('prints the collected figure the server measured', async () => {
    renderPage();
    expect(await screen.findByText('$430')).toBeInTheDocument();
    expect(screen.getByText('$130')).toBeInTheDocument();
  });

  it('never presents collected, booked and lost as one total', async () => {
    renderPage();
    await screen.findByText('$430');

    // 390 + 660 + 220 = 1270. The old waterfall printed exactly this kind of sum
    // as a "calculated total" of four incommensurable measures.
    expect(screen.queryByText('$1,270')).not.toBeInTheDocument();
    expect(screen.queryByText(/calculated total/i)).not.toBeInTheDocument();
    expect(await screen.findByText(/never added together/i)).toBeInTheDocument();
  });

  it('ships no illustrative example as a call to action', async () => {
    renderPage();
    await screen.findByText('$430');

    expect(screen.queryByText(/illustrative example/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/example scenario/i)).not.toBeInTheDocument();
  });

  it('says which timezone bounds the day it is reporting', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText(/Requests due in America\/New_York/)).toBeInTheDocument());
  });
});

describe('Revenue in a currency that is not the default', () => {
  const base = (path: string) => {
    if (path.startsWith('/v1/branches')) return Promise.resolve(BRANCHES);
    if (path.startsWith('/v1/revenue/trend')) return Promise.resolve(TREND);
    if (path.startsWith('/v1/revenue/by-service')) return Promise.resolve(BY_SERVICE);
    return Promise.resolve({});
  };

  it('formats in the currency the server reported, not a hardcoded one', async () => {
    apiRequestMock.mockImplementation((path: string) => (
      path.startsWith('/v1/revenue/summary')
        ? Promise.resolve({ ...SUMMARY, currency: 'GBP' })
        : base(path)
    ));
    renderPage();
    // A UK clinic's pounds must not be printed under a dollar sign — the schema
    // default for Branch.timezone is Europe/London, so this is the common case.
    expect(await screen.findByText('£430')).toBeInTheDocument();
    expect(screen.queryByText('$430')).not.toBeInTheDocument();
  });

  it('declares a mixed-currency tenant instead of adding the amounts silently', async () => {
    apiRequestMock.mockImplementation((path: string) => (
      path.startsWith('/v1/revenue/summary')
        ? Promise.resolve({ ...SUMMARY, currency: null, mixedCurrency: true })
        : base(path)
    ));
    renderPage();
    expect(await screen.findByText(/more than one currency/i)).toBeInTheDocument();
    // No currency symbol may be asserted over an amount whose unit is unknown.
    expect(screen.queryByText('$430')).not.toBeInTheDocument();
  });
});
