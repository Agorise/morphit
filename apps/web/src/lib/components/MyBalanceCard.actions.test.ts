// @vitest-environment jsdom
/**
 * The wallet's buttons: Scan to pay, Send and the export in one row on a phone.
 * There is no "Top up" button: it only opened a buy order, whose listing fee a
 * nearly empty wallet can't pay. A low balance links to where to get BLURT.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readable } from 'svelte/store';

vi.mock(
	'svelte',
	async () =>
		await import(
			/* @vite-ignore */ '../../../../../node_modules/svelte/src/index-client.js' as string
		)
);
vi.mock('svelte-i18n', async (orig) => ({
	...((await orig()) as object),
	_: readable((k: string) => k),
	locale: readable('en')
}));
vi.mock('$app/stores', () => ({ page: readable({ data: { lang: 'en' } }) }));
let blurt = '1284.000 BLURT';
vi.mock('$blurt/accountBalance', () => ({
	fetchAccountBalance: async (_origin: string, name: string) => ({
		kind: 'ok',
		data: {
			account: {
				name,
				balance: blurt,
				vesting_shares: '1000.000000 VESTS',
				received_vesting_shares: '0.000000 VESTS',
				delegated_vesting_shares: '0.000000 VESTS',
				voting_power: 10000,
				last_vote_time: '2026-12-01T00:00:00',
				reward_blurt_balance: '0.000 BLURT',
				reward_vesting_balance: '0.000000 VESTS',
				reward_vesting_blurt: '0.000 BLURT',
				vesting_withdraw_rate: '0.000000 VESTS',
				next_vesting_withdrawal: '1969-12-31T23:59:59',
				to_withdraw: 0,
				withdrawn: 0
			},
			dgp: {
				total_vesting_fund_blurt: '100000000.000 BLURT',
				total_vesting_shares: '90000000000.000000 VESTS',
				current_supply: '500000000.000 BLURT',
				head_block_number: 60000000
			}
		}
	})
}));
vi.mock('$lib/orders/listingFee', () => ({ fetchListingFee: async () => ({ kind: 'error' }) }));
const yearOfHistory = vi.fn(async () => ({ kind: 'error', reason: 'busy' }));
vi.mock('$lib/pnl/yearHistory', () => ({ fetchYearOfHistory: () => yearOfHistory() }));
let sendProps: { startScanning?: boolean; payment?: { to: string } | null } | null = null;
vi.mock('$components/SendBlurtModal.svelte', () => ({
	default: (_a: unknown, p: typeof sendProps) => void (sendProps = p)
}));

const { flushSync, mount, unmount } = await import('svelte');
const { default: MyBalanceCard } = await import('./MyBalanceCard.svelte');

let app: ReturnType<typeof mount> | null = null;
afterEach(() => {
	if (app) unmount(app);
	app = null;
	sendProps = null;
	document.body.innerHTML = '';
});
const tick = async () => {
	for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
	flushSync();
};
async function open(balance: string) {
	blurt = balance;
	const target = document.createElement('div');
	document.body.appendChild(target);
	app = mount(MyBalanceCard, { target, props: { account: 'sam', hasActiveKey: true } });
	await vi.waitFor(() => {
		flushSync();
		expect(target.querySelector('[data-testid="wallet-actions"]')).not.toBeNull();
	});
	const row = [...target.querySelectorAll('[data-testid="wallet-actions"] button')];
	return { target, row: row as HTMLButtonElement[] };
}

describe('MyBalanceCard: the buttons', () => {
	it('a phone gets three, in this order, and none of them is "Top up"', async () => {
		const { target, row } = await open('1284.000 BLURT');
		expect(row.map((b) => b.textContent?.trim())).toEqual([
			'profile.send.scan_to_pay',
			'profile.send.send_button',
			'profile.pnl.export_short'
		]);
		expect(target.textContent).not.toMatch(/top_up/);
		expect(target.querySelector('[data-testid="wallet-low-blurt"]')).toBeNull();
	});
	it.each([
		[0, true],
		[1, false]
	])('button %i opens the Send window with the camera on: %s', async (i, scanning) => {
		const { row } = await open('1284.000 BLURT');
		row[i]!.click();
		await vi.waitFor(() => expect(sendProps).not.toBeNull());
		expect(sendProps!.startScanning).toBe(scanning);
	});
	it('a wide screen: Scan to pay is there for touch only, first, and opens the camera', async () => {
		const { target } = await open('1284.000 BLURT');
		const wide = [
			...target.querySelectorAll<HTMLButtonElement>('[data-testid="wallet-actions-wide"] button')
		];
		expect(wide.map((b) => b.textContent?.trim())).toEqual([
			'profile.send.scan_to_pay',
			'profile.send.send_button',
			'profile.pnl.export_button'
		]);
		expect(wide.map((b) => b.classList.contains('pointer-fine:hidden'))).toEqual([
			true,
			false,
			false
		]);
		wide[0]!.click();
		await vi.waitFor(() => expect(sendProps).not.toBeNull());
		expect(sendProps!.startScanning).toBe(true);
	});
	it('the third one makes the export', async () => {
		const { row } = await open('1284.000 BLURT');
		row[2]!.click();
		await tick();
		expect(yearOfHistory).toHaveBeenCalledTimes(1);
	});
	it.each([
		['4.999 BLURT', true],
		['5.000 BLURT', false]
	])('%s: the line with where to get BLURT shows: %s', async (balance, shows) => {
		const { target } = await open(balance);
		const line = target.querySelector('[data-testid="wallet-low-blurt"]');
		expect(line !== null).toBe(shows);
		if (shows)
			expect(line!.querySelector('a')!.getAttribute('href')).toContain('/faq?q=where_to_buy_blurt');
	});
	it("a bill from a shop's page opens Send on it, once", async () => {
		sessionStorage.setItem(
			'morphit.bill',
			JSON.stringify({ bill: 'blurt:green-fork?amount=1&memo=7', at: Date.now() })
		);
		const { row } = await open('1284.000 BLURT');
		await vi.waitFor(() => expect(sendProps?.payment?.to).toBe('green-fork'));
		expect(sendProps!.startScanning).toBe(false);
		expect(sessionStorage.getItem('morphit.bill')).toBeNull();
		// Send, tapped later, is an empty form again.
		row[1]!.click();
		flushSync();
		expect(sendProps!.payment).toBeNull();
	});
});
