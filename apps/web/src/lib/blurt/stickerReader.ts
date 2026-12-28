/**
 * Morphit — read a shop's sticker (an NFC tag) from the page itself.
 *
 * Only Chrome on Android can. Every other phone reads a sticker on its own and
 * opens the link that is on it (an iPhone not while the camera is in use).
 */

/** Off until the shops' sticker page is live and was tried with a real sticker:
 *  the button shows, greyed out, and no sticker is read. */
export const STICKERS_ENABLED: boolean = false;

/** Web NFC, which TypeScript does not know. */
interface TagReader extends EventTarget {
	scan(options: { signal: AbortSignal }): Promise<void>;
}
interface TagEvent extends Event {
	readonly message: {
		readonly records: readonly { readonly recordType: string; readonly data?: DataView }[];
	};
}
type TagReaderClass = new () => TagReader;

const readerClass = (): TagReaderClass | undefined =>
	(globalThis as { NDEFReader?: TagReaderClass }).NDEFReader;

export function canReadStickers(): boolean {
	return readerClass() !== undefined;
}

/** True when the user allowed it before: then no tap is needed to start. */
export async function stickersAllowed(): Promise<boolean> {
	try {
		const status = await navigator.permissions.query({ name: 'nfc' as PermissionName });
		return status.state === 'granted';
	} catch {
		return false;
	}
}

/**
 * Read stickers until `signal` ends it. `onText` gets the link or the text on
 * each one, or null for a sticker that has neither or cannot be read. Rejects
 * when the phone can't read now: NFC is off, missing or not allowed.
 */
export async function readStickers(
	signal: AbortSignal,
	onText: (text: string | null) => void
): Promise<void> {
	const Reader = readerClass();
	if (Reader === undefined) throw new Error('no NFC in this browser');
	const reader = new Reader();
	reader.addEventListener('readingerror', () => {
		if (!signal.aborted) onText(null);
	});
	reader.addEventListener('reading', (event) => {
		if (signal.aborted) return;
		const record = (event as TagEvent).message.records.find(
			(r) => r.recordType === 'url' || r.recordType === 'absolute-url' || r.recordType === 'text'
		);
		onText(record?.data ? new TextDecoder().decode(record.data) : null);
	});
	await reader.scan({ signal });
}
