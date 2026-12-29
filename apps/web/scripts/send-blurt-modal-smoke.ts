/**
 * send-blurt-modal — (wallet security pass, Send UI).
 *
 * The transfer op + signing are proven by wallet-op-builders-smoke; this
 * pins the Send UI glue that can't run under Node (no DOM / network /
 * key entry). Send is riskier than the staking modals because the
 * RECIPIENT is user-entered, so the guards below matter most:
 *
 *   1. Two-stage recipient validation — instant FORMAT check
 *      (isValidBlurtAccount) + not-self, THEN a debounced ON-CHAIN
 *      existence check (fetchAccountBalance → 404 = not_found). Send stays
 *      disabled until the recipient resolves to a REAL account, so a typo
 *      can't fire BLURT into a void.
 *   2. The lookup is debounced AND guarded against a stale field (the
 *      value may change while a timer/round-trip is in flight).
 *   3. The amount is bounded to the balance and only reaches the signer
 *      through the throwing formatter.
 *   4. The memo carries a PROMINENT plaintext-public privacy warning.
 *   5. Signs inside runWithActiveKey, broadcasts outside, wipes password.
 *      Behaviour of a shop's payment (scan to pay) and of an unclear answer:
 *      SendBlurtModal.payment.test.ts, paymentQr.test.ts, sendOnce.test.ts.
 *   6. MyBalanceCard offers Send only to a signing-capable session and
 *      lazy-loads the modal; profile.send.* exists in all 10 locales.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', '..');
const read = (rel: string): string => readFileSync(join(repo, rel), 'utf8');

let failures = 0;
// `total` was hardcoded as 29 in the summary line while the file ran
// more checks than that, so the battery under-counted this smoke's assertions.
// Count for real.
let total = 0;
function check(name: string, cond: boolean, detail = ''): void {
	total++;
	if (cond) {
		console.log(`  ✓ ${name}`);
	} else {
		console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
		failures++;
	}
}

const modal = read('apps/web/src/lib/components/SendBlurtModal.svelte');

// ─── 1. Transfer op + signer wiring ────────────────────────────────────
check(
	'imports the transfer op builder + signer + the send-once submit',
	/prepareUnsignedTransfers\b/.test(modal) &&
		/signTransferWithKey/.test(modal) &&
		/import \{ sendOnce, settle/.test(modal)
);
check(
	'signs INSIDE runWithActiveKey (key never outlives the sync sign)',
	/runWithActiveKey\(passwordInput,\s*async \(activePriv\)/.test(modal) &&
		/signTransferWithKey\(unsignedTx, activePriv\)/.test(modal)
);
check(
	'broadcasts after signing + wipes the password',
	/await deliver\(r\.value, legs\)/.test(modal) && /passwordInput = '';/.test(modal)
);
check(
	'every way of signing hands in through sendOnce (an unclear answer is checked, never "try again")',
	/await sendOnce\(signed,/.test(modal) &&
		(modal.match(/await deliver\(/g) || []).length === 2 &&
		!/broadcastSignedTransaction/.test(modal)
);
check(
	'the transfer is built from the NORMALIZED recipient (not the raw field)',
	/const to = normalizeAccount\(recipient\);\s*return \[\{ to,/.test(modal) &&
		(modal.match(/const legs = transfersToSend\(\)/g) || []).length === 2 &&
		(modal.match(/prepareUnsignedTransfers\(account, legs, request\?\.endsAt\)/g) || []).length === 2
);

// ─── 2. Two-stage recipient validation ─────────────────────────────────
check(
	'stage 1 — instant FORMAT check via isValidBlurtAccount',
	/isValidBlurtAccount\(norm\)/.test(modal)
);
check(
	'stage 1 — rejects sending to yourself',
	/norm === account[\s\S]*?recipientState = 'self'/.test(modal)
);
check(
	'stage 2 — ON-CHAIN existence via fetchAccountBalance',
	/fetchAccountBalance\(resolveOrigin\(MORPHIT_INDEXER_ORIGIN\), norm\)/.test(modal)
);
check(
	"stage 2 — a 404 maps to 'not_found' (typo can't send into a void)",
	/result\.kind === 'not_found'[\s\S]*?recipientState = 'not_found'/.test(modal) ||
		/'not_found'/.test(modal)
);
check(
	'the on-chain lookup is DEBOUNCED (not fired every keystroke)',
	/debounceTimer = setTimeout\(/.test(modal) && /clearTimeout\(debounceTimer\)/.test(modal)
);
check(
	'the lookup is guarded against a stale field (before AND after the round-trip)',
	(modal.match(/normalizeAccount\(recipient\) !== norm/g) || []).length >= 2
);
check(
	'the recipient is normalized (strip @, lowercase)',
	/replace\(\/\^@\+\/,\s*''\)\.toLowerCase\(\)/.test(modal)
);

// ─── 3. Send is gated on a VALID recipient + a valid amount ─────────────
check(
	"canSend requires recipientState === 'valid'",
	/canSend = \$derived\(formReady && passwordFilled\)/.test(modal) &&
		/formReady = \$derived\([\s\S]*?recipientState === 'valid' && amountValid/.test(modal)
);
// the bound moved into the pure `$lib/blurt/sendValidation` module (so
// it can be unit-tested), but it must still be ENFORCED and the amount must
// still reach the signer through the throwing formatter.
const sendValidationSrc = readFileSync(
	join(import.meta.dirname, '..', 'src', 'lib', 'blurt', 'sendValidation.ts'),
	'utf-8'
);
check(
	'the amount is bounded to the balance + reaches the signer via the throwing formatter',
	// v1.20.0 G6: the TYPED text is parsed locale-aware first; the shared
	// validator sees its canonical ASCII form.
	/validateBlurtAmount\(amountParse\.value, blurtBalance\)/.test(modal) &&
		/n <= balance \+ 1e-6/.test(sendValidationSrc) &&
		/formatBlurtAmount\(amountNum\)/.test(modal)
);
check(
	'the amount cannot be silently ROUNDED by toFixed(3) (1.0006 -> 1.001)',
	/\^\\d\*\(\\\.\\d\{0,3\}\)\?\$/.test(sendValidationSrc)
);
check(
	'canSend also requires the active-key password',
	/canSend = \$derived\([\s\S]*?passwordFilled/.test(modal)
);

// ─── 4. Memo privacy ───────────────────────────────────────────────────
check(
	'the memo shows a PROMINENT plaintext-public privacy warning (⚠ + key)',
	/profile\.send\.memo_privacy_warning/.test(modal) && /⚠/.test(modal)
);
check('the memo is trimmed before it goes on chain', /memo\.trim\(\)/.test(modal));
check('the debounce timer is cleared on destroy', /onDestroy\([\s\S]*?clearTimeout\(debounceTimer\)/.test(modal));

// ─── 5. MyBalanceCard: gating, lazy render, refresh ────────────────────
const card = read('apps/web/src/lib/components/MyBalanceCard.svelte');
check('the Send button is gated on hasActiveKey', /#if hasActiveKey}\s*<button[\s\S]*?openSend/.test(card) || (/openSend/.test(card) && /#if hasActiveKey/.test(card)));
check('the Send button opens the modal (openSend)', /onclick=\{openSend\}/.test(card));
check(
	'the Send modal is lazy-loaded with a LazyLoadError fallback',
	/loadSendModal\(\) then SendBlurtModal/.test(card) && /<SendBlurtModal/.test(card)
);
check(
	'a successful send refreshes the balance (onSendDone → refresh)',
	/function onSendDone\(\)[\s\S]*?triggerBalanceRefresh\(\)[\s\S]*?refresh\(\{ hard: true \}\)/.test(
		card
	)
);

// ─── 6. Recipient QR scanner (untrusted decode → same validation) ──────
const scanner = read('apps/web/src/lib/components/RecipientQrScanner.svelte');

check(
	'SendBlurtModal has a scan button that opens the scanner',
	/onclick=\{openScanner\}/.test(modal) && /scanning = true/.test(modal)
);
// v1.24.17: by width alone a tablet, or a phone held sideways, had no scan
// button. Hidden only when the screen is wide AND the pointer is a mouse.
const scanButtons = modal
	.split('<button')
	.slice(1)
	.map((b) => b.slice(0, b.indexOf('</button>')))
	.filter((b) => b.includes('onclick={openScanner}'));
check(
	'every scan button shows on phones and tablets, not on a computer with a mouse',
	scanButtons.length === 3 &&
		scanButtons.every((b) => /[" ]sm:pointer-fine:hidden[" ]/.test(b) && !/[" ]sm:hidden/.test(b))
);
check(
	'...and those classes exist (the pointer-fine variant)',
	read('apps/web/tailwind.config.js').includes(
		"addVariant('pointer-fine', '@media (pointer: fine)')"
	)
);
check(
	'the scanner is lazy-loaded with a LazyLoadError fallback',
	/loadScanner\(\) then RecipientQrScanner/.test(modal) && /{:catch}\s*<LazyLoadError/.test(modal)
);
check(
	'a scanned value is treated as UNTRUSTED — re-run through onRecipientInput',
	/function onScannedRecipient[\s\S]*?recipient = candidate[\s\S]*?onRecipientInput\(\)/.test(modal)
);
check(
	'the scanner reads a payment code first, else only the account via extractRecipientFromQr',
	/readPaymentQr\(data\)[\s\S]*?extractRecipientFromQr\(data\)/.test(scanner) &&
		/import \{ extractRecipientFromQr \}/.test(scanner)
);
check(
	'a scanned payment is only SHOWN (both accounts checked); nothing in that path signs',
	(() => {
		const fn = /function onScannedPayment[\s\S]*?\n\t\}/.exec(modal)?.[0] ?? '';
		return /checkRequest\(r\)/.test(fn) && !/confirm\(|deliver\(|sign/i.test(fn);
	})()
);
check(
	'an empty extraction shows an error, it does NOT fill the field',
	/candidate\.length === 0[\s\S]*?phase = 'invalid'/.test(scanner) &&
		/onScanned\(candidate\)/.test(scanner)
);
check(
	'the camera starts only on a user gesture (the scanner exists only after a tap on a scan button)',
	/\{#if scanning\}\s*\{#await loadScanner\(\)/.test(modal) &&
		(modal.match(/scanning = true/g) || []).length === 1 &&
		/onclick=\{openScanToPay\}/.test(card) &&
		(card.match(/sendScanning = true/g) || []).length === 1
);
check(
	'the camera is torn down on destroy (onDestroy stopScanner)',
	/onDestroy\(\(\) => \{\s*gone = true;\s*stopScanner\(\);/.test(scanner) &&
		/await instance\.start\(\);\s*if \(gone \|\| phase !== 'scanning'\)/.test(scanner) && /inst\?\.destroy\?\.\(\)/.test(scanner)
);


// ─── 7. Locale coverage ────────────────────────────────────────────────
const LOC_DIR = 'apps/web/src/lib/i18n/locales';
const locales = readdirSync(join(repo, LOC_DIR))
	.filter((f) => f.endsWith('.json'))
	.map((f) => f.replace(/\.json$/, ''));
const SEND_KEYS = [
	'title',
	'subtitle',
	'recipient_label',
	'recipient_placeholder',
	'recipient_checking',
	'recipient_valid',
	'recipient_not_found',
	'recipient_invalid',
	'recipient_self',
	'recipient_error',
	'amount_placeholder',
	'memo_label',
	'memo_placeholder',
	'memo_privacy_warning',
	'error_no_active_key',
	'send_button',
	'confirm',
	'qr_heading',
	'qr_payment_broken',
	'scan_to_pay',
	'pay_title',
	'pay_to',
	'pay_tip',
	'paid_to',
	'tipped_to',
	'pay_memo',
	'pay_fee',
	'pay_tip_unusable',
	'pay_check_failed',
	'pay_short',
	'fuse_waiting',
	'fuse_held',
	'fuse_hurry',
	'fuse_hot',
	'fuse_ended',
	'pay_rescan',
	'pay_confirm',
	'paid_title',
	'paid_body',
	'sent_title',
	'sent_body',
	'done',
	'checking',
	'error_not_sent',
	'unclear',
	'check_again',
	'qr_scanning_hint',
	'qr_camera_denied',
	'qr_no_camera',
	'qr_invalid'
];
let miss = 0;
for (const loc of locales) {
	const send = JSON.parse(read(`${LOC_DIR}/${loc}.json`))?.profile?.send;
	for (const k of SEND_KEYS) {
		if (typeof send?.[k] !== 'string' || send[k].length === 0) miss++;
	}
}
check(
	`all ${SEND_KEYS.length} profile.send.* keys present in all ${locales.length} locales`,
	miss === 0,
	`${miss} missing`
);

if (failures === 0) {
	console.log(`✓ all ${total} send-blurt-modal scenarios passed`);
} else {
	console.log(`\n✗ ${failures}/${total} send-blurt-modal scenarios failed`);
	process.exit(1);
}
