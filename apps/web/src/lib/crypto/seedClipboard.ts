/**
 * What goes on the clipboard when someone copies their recovery words.
 *
 * Password managers (KeePass and the like) and every wallet that imports
 * a BIP-39 phrase want the words on one line, separated by single
 * spaces: `word1 word2 … word12`. The words are shown as a numbered list,
 * so a plain selection copied "1." … "12." and a line break per word too
 * (reported 2026-12-19: a new user's KeePass entry held the numbers).
 */

/** The phrase as one line: the words, trimmed, single spaces between. */
export function seedPhraseText(words: readonly string[]): string {
	return words
		.map((w) => w.trim())
		.filter((w) => w.length > 0)
		.join(' ');
}

/** A list number as it is shown ("1." … "24."). */
const LIST_NUMBER = /\d+\./g;

/**
 * Turn whatever text a selection of the word list produced into the
 * phrase form: list numbers dropped, every run of spaces, tabs and line
 * breaks made one space. A browser may put the next item's number right
 * after a word with no space between ("abandon2.ability"); BIP-39 words
 * are letters only, so digits followed by a dot are always a list number
 * and always a boundary between words.
 */
export function normalizeCopiedSeed(selected: string): string {
	return selected
		.replace(LIST_NUMBER, ' ')
		.split(/\s+/)
		.filter((w) => w.length > 0)
		.join(' ');
}
