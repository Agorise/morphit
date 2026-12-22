/**
 * Morphit — FAQ search index
 *
 * Builds a lightweight in-memory search index over FAQ entries in the
 * active locale. Tokenizes questions + answers, normalizes (case-fold,
 * diacritic-strip), and offers prefix + substring matching with a
 * scoring function that combines:
 *   - full-phrase substring matching (raw query vs question/answer)
 *   - per-token matching against question and answer
 *   - synonym expansion (common user-speak mapped to FAQ canon)
 *   - IDF-style rare-token weighting so specific terms beat generic ones
 *   - stopword filtering so "how/the/a/is" don't dominate
 *
 * No external search library, keeps the bundle tiny.
 */

import { derived, type Readable } from 'svelte/store';
import { _, locale } from 'svelte-i18n';

/** FAQ entry keys — must match the JSON structure in locales/*.json.
 *  Ordered for reader flow: intro → safety → discovery → onboarding
 *  → incentives → ecosystem → abuse-mitigation → ops. New entries
 *  go into a thematic cluster, not appended. */
export const FAQ_KEYS = [
	// ─── 1. Welcome & basics ───────────────────────────────────
	'what_is_morphit',
	'is_it_safe',
	'vs_others',
	'vs_atomic_swap_dexes',
	'vs_bisq_haveno',
	'vs_openmonero',
	'video_tutorial',
	'who_runs_it',

	// ─── 2. Sign up & install ──────────────────────────────────
	'signup_requirements',
	'signup_stuck',
	'kyc_requirement',
	'supported_countries',
	'supported_fiat_currencies',
	'morphit_mirrors',
	'iphone_install',
	'android_sideload',
	'mobile_desktop',

	// ─── 3. How to trade ───────────────────────────────────────
	'how_to_buy',
	'how_to_sell',
	'how_to_trade_walkthrough',
	'in_person_vs_online',
	'trade_goods_services',
	'cash_by_mail_walkthrough',
	'trade_size_limits',
	'order_timeouts',
	'order_editing',
	'order_fee_rejected',
	'share_order_link',
	'counterparty_disappears',

	// ─── 4. Fees & economics ───────────────────────────────────
	'fees',
	'first_order_free',
	'welcome_bonus',
	'loyalty_milestones',
	'what_is_featured_slot',
	'featured_slot_displaced',
	'where_to_buy_blurt',
	'what_is_blurt',
	'blurt_benefits',
	'how_to_stake_blurt',
	'where_does_blurt_price_come_from',
	'what_is_mana',

	// ─── 5. Chat & communication ───────────────────────────────
	'what_is_morphit_chat',
	'chat_message_not_showing',
	'chat_privacy',
	'chat_inbox_features',
	'chat_anti_spam',
	'why_chat_on_chain',
	'chat_vs_feedback_visibility',
	'chat_dispute_recourse',
	'no_escrow_arbitration',
	'chat_key_loss',
	'chat_key_changed',
	'chat_identity_key',
	'forward_secrecy',
	'verify_peer_fingerprint',

	// ─── 6. Reputation & feedback ──────────────────────────────
	'what_is_reputation',
	'how_to_build_high_reputation',
	'profile_pages',
	'profile_own_vs_others',
	'how_to_leave_feedback',
	'feedback_immutable',
	'feedback_reply',
	'feedback_suppressed',
	'reviews_given_visibility',
	'activity_level',
	'new_trader_badge',
	'verified_chat_badge',

	// ─── 7. Privacy & key management ───────────────────────────
	'privacy_mode',
	'privacy_practices',
	'data_collection',
	// v1.24.11
	'why_no_cloudflare',
	'ip_address_and_rpc_nodes',
	'use_vpn',
	'monero_amount_jitter',
	'privacy_coins_onchain',
	'why_fresh_addresses',
	'push_notifications_privacy',
	'block_privacy',
	'user_hide_accounts',
	'backup_practices',
	'private_key_warning',
	'lost_keys',
	'lock_vs_signout',
	'login_password_vs_key',
	'auto_lock_timeout',
	'qr_login',

	// ─── 8. Security & anti-abuse ──────────────────────────────
	'security_attack_vectors',
	'security_engineering_rigor',
	'how_morphit_protects_me',
	'sybil_protection',
	'sock_puppets',
	'scam_patterns',
	'why_self_trading_fails',
	'why_multi_accounts_fail',
	'totp_2fa_what_is_it',
	'totp_2fa_lost_authenticator',
	'totp_2fa_why_not_google_authenticator',

	// ─── 9. Per-asset (every tradable cryptocurrency) ──────────
	// Stablecoins (multi-network)
	'what_is_usdt',
	'why_usdt_warning',
	'which_usdt_network',
	'what_is_usdc',
	'why_usdc_warning',
	'which_usdc_network',
	'what_is_dai',
	'why_dai_warning',
	'which_dai_network',
	// Bitcoin family
	'what_is_bch',
	'what_is_ltc',
	'what_is_dash',
	'what_is_doge',
	// Shielded chains
	'what_is_zec',
	'what_is_arrr',
	// Other major chains
	'what_is_dcr',
	'what_is_sol',
	'what_is_eth',
	'what_is_xrp',
	'what_is_ecx',
	// The Graphene chains (account names for addresses, like Blurt)
	'what_is_hive',
	'what_is_steem',
	'what_is_bts',
	'what_is_barter',
	// Asset-specific transactional advice
	'what_is_a_txid',
	'xmr_txid',
	'xmr_tx_proof',
	'block_explorer',

	// ─── 10. Advanced topics ───────────────────────────────────
	'arbitrage_morphit_vs_exchanges',
	'market_making',
	'taxes',
	'public_api',
	'wallet_developer_api',
	'rss_feeds',
	'no_js',
	'no_js_limits',
	'offline_caching',
	'syndicate_trade_announcement',
	'notifications_overview',
	'offline_notifications',
	'how_to_spread_morphit',

	// ─── 11. Run your own node / operators ─────────────────────
	'switching_instances',
	'run_your_own',
	'why_agpl',
	'how_to_run_node',
	'customize_your_instance',
	'node_technical_skills',
	'node_hosting_costs',
	'node_minimum_requirements',
	'how_operators_earn',
	'how_to_find_good_operator',
	'help_make_unstoppable',
	'rogue_operator',
	'operator_registration',
	'operator_payouts_timing',
	'operator_moderation'
] as const;

export type FaqKey = (typeof FAQ_KEYS)[number];

/**
 * Related-entry graph for cross-navigation. When the user expands
 * an FAQ entry that has a non-empty related list, a "Related" row
 * renders below the answer with clickable pill chips.
 *
 * Relatedness is structural, not copy — it lives here, not in the
 * i18n JSON, because the graph must not drift across locales. If a
 * key is missing from this map, it has no related entries (the UI
 * simply doesn't render the row).
 *
 * Curation principles:
 *  - 0-4 entries per key. More than 4 becomes noise.
 *  - Ordered by strength of relationship (strongest first).
 *  - Bidirectional where it makes sense — if A→B is strong, B→A
 *    is usually also listed (but not required by the code).
 *  - Every target must be a valid FaqKey. TypeScript enforces this.
 */
export const FAQ_RELATED: Partial<Record<FaqKey, readonly FaqKey[]>> = {
	// Intro + framing cluster — helps new readers orient between
	// "what is this" and the handful of pages they should read next.
	what_is_morphit: ['vs_others', 'is_it_safe', 'how_to_trade_walkthrough'],
	vs_others: [
		'vs_atomic_swap_dexes',
		'vs_bisq_haveno',
		'vs_openmonero',
		'what_is_morphit',
		'who_runs_it'
	],
	vs_atomic_swap_dexes: ['vs_others', 'vs_bisq_haveno', 'vs_openmonero', 'no_escrow_arbitration'],
	vs_bisq_haveno: ['vs_others', 'vs_atomic_swap_dexes', 'vs_openmonero', 'no_escrow_arbitration'],
	vs_openmonero: ['vs_others', 'vs_bisq_haveno', 'vs_atomic_swap_dexes'],

	// Fees + incentives cluster
	fees: [
		'first_order_free',
		'blurt_benefits',
		'loyalty_milestones',
		'welcome_bonus',
		'order_fee_rejected',
		'trade_goods_services'
	],
	first_order_free: ['fees', 'welcome_bonus'],
	welcome_bonus: ['first_order_free', 'loyalty_milestones', 'blurt_benefits', 'signup_stuck'],
	trade_goods_services: ['fees', 'in_person_vs_online', 'cash_by_mail_walkthrough'],
	cash_by_mail_walkthrough: ['trade_goods_services', 'in_person_vs_online', 'chat_privacy'],

	// Signup audit (Findings N1, N3, N6, N7, N14, N19, N22, N23,
	// N27, N28).  Catch-all explainer for relay-side errors a
	// user might hit during account creation: rate-limited,
	// daily-ceiling-reached, invite-IP-mismatch, signups-disabled,
	// relay-out-of-funds, name-validation, name-reserved, and
	// chain-broadcast-failed.  Wires into both the requirements
	// cluster (signup_requirements) and the post-signup cluster
	// (welcome_bonus).
	signup_stuck: [
		'signup_requirements',
		'welcome_bonus',
		'blurt_benefits',
		'how_morphit_protects_me'
	],
	loyalty_milestones: ['blurt_benefits', 'welcome_bonus'],
	blurt_benefits: [
		'fees',
		'loyalty_milestones',
		'where_to_buy_blurt',
		'what_is_blurt',
		'what_is_mana',
		'where_does_blurt_price_come_from'
	],
	where_to_buy_blurt: [
		'blurt_benefits',
		'first_order_free',
		'fees',
		'where_does_blurt_price_come_from'
	],
	what_is_blurt: [
		'blurt_benefits',
		'where_to_buy_blurt',
		'why_chat_on_chain',
		'what_is_mana',
		'what_is_reputation'
	],
	what_is_mana: ['what_is_blurt', 'blurt_benefits', 'welcome_bonus'],
	where_does_blurt_price_come_from: [
		'blurt_benefits',
		'where_to_buy_blurt',
		'what_is_blurt',
		'fees',
		'vs_others'
	],

	// Reputation + feedback cluster. The "chat_vs_feedback_visibility"
	// entry bridges to the chat cluster and belongs here from the
	// feedback side.
	what_is_reputation: [
		'how_to_build_high_reputation',
		'how_to_leave_feedback',
		'feedback_immutable',
		'feedback_suppressed',
		'new_trader_badge',
		'chat_vs_feedback_visibility'
	],
	how_to_build_high_reputation: [
		'what_is_reputation',
		'how_to_leave_feedback',
		'verified_chat_badge',
		'feedback_suppressed',
		'sybil_protection'
	],
	how_to_leave_feedback: [
		'what_is_reputation',
		'feedback_immutable',
		'chat_vs_feedback_visibility'
	],
	feedback_immutable: [
		'what_is_reputation',
		'feedback_reply',
		'feedback_suppressed',
		'verified_chat_badge',
		'chat_vs_feedback_visibility'
	],
	feedback_reply: ['feedback_immutable', 'reviews_given_visibility'],
	feedback_suppressed: [
		'what_is_reputation',
		'feedback_immutable',
		'sybil_protection',
		'chat_vs_feedback_visibility'
	],
	reviews_given_visibility: ['feedback_reply', 'what_is_reputation', 'chat_vs_feedback_visibility'],
	new_trader_badge: ['what_is_reputation', 'activity_level', 'verified_chat_badge'],
	verified_chat_badge: [
		'what_is_reputation',
		'feedback_immutable',
		'sybil_protection',
		'chat_anti_spam'
	],

	// Profile + order-detail cluster
	profile_pages: ['profile_own_vs_others', 'share_order_link'],
	profile_own_vs_others: ['profile_pages'],
	share_order_link: ['order_editing', 'profile_pages'],

	// Security + keys cluster
	private_key_warning: ['backup_practices', 'lost_keys'],
	backup_practices: ['lost_keys', 'private_key_warning', 'chat_key_loss'],
	lost_keys: ['backup_practices', 'private_key_warning'],

	// Chat cluster — all entries describe or link back to ADR-0015
	// ECIES-based crypto. Cross-links keep readers oriented whether
	// they enter from a crypto angle (chat_privacy, forward_secrecy),
	// a UX angle (what_is_morphit_chat, why_chat_on_chain), or a
	// dispute/permanence angle (chat_dispute_recourse,
	// chat_vs_feedback_visibility). The two "what's visible vs what's
	// private" entries also bridge to the feedback cluster.
	what_is_morphit_chat: [
		'chat_message_not_showing',
		'chat_privacy',
		'chat_inbox_features',
		'chat_identity_key',
		'chat_vs_feedback_visibility'
	],
	chat_message_not_showing: ['what_is_morphit_chat', 'chat_inbox_features', 'why_chat_on_chain'],
	login_password_vs_key: ['lock_vs_signout', 'auto_lock_timeout', 'qr_login', 'lost_keys'],
	chat_identity_key: [
		'what_is_morphit_chat',
		'chat_key_loss',
		'chat_key_changed',
		'forward_secrecy',
		'verify_peer_fingerprint'
	],
	chat_privacy: [
		'what_is_morphit_chat',
		'chat_inbox_features',
		'chat_vs_feedback_visibility',
		'forward_secrecy',
		'monero_amount_jitter'
	],
	monero_amount_jitter: [
		'chat_privacy',
		'data_collection',
		'why_fresh_addresses',
		'privacy_practices'
	],
	privacy_coins_onchain: [
		'monero_amount_jitter',
		'why_fresh_addresses',
		'xmr_txid',
		'what_is_blurt'
	],
	chat_key_loss: ['chat_identity_key', 'backup_practices', 'lost_keys'],

	// Chain-anchored TOFU pin (Option 5 / S2 mitigation, ADR-0015):
	// the user-facing explainer for the four "We couldn't safely
	// send" cases.  Wires into the chat-privacy + chat-identity
	// cluster on one side, and the broader security-narrative
	// cluster (how_morphit_protects_me) on the other.
	chat_key_changed: [
		'chat_privacy',
		'chat_identity_key',
		'what_is_morphit_chat',
		'how_morphit_protects_me'
	],
	why_chat_on_chain: ['chat_dispute_recourse', 'chat_privacy', 'what_is_morphit_chat'],
	forward_secrecy: ['chat_privacy', 'chat_identity_key', 'chat_key_loss'],
	chat_dispute_recourse: [
		'why_chat_on_chain',
		'no_escrow_arbitration',
		'chat_privacy',
		'counterparty_disappears'
	],
	chat_vs_feedback_visibility: [
		'chat_privacy',
		'feedback_immutable',
		'reviews_given_visibility',
		'what_is_morphit_chat',
		'chat_dispute_recourse'
	],

	// Trading flow
	how_to_buy: ['how_to_sell', 'how_to_trade_walkthrough'],
	how_to_sell: ['how_to_buy', 'how_to_trade_walkthrough', 'fees'],
	how_to_trade_walkthrough: [
		'how_to_buy',
		'how_to_sell',
		'how_to_leave_feedback',
		'in_person_vs_online'
	],
	in_person_vs_online: ['how_to_trade_walkthrough', 'scam_patterns'],
	trade_size_limits: ['fees', 'first_order_free'],
	order_timeouts: ['order_editing'],
	order_editing: ['order_timeouts', 'share_order_link', 'order_fee_rejected'],

	// Order-placement audit (Findings O8/O18/O19/O27/O28/O30):
	// the user-facing explainer for what each fee_status means
	// when an order isn't appearing in the orderbook.  Wires
	// into the order-management cluster (order_editing /
	// order_timeouts) and the fee-economy cluster (fees /
	// first_order_free).
	order_fee_rejected: ['fees', 'order_editing', 'first_order_free', 'order_timeouts'],

	// Abuse resistance. counterparty_disappears now points at
	// chat_dispute_recourse because its existing answer already
	// advises "use the encrypted chat to confirm every step so
	// there's a trail if things go wrong" — the new entry explains
	// exactly how that trail works. chat_anti_spam joins this
	// cluster as the in-depth article on the three-layer defense
	// against unsolicited messaging — sybil_protection is fee
	// abuse, chat_anti_spam is contact-channel abuse, both share
	// the same economic-deterrent design pattern.
	sybil_protection: [
		'sock_puppets',
		'why_self_trading_fails',
		'why_multi_accounts_fail',
		'chat_anti_spam',
		'feedback_suppressed'
	],
	// The plain-words umbrella for "can someone farm a reputation with fake
	// accounts" (ADR-0055): its pills are the in-depth articles it sums up,
	// plus the public API it points other apps at.
	sock_puppets: [
		'sybil_protection',
		'why_multi_accounts_fail',
		'why_self_trading_fails',
		'feedback_suppressed',
		'new_trader_badge',
		'public_api'
	],
	why_self_trading_fails: ['why_multi_accounts_fail', 'sybil_protection'],
	why_multi_accounts_fail: ['why_self_trading_fails', 'sybil_protection'],
	scam_patterns: ['how_morphit_protects_me', 'counterparty_disappears', 'feedback_immutable'],
	counterparty_disappears: ['scam_patterns', 'no_escrow_arbitration', 'chat_dispute_recourse'],

	// Operator + decentralization. operator_moderation and
	// switching_instances get links so readers who land on those
	// concrete questions can navigate to the bigger "who runs this
	// / can it be taken down" framing.
	run_your_own: [
		'how_to_run_node',
		'help_make_unstoppable',
		'node_minimum_requirements',
		'why_agpl'
	],
	why_agpl: ['run_your_own', 'help_make_unstoppable', 'how_to_spread_morphit', 'data_collection'],
	how_to_run_node: [
		'run_your_own',
		'customize_your_instance',
		'how_operators_earn',
		'node_technical_skills',
		'node_minimum_requirements'
	],
	customize_your_instance: ['how_to_run_node', 'why_agpl', 'node_technical_skills'],
	node_minimum_requirements: ['node_hosting_costs', 'how_to_run_node', 'node_technical_skills'],
	how_operators_earn: ['operator_registration', 'operator_payouts_timing'],
	operator_registration: ['how_operators_earn', 'how_to_find_good_operator'],
	operator_payouts_timing: ['how_operators_earn'],
	how_to_find_good_operator: ['rogue_operator', 'who_runs_it'],
	rogue_operator: ['how_to_find_good_operator', 'who_runs_it'],
	who_runs_it: ['run_your_own', 'rogue_operator'],
	help_make_unstoppable: [
		'run_your_own',
		'how_to_run_node',
		'how_to_spread_morphit',
		'wallet_developer_api'
	],
	switching_instances: ['who_runs_it', 'run_your_own', 'how_to_find_good_operator'],
	operator_moderation: ['rogue_operator', 'how_to_find_good_operator'],

	// Safety + privacy. no_escrow_arbitration now links to
	// chat_dispute_recourse — readers asking "why no arbitration"
	// benefit from seeing what the chat record does give them.
	// how_morphit_protects_me is the umbrella defenses-stack
	// article that pulls together architecture + scanner + chat
	// gates + block + no-data-collection into one read; both
	// is_it_safe and security_attack_vectors point at it as the
	// "more detail" landing.
	is_it_safe: [
		'how_morphit_protects_me',
		'security_attack_vectors',
		'security_engineering_rigor',
		'no_escrow_arbitration',
		'vs_others'
	],
	security_attack_vectors: ['how_morphit_protects_me', 'security_engineering_rigor', 'is_it_safe'],
	security_engineering_rigor: [
		'security_attack_vectors',
		'how_morphit_protects_me',
		'is_it_safe',
		'data_collection'
	],
	how_morphit_protects_me: [
		// Pills mirror the articles this answer explicitly says "See 'X'"
		// for, in the order the answer introduces them (scanner → stranger
		// gates → block/hide → fake-review defense → fake-account defense →
		// web hardening → social engineering). security_engineering_rigor / chat_key_changed /
		// data_collection were topical-but-unreferenced and are reachable from
		// their own clusters; kept this list aligned to the answer's links.
		'private_key_warning',
		'chat_anti_spam',
		'chat_inbox_features',
		'sybil_protection',
		'sock_puppets',
		'security_attack_vectors',
		'scam_patterns'
	],
	no_escrow_arbitration: ['counterparty_disappears', 'chat_dispute_recourse', 'feedback_immutable'],
	privacy_mode: ['lock_vs_signout', 'auto_lock_timeout'],
	lock_vs_signout: ['privacy_mode', 'auto_lock_timeout'],
	auto_lock_timeout: ['privacy_mode', 'lock_vs_signout'],
	privacy_practices: ['use_vpn', 'why_fresh_addresses', 'rss_feeds'],
	use_vpn: ['privacy_practices'],
	why_fresh_addresses: ['privacy_practices', 'xmr_txid'],
	xmr_tx_proof: ['xmr_txid', 'privacy_practices', 'why_fresh_addresses'],
	push_notifications_privacy: [
		'notifications_overview',
		'chat_inbox_features',
		'privacy_practices',
		'lock_vs_signout'
	],

	// RSS — referenced by the global footer pill, per-asset
	// orderbook link, and per-trader profile link. Privacy
	// tradeoff (per-trader URL is slightly more revealing than
	// per-asset / global) documented in the entry itself; the
	// related cluster pulls in no_js (RSS as a browserless
	// surface), privacy_practices (the timing-correlation
	// story), and chat_inbox_features (RSS is the lightweight
	// alternative to in-app follow notifications).
	rss_feeds: ['no_js', 'privacy_practices', 'chat_inbox_features'],

	// Chat cluster — chat_inbox_features describes the inbox UX
	// (Messages/Requests tabs, unread counts, block/hide/unblock).
	// chat_anti_spam is paired here because the inbox surface is
	// where the anti-spam economics become visible to the user
	// (a "stranger paid to message you" tag, the Requests tab).
	// The original chat-cluster entries (chat_privacy,
	// what_is_morphit_chat) get chat_inbox_features merged in
	// at their existing definitions above.
	chat_inbox_features: [
		'notifications_overview',
		'chat_anti_spam',
		'chat_privacy',
		'user_hide_accounts',
		'block_privacy',
		'push_notifications_privacy'
	],

	// Notifications system overview — ties together the chat inbox
	// (chat_inbox_features), the push privacy story
	// (push_notifications_privacy), and the underlying multi-channel
	// design.  Related cluster surfaces both deep-dive companions
	// plus chat_anti_spam (the Requests-tab triage is part of the
	// inbox experience the overview opens with).
	notifications_overview: [
		'chat_inbox_features',
		'push_notifications_privacy',
		'offline_notifications',
		'chat_anti_spam'
	],
	// Settings → Offline Notifications: a note on another app (Matrix,
	// Session, XMPP, Telegram, email) while she is away. Its companions:
	// the overview of every way the site tells her, push's own privacy
	// story (the other "while you're away" channel), and the privacy pages.
	offline_notifications: [
		'notifications_overview',
		'push_notifications_privacy',
		'privacy_practices',
		'data_collection'
	],
	chat_anti_spam: [
		'chat_inbox_features',
		'sybil_protection',
		'how_morphit_protects_me',
		'fees',
		'block_privacy'
	],
	block_privacy: ['chat_anti_spam', 'chat_inbox_features', 'how_morphit_protects_me'],

	// KYC + access
	kyc_requirement: ['data_collection', 'supported_countries'],
	supported_countries: ['kyc_requirement'],
	data_collection: ['kyc_requirement', 'how_morphit_protects_me', 'why_no_cloudflare'],
	// v1.24.11
	why_no_cloudflare: ['data_collection', 'use_vpn', 'how_morphit_protects_me'],

	// Hide vs block. user_hide_accounts is orderbook-side
	// (per-browser, off-chain). chat_inbox_features covers the
	// chat-side counterpart (block is on-chain, dismiss is local
	// chat-side hide). Bridging the two clusters helps readers
	// who land on either understand both.
	user_hide_accounts: ['chat_inbox_features', 'privacy_practices'],

	// Device + offline cluster
	mobile_desktop: ['offline_caching', 'morphit_mirrors', 'no_js'],

	// Activity-level signal
	activity_level: ['sybil_protection', 'new_trader_badge', 'verified_chat_badge'],

	// Syndication — links both to the first-trade bonus and to sharing
	syndicate_trade_announcement: ['share_order_link', 'welcome_bonus'],

	// Featured-slot auction cluster
	what_is_featured_slot: ['featured_slot_displaced', 'fees', 'order_editing'],
	featured_slot_displaced: ['what_is_featured_slot', 'fees'],
	verify_peer_fingerprint: [
		'chat_identity_key',
		'chat_privacy',
		'chat_key_changed',
		'forward_secrecy',
		'how_morphit_protects_me'
	],
	public_api: [
		'wallet_developer_api',
		'run_your_own',
		'how_to_run_node',
		'rss_feeds',
		'block_explorer'
	],
	wallet_developer_api: [
		'public_api',
		'help_make_unstoppable',
		'how_to_spread_morphit',
		'run_your_own'
	],
	how_to_spread_morphit: [
		'help_make_unstoppable',
		'how_operators_earn',
		'wallet_developer_api',
		'run_your_own'
	],
	qr_login: ['lost_keys', 'backup_practices', 'lock_vs_signout', 'how_morphit_protects_me'],
	what_is_usdt: [
		'why_usdt_warning',
		'which_usdt_network',
		'what_is_usdc',
		'what_is_dai',
		'fees',
		'how_to_buy'
	],
	why_usdt_warning: [
		'what_is_usdt',
		'which_usdt_network',
		'why_usdc_warning',
		'why_dai_warning',
		'how_morphit_protects_me',
		'privacy_practices'
	],
	which_usdt_network: [
		'what_is_usdt',
		'why_usdt_warning',
		'which_usdc_network',
		'which_dai_network',
		'fees',
		'how_to_buy'
	],
	what_is_usdc: [
		'why_usdc_warning',
		'which_usdc_network',
		'what_is_usdt',
		'what_is_dai',
		'fees',
		'how_to_buy'
	],
	why_usdc_warning: [
		'what_is_usdc',
		'which_usdc_network',
		'why_usdt_warning',
		'why_dai_warning',
		'how_morphit_protects_me',
		'privacy_practices'
	],
	which_usdc_network: [
		'what_is_usdc',
		'why_usdc_warning',
		'which_usdt_network',
		'which_dai_network',
		'fees',
		'how_to_buy'
	],
	what_is_dai: [
		'why_dai_warning',
		'which_dai_network',
		'what_is_usdt',
		'what_is_usdc',
		'fees',
		'how_to_buy'
	],
	why_dai_warning: [
		'what_is_dai',
		'which_dai_network',
		'why_usdt_warning',
		'why_usdc_warning',
		'how_morphit_protects_me',
		'privacy_practices'
	],
	which_dai_network: [
		'what_is_dai',
		'why_dai_warning',
		'which_usdc_network',
		'which_usdt_network',
		'fees',
		'how_to_buy'
	],
	what_is_doge: [
		'privacy_practices',
		'how_to_buy',
		'fees',
		'how_morphit_protects_me',
		'what_is_blurt'
	],
	what_is_zec: [
		'privacy_practices',
		'how_to_buy',
		'fees',
		'how_morphit_protects_me',
		'what_is_blurt'
	],
	what_is_arrr: [
		'privacy_practices',
		'how_to_buy',
		'fees',
		'how_morphit_protects_me',
		'what_is_blurt'
	],
	what_is_dcr: [
		'privacy_practices',
		'how_to_buy',
		'fees',
		'how_morphit_protects_me',
		'what_is_blurt'
	],
	what_is_sol: [
		'privacy_practices',
		'how_to_buy',
		'fees',
		'how_morphit_protects_me',
		'what_is_blurt'
	],
	what_is_eth: [
		'privacy_practices',
		'how_to_buy',
		'fees',
		'how_morphit_protects_me',
		'what_is_blurt'
	],
	what_is_xrp: [
		'privacy_practices',
		'how_to_buy',
		'fees',
		'how_morphit_protects_me',
		'what_is_blurt'
	],
	what_is_ecx: [
		'privacy_practices',
		'how_to_buy',
		'what_is_a_txid',
		'block_explorer',
		'how_morphit_protects_me'
	],
	what_is_hive: [
		'privacy_practices',
		'how_to_buy',
		'what_is_a_txid',
		'block_explorer',
		'what_is_blurt'
	],
	what_is_steem: [
		'privacy_practices',
		'how_to_buy',
		'what_is_a_txid',
		'block_explorer',
		'what_is_blurt'
	],
	what_is_bts: [
		'privacy_practices',
		'how_to_buy',
		'what_is_a_txid',
		'block_explorer',
		'what_is_blurt'
	],
	what_is_barter: ['how_to_buy', 'fees', 'how_morphit_protects_me', 'what_is_morphit'],
	// BCH/LTC/DASH FAQ_RELATED parity
	what_is_bch: [
		'privacy_practices',
		'how_to_buy',
		'fees',
		'how_morphit_protects_me',
		'what_is_blurt'
	],
	what_is_ltc: [
		'privacy_practices',
		'how_to_buy',
		'fees',
		'how_morphit_protects_me',
		'what_is_blurt'
	],
	what_is_dash: [
		'privacy_practices',
		'how_to_buy',
		'fees',
		'how_morphit_protects_me',
		'what_is_blurt'
	],
	arbitrage_morphit_vs_exchanges: [
		'market_making',
		'fees',
		'trade_size_limits',
		'how_to_buy',
		'how_to_sell'
	],
	market_making: [
		'arbitrage_morphit_vs_exchanges',
		'fees',
		'public_api',
		'rss_feeds',
		'wallet_developer_api'
	],

	// backfill: every FAQ key now has a related cluster, so no
	// expanded article is a dead end ("keep people reading"). These are the
	// 18 keys that previously had no FAQ_RELATED entry. Targets chosen for
	// topical adjacency; cross-links are bidirectional where natural.
	video_tutorial: ['how_to_trade_walkthrough', 'what_is_morphit', 'how_to_buy'],
	signup_requirements: ['signup_stuck', 'kyc_requirement', 'welcome_bonus'],
	supported_fiat_currencies: ['supported_countries', 'how_to_buy', 'kyc_requirement'],
	morphit_mirrors: ['help_make_unstoppable', 'run_your_own', 'who_runs_it'],
	iphone_install: ['android_sideload', 'mobile_desktop', 'offline_caching'],
	android_sideload: ['iphone_install', 'mobile_desktop', 'offline_caching'],
	how_to_stake_blurt: ['blurt_benefits', 'what_is_mana', 'what_is_blurt'],
	totp_2fa_what_is_it: [
		'totp_2fa_lost_authenticator',
		'totp_2fa_why_not_google_authenticator',
		'how_morphit_protects_me'
	],
	totp_2fa_lost_authenticator: [
		'totp_2fa_what_is_it',
		'totp_2fa_why_not_google_authenticator',
		'lost_keys'
	],
	totp_2fa_why_not_google_authenticator: ['totp_2fa_what_is_it', 'totp_2fa_lost_authenticator'],
	what_is_a_txid: ['xmr_txid', 'block_explorer', 'why_fresh_addresses'],
	xmr_txid: ['what_is_a_txid', 'xmr_tx_proof', 'block_explorer', 'privacy_coins_onchain'],
	block_explorer: ['what_is_a_txid', 'xmr_txid', 'xmr_tx_proof', 'public_api'],
	taxes: ['data_collection', 'arbitrage_morphit_vs_exchanges', 'public_api'],
	no_js: ['no_js_limits', 'offline_caching', 'rss_feeds'],
	no_js_limits: ['no_js', 'offline_caching', 'rss_feeds'],
	offline_caching: ['no_js', 'mobile_desktop', 'no_js_limits'],
	node_technical_skills: ['how_to_run_node', 'node_minimum_requirements', 'node_hosting_costs'],
	node_hosting_costs: ['node_minimum_requirements', 'how_to_run_node', 'how_operators_earn']
};

export interface FaqEntry {
	key: FaqKey;
	question: string;
	answer: string;
	/** Related entry keys, for cross-navigation. Empty when there are
	 *  none. Populated by `buildEntries` from `FAQ_RELATED`. */
	related: readonly FaqKey[];
}

export interface FaqHit {
	entry: FaqEntry;
	score: number; // 0–1, higher is better
}

/** Strip accents/diacritics and lowercase. */
function normalize(s: string): string {
	return s
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase();
}

/** Tokenize a string into word chunks (also preserves CJK characters). */
function tokenize(s: string): string[] {
	const n = normalize(s);
	// Latin words + single CJK characters (CJK treats each glyph as a token).
	return n.match(/[\p{L}\p{N}]+|[\u4e00-\u9fff]/gu) ?? [];
}

/** Double-quote characters that wrap an EXACT-phrase query: straight ("),
 *  curly (“ ” „ ‟), and fullwidth (＂, common on CJK keyboards). */
const DQUOTE = new Set(['"', '\u201c', '\u201d', '\u201e', '\u201f', '\uff02']);

/** If `query` is wrapped in a matching pair of double-quote characters,
 *  return the inner phrase (trimmed) so the caller can do an EXACT substring
 *  match instead of tokenized/fuzzy scoring; otherwise return null. An empty
 *  pair ("") yields '' — the caller treats that as "no phrase → no results".
 *  See searchEntries for the exact-match path. */
function parseQuotedPhrase(query: string): string | null {
	const q = query.trim();
	if (q.length >= 2 && DQUOTE.has(q[0]!) && DQUOTE.has(q[q.length - 1]!)) {
		return q.slice(1, -1).trim();
	}
	return null;
}

// ─── English stopwords + synonyms ─────────────────────────────────
//
// Deliberately small lists. Big stopword lists (like NLTK's 179
// words) over-strip queries — e.g. "is it safe" becomes just
// "safe", which then matches too many entries. The list here covers
// only the words that would otherwise dominate (because they appear
// in many question-leading positions: "how do i...", "what is...",
// "can i..."). Query-side only — never strip tokens from the index.

const STOPWORDS_EN = new Set([
	'a',
	'an',
	'the',
	'is',
	'are',
	'was',
	'were',
	'be',
	'been',
	'being',
	'do',
	'does',
	'did',
	'can',
	'could',
	'will',
	'would',
	'should',
	'how',
	'what',
	'why',
	'where',
	'when',
	'who',
	'i',
	'you',
	'we',
	'they',
	'it',
	'my',
	'your',
	'to',
	'of',
	'in',
	'on',
	'for',
	'with',
	'and',
	'or',
	// "notify me by email", "when I am away": no answer needs these to
	// match, and an answer that happens not to say "by" was dropped.
	'by',
	'me',
	'am',
	'at'
]);

/**
 * Synonym expansion map. User-side words → additional tokens to
 * search for. Applied to query tokens; not to index tokens (which
 * would pollute the rarity calculation).
 *
 * Source: the kinds of phrasing real support questions use instead
 * of our FAQ's canonical vocabulary. Kept short; grow it only when
 * real confusion shows up.
 */
const SYNONYMS_EN: Record<string, readonly string[]> = {
	// v1.7.5 — route IP/leak/exposure questions to the ONE article
	// that discloses the boot-time direct-to-node release check. These are the
	// words a worried user actually types, none of which appear in a phrase like
	// "signed release record": they either fear a leak, or they opened the Network
	// tab, saw a single request to a Blurt node, and searched for what it was.
	ip: ['leak', 'address', 'rpc', 'node', 'anonymity', 'tor', 'vpn'],
	leak: ['ip', 'address', 'expose', 'reveal', 'anonymity', 'privacy'],
	leaks: ['ip', 'address', 'expose', 'reveal', 'anonymity', 'privacy'],
	leaked: ['ip', 'address', 'expose', 'reveal', 'anonymity', 'privacy'],
	leaking: ['ip', 'address', 'expose', 'reveal', 'anonymity', 'privacy'],
	expose: ['ip', 'leak', 'reveal', 'privacy'],
	exposed: ['ip', 'leak', 'reveal', 'privacy'],
	exposure: ['ip', 'leak', 'reveal', 'privacy'],
	reveal: ['ip', 'leak', 'expose', 'privacy'],
	reveals: ['ip', 'leak', 'expose', 'privacy'],
	rpc: ['ip', 'node', 'leak', 'blurt'],
	nodes: ['ip', 'rpc', 'node', 'leak'],
	deanonymize: ['ip', 'privacy', 'anonymity', 'leak'],
	// The Network tab is how a suspicious user finds this on their own: the page
	// invites them to look, and the one non-Morphit request is what they'll ask
	// about. Make that search land on the article that explains it.
	network: ['ip', 'rpc', 'node', 'leak'],
	devtools: ['ip', 'rpc', 'node', 'network'],
	// Safety/security
	safety: ['security', 'safe', 'attack'],
	secure: ['security', 'safe'],
	hacked: ['security', 'attack'],
	scam: ['security', 'safe', 'arbitration'],
	scammer: ['security', 'safe', 'scam', 'protect'],
	scammers: ['security', 'safe', 'scam', 'protect'],
	// ADR-0055: the words people use for one person running many accounts
	// ("sock puppets", "sybil") never appear in the plain-words article.
	sock: ['fake', 'accounts', 'reputation'],
	puppet: ['fake', 'accounts', 'reputation'],
	puppets: ['fake', 'accounts', 'reputation'],
	sybil: ['fake', 'accounts', 'reputation'],
	multiple: ['many', 'fake'],
	alt: ['fake', 'many'],
	alts: ['fake', 'many', 'accounts'],
	boost: ['reputation', 'fake'],
	farm: ['fake', 'reputation'],
	farming: ['fake', 'reputation'],
	fraud: ['security', 'scam', 'protect'],
	phishing: ['security', 'scam', 'protect'],
	phish: ['security', 'scam', 'protect'],
	steal: ['security', 'scam', 'protect'],
	stolen: ['security', 'scam', 'protect'],
	protect: ['security', 'safe', 'protection'],
	protection: ['security', 'safe', 'protect'],
	defenses: ['security', 'protect', 'protection'],
	defense: ['security', 'protect', 'protection'],
	// "Is my money safe?" — on a non-custodial exchange this is the
	// custody/safety question, not the fiat-currency list. money≈funds,
	// which is_it_safe uses ("platforms that hold your funds"). Needed
	// after the verbatim FAQ pass dropped the word "money" from
	// what_is_morphit, shifting term rarity toward supported_fiat.
	money: ['funds', 'safe'],
	// Security engineering process — surfacing the new
	// `security_engineering_rigor` entry on rigor-flavored queries
	// Code review / audit
	audit: ['security', 'rigor', 'review'],
	audits: ['security', 'rigor', 'review'],
	rigor: ['security', 'audit', 'review'],
	review: ['audit', 'security', 'feedback', 'rating'],
	reviewed: ['audit', 'security'],
	pentest: ['security', 'audit'],
	pentested: ['security', 'audit'],
	threat: ['security', 'audit'],
	'red-team': ['security', 'audit'],
	stride: ['security', 'audit'],
	methodology: ['rigor', 'audit', 'security'],
	thorough: ['rigor', 'audit'],
	// Identity / privacy
	kyc: ['identity', 'verification'],
	// v1.7.5 — extended toward the IP/RPC disclosure article.
	anonymous: ['privacy', 'anonymity', 'ip', 'tor', 'vpn'],
	identity: ['kyc', 'verification'],
	// Pricing
	price: ['fee', 'fees', 'cost'],
	cost: ['fee', 'fees', 'pricing'],
	pricing: ['fee', 'fees'],
	cheap: ['fee', 'discount'],
	free: ['waived', 'waiver'],
	discount: ['waived', 'welcome'],
	// Acquiring BLURT (Q11 follow-up): users typically search for
	// "where to buy" / "exchange" rather than the FAQ's canonical
	// phrasing.  Map all these to terms that appear in
	// `where_to_buy_blurt`.  Morphit's own orderbook is the
	// recommended path, so the synonym set leans toward orderbook
	// discovery.
	acquire: ['buy', 'purchase', 'get'],
	purchase: ['buy', 'acquire'],
	exchange: ['cex', 'orderbook'],
	cex: ['exchange', 'orderbook'],
	swap: ['exchange', 'trade'],
	// Operators
	operator: ['node', 'instance', 'run'],
	// v1.7.5 — 'node' now also reaches the IP/RPC article: a user who
	// opens the Network tab and spots one Blurt request searches this word.
	node: ['operator', 'instance', 'ip', 'rpc', 'leak'],
	instance: ['node', 'operator'],
	server: ['node', 'operator', 'run'],
	host: ['node', 'operator', 'run'],
	// Chat
	message: ['chat', 'messaging'],
	messaging: ['chat'],
	encrypted: ['e2ee', 'chat', 'privacy'],
	encryption: ['chat', 'e2ee'],
	signal: ['chat', 'forward', 'messenger'],
	matrix: ['chat', 'messenger'],
	element: ['chat', 'matrix', 'messenger'],
	session: ['chat', 'messenger'],
	keybase: ['chat', 'messenger'],
	pfs: ['forward', 'secrecy', 'chat'],
	forward: ['secrecy', 'pfs', 'chat'],
	secrecy: ['forward', 'pfs', 'chat'],
	// Chat anti-spam + inbox UX
	spam: ['unsolicited', 'stranger', 'spammer', 'flood'],
	spammer: ['spam', 'unsolicited', 'stranger'],
	spammers: ['spam', 'unsolicited', 'stranger'],
	stranger: ['spam', 'unsolicited', 'first-contact'],
	strangers: ['spam', 'unsolicited', 'first-contact'],
	harass: ['spam', 'block', 'unsolicited'],
	harassment: ['spam', 'block', 'unsolicited'],
	pester: ['spam', 'block', 'unsolicited'],
	solicit: ['spam', 'unsolicited', 'stranger'],
	soliciting: ['spam', 'unsolicited', 'stranger'],
	flood: ['spam', 'unsolicited', 'rate'],
	mute: ['block', 'hide', 'dismiss', 'ignore'],
	muting: ['block', 'hide', 'dismiss', 'ignore'],
	unmute: ['unblock', 'unhide', 'restore'],
	ignore: ['block', 'hide', 'mute'],
	block: ['mute', 'hide', 'dismiss', 'ignore'],
	blocking: ['mute', 'hide', 'dismiss'],
	unblock: ['unmute', 'unhide', 'restore'],
	unblocking: ['unmute', 'unhide'],
	dismiss: ['hide', 'block', 'mute'],
	inbox: ['chat', 'messages', 'notifications', 'requests'],
	notifications: ['inbox', 'chat', 'messages', 'alerts'],
	notification: ['inbox', 'chat', 'messages', 'alerts'],
	alerts: ['notifications', 'inbox'],
	// "notify me by email", "tell me on Telegram when someone writes" — words
	// no answer uses, so without these every such question found nothing.
	// "away", "offline" and "notifications" are whole words of the two answers
	// about being told (the notifications overview and offline notifications)
	// and of few others. "note" was too common ("a short note about using it"
	// on profiles): "how do i get notified" and "someone writes to me" landed
	// on the iPhone and profile answers. ("writes" found the overview only
	// through its pointer to the offline notifications answer, which search
	// no longer reads: see stripCrossRefs.)
	notify: ['notifications', 'notification', 'away', 'alerts', 'offline'],
	notified: ['notifications', 'notification', 'away', 'alerts', 'offline'],
	writes: ['wrote', 'message', 'messages', 'away', 'notifications', 'offline'],
	requests: ['inbox', 'stranger', 'first-contact'],
	tabs: ['inbox', 'messages', 'requests'],
	// Crypto assets
	btc: ['bitcoin'],
	// "how do I buy X" / "how do I sell X" should route to the
	// canonical how-to entries, not to the most-common-token-match
	// (which is often "what is X" since both contain the asset
	// name).  "how do I buy bitcoin" was hitting
	// `what_is_bch` because "bitcoin" alone is high-weight.
	buy: ['how_to_buy', 'purchase', 'walkthrough'],
	buying: ['how_to_buy', 'purchase', 'walkthrough'],
	sell: ['how_to_sell', 'walkthrough'],
	selling: ['how_to_sell', 'walkthrough'],
	bitcoin: ['btc'],
	xmr: ['monero'],
	monero: ['xmr'],
	// Feedback / reputation
	rating: ['feedback', 'review'],
	// `review` already declared above with audit-related synonyms;
	// merge the feedback-related synonyms in by removing the
	// duplicate here.  The audit-related entry above wins; if a
	// user types "review" they get audit results, and entries that
	// list "rating" or "feedback" as synonyms still surface for
	// users searching feedback-flavored terms.
	reputation: ['feedback', 'rating'],
	// Losses / recovery
	lost: ['recover', 'recovery', 'loss'],
	recovery: ['lost', 'loss'],
	backup: ['recover', 'recovery', 'lost'],
	forgotten: ['lost', 'recovery'],
	// Common newcomer vocabulary
	account: ['signup', 'register', 'onboarding'],
	register: ['signup', 'account', 'onboarding'],
	signup: ['register', 'account', 'onboarding'],
	// Ecosystem
	uncensored: ['censorship', 'resistance'],
	tor: ['privacy', 'anonymity'],
	// RSS / syndication — covers the common variations of the
	// "how do I subscribe to updates" question.
	rss: ['feed', 'subscribe', 'follow', 'atom'],
	feed: ['rss', 'subscribe', 'follow'],
	feeds: ['rss', 'subscribe', 'follow'],
	atom: ['rss', 'feed', 'subscribe'],
	subscribe: ['rss', 'feed', 'follow'],
	subscription: ['rss', 'feed', 'follow'],
	subscribing: ['rss', 'feed', 'follow'],
	syndication: ['rss', 'feed'],
	// Chat-key-changed safeguard (Option 5 / S2).  Users hitting
	// the four "We couldn't safely send" cases search with a
	// variety of phrasings; route all of them to the explainer.
	tampered: ['key', 'security', 'compromised'],
	rotated: ['key', 'rotation', 'changed'],
	rotation: ['key', 'rotated', 'changed'],
	mitm: ['security', 'compromised', 'attack'],
	// Order-placement audit findings: route various phrasings of
	// "my order isn't showing up" / "the fee was rejected" to
	// the order_fee_rejected explainer.
	underpaid: ['fee', 'rejected', 'order'],
	reused: ['fee', 'rejected', 'order'],
	rejected: ['fee', 'order', 'underpaid'],
	// Signup audit findings: route signup-stuck phrasings to
	// the signup_stuck explainer.
	'rate-limited': ['signup', 'stuck', 'register'],
	captcha: ['altcha', 'signup', 'verify'],
	altcha: ['captcha', 'signup', 'verify'],
	invite: ['signup', 'register', 'token'],
	stuck: ['signup', 'register', 'error'],
	// Reputation/feedback audit (R15): route phrasings of
	// "why does this review show greyed out" to the
	// feedback_suppressed explainer.
	suppressed: ['feedback', 'review', 'rating'],
	flagged: ['feedback', 'review', 'related'],
	greyed: ['feedback', 'review', 'suppressed'],
	related: ['feedback', 'review', 'flagged'],
	// Anti-spam audit: block-privacy synonyms.  `harass` and
	// `stranger` already route via the chat_anti_spam cluster
	// (lines 540/542); these are the genuinely-new keys.
	blocked: ['block', 'privacy', 'spam'],
	stalker: ['block', 'privacy', 'spam'],
	// ─── Getting-started cluster (grandma walkthrough H-2).
	// Without these, "how do I start" / "how do I begin" /
	// "first time" route to unrelated entries (`order_editing`,
	// `profile_pages`, etc.) instead of the actual walkthrough.
	// Map all common grandma-phrasings to the canonical tokens
	// from `how_to_trade_walkthrough`, `signup_requirements`,
	// `how_to_buy`, and `how_to_sell`.
	start: ['walkthrough', 'signup', 'begin', 'trade', 'first'],
	starting: ['walkthrough', 'signup', 'begin', 'trade'],
	started: ['walkthrough', 'signup', 'begin', 'trade'],
	getting: ['walkthrough', 'signup', 'begin', 'start'],
	begin: ['walkthrough', 'signup', 'start', 'trade'],
	beginning: ['walkthrough', 'signup', 'start'],
	beginner: ['walkthrough', 'signup', 'new'],
	newbie: ['walkthrough', 'signup', 'new', 'beginner'],
	newcomer: ['walkthrough', 'signup', 'new', 'beginner'],
	first: ['walkthrough', 'signup', 'start'],
	'getting-started': ['walkthrough', 'signup', 'start'],
	howto: ['walkthrough', 'trade', 'buy', 'sell'],
	tutorial: ['walkthrough', 'video', 'guide'],
	guide: ['walkthrough', 'tutorial'],
	step: ['walkthrough', 'guide'],
	// ─── "What is this" cluster (grandma walkthrough H-2).
	// A bare "this" tokenizes to nothing after stopwords, so
	// "what is this" used to return random high-IDF hits.
	// Anchor the search at the `what_is_morphit` entry by
	// expanding generic deictic queries to "morphit".
	this: ['morphit'],
	thing: ['morphit'],
	site: ['morphit', 'instance', 'website'],
	app: ['morphit', 'install', 'download'],
	platform: ['morphit'],
	service: ['morphit'],
	product: ['morphit'],
	website: ['morphit', 'site', 'instance']
};

/** Whether we apply English synonyms/stopwords for a given locale.
 *  Only latin-letter locales where the English word might match the
 *  English-dominant index content (brand terms, technical acronyms). */
function shouldApplyEnglishAids(rawQuery: string): boolean {
	// Heuristic: if the query contains mostly ASCII latin letters,
	// apply. This catches en/es/fr/de/it/pl (all latin-script) users
	// who type English-flavored terms like "kyc" or "fees", while
	// skipping ru/fa/zh/zh-HK where our English aids would never
	// apply anyway.
	const latinRatio = (rawQuery.match(/[a-zA-Z]/g) ?? []).length / Math.max(1, rawQuery.length);
	return latinRatio > 0.5;
}

/** Expand query tokens with synonyms. Skips tokens that aren't in
 *  the synonym map (so most tokens pass through unchanged). */
function expandWithSynonyms(tokens: readonly string[]): string[] {
	const out: string[] = [];
	for (const t of tokens) {
		out.push(t);
		const syns = SYNONYMS_EN[t];
		if (syns) out.push(...syns);
	}
	return out;
}

/** Words that, alone (after stopwords), ask "what is this site?". */
const SITE_DEICTIC = new Set([
	'this',
	'thing',
	'site',
	'app',
	'platform',
	'service',
	'product',
	'website',
	'morphit',
	'about'
]);

/** True when an English-aided query only asks what this site is ("what is
 *  this", "what is this site", "what's this app"). Every FAQ question names
 *  the site, so token scores cannot single out the introduction: the search
 *  anchors such a query at `what_is_morphit` explicitly. A query that names a
 *  branded site reaches here as "morphit" (unbrandQuery), and only the WHOLE
 *  name does: on "Bitcoin Barter", "what is barter" asks about barter. */
function asksWhatThisSiteIs(rawQuery: string): boolean {
	if (!shouldApplyEnglishAids(rawQuery)) return false;
	// "what's" tokenizes to "what" + "s": single letters carry no meaning.
	const all = tokenize(rawQuery).filter((t) => t.length > 1);
	const terms = filterStopwords(all);
	if (terms.length === 0 || terms.length >= all.length) return false;
	// It must point at the site ("this", or its name): "where is the app" asks
	// for the app, not what the site is.
	return (
		terms.every((t) => SITE_DEICTIC.has(t)) && terms.some((t) => t === 'this' || t === 'morphit')
	);
}

/** Letters of scripts written without spaces between words: there a name has
 *  no word edge to check. */
const UNSPACED =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const WORDISH = /[\p{L}\p{N}\p{M}]/u;
/** True when `a` and `b` would run together into one word. */
function joins(a: string | undefined, b: string | undefined): boolean {
	return (
		a !== undefined &&
		b !== undefined &&
		WORDISH.test(a) &&
		WORDISH.test(b) &&
		!UNSPACED.test(a) &&
		!UNSPACED.test(b)
	);
}

/** `text` with every WHOLE occurrence of `name` (not part of a longer word:
 *  "Bit" is not in "Bitcoin", "Trade" not in "Trader") replaced by `by`. */
function replaceWholeName(text: string, name: string, by: string): string {
	if (name === '') return text;
	let out = '';
	let from = 0;
	for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
		if (at < from) continue;
		const end = at + name.length;
		if (joins(text[at - 1], name[0]) || joins(name[name.length - 1], text[end])) continue;
		out += text.slice(from, at) + by;
		from = end;
		at = end - 1;
	}
	return out + text.slice(from);
}

/** Whether search reads this brand as "Morphit": not for the default name,
 *  and not for a name that starts or ends in a script without spaces (there a
 *  brand such as 交易所 is also an everyday word inside other words). */
function unbrandable(brandName: string | undefined): brandName is string {
	if (brandName === undefined) return false;
	const n = normalize(brandName).trim();
	if (n === '' || n === 'morphit') return false;
	const chars = [...n];
	return !UNSPACED.test(chars[0]!) && !UNSPACED.test(chars[chars.length - 1]!);
}

/** An entry with every mention of the site's brand read as "Morphit" (the
 *  compound form "Vigilante-Trading-…" too), for scoring only. */
function unbrandEntry(entry: FaqEntry, brandName: string): FaqEntry {
	const forms = [brandName, brandName.replace(/\s+/g, '-')];
	const un = (s: string): string =>
		forms.reduce((acc, f) => replaceWholeName(acc, f, 'Morphit'), s);
	return { ...entry, question: un(entry.question), answer: un(entry.answer) };
}

const unbrandedCache = new WeakMap<readonly FaqEntry[], { brand: string; entries: FaqEntry[] }>();
/** unbrandEntry over a whole entry list, kept while the list and brand stay
 *  the same (so the IDF table, cached per list, is not rebuilt per keystroke). */
function unbrandEntries(entries: FaqEntry[], brandName: string): FaqEntry[] {
	const hit = unbrandedCache.get(entries);
	if (hit !== undefined && hit.brand === brandName) return hit.entries;
	const out = entries.map((e) => unbrandEntry(e, brandName));
	unbrandedCache.set(entries, { brand: brandName, entries: out });
	return out;
}

/** The query with the site's name, where it names it whole, read as
 *  "morphit" in place (word order and punctuation kept). */
function unbrandQuery(query: string, brandName: string): string {
	// A brand's apostrophe is stored as ’ (sanitizeBrandName); visitors type '.
	const fold = (s: string): string =>
		normalize(s)
			.replace(/[\u2018\u2019\u02bc]/g, "'")
			.replace(/\s+/g, ' ');
	const q = fold(query);
	const b = fold(brandName).trim();
	const out = [b, b.replace(/ /g, '-')].reduce((acc, f) => replaceWholeName(acc, f, 'morphit'), q);
	return out === q ? query : out;
}

// ─── Cross-references ─────────────────────────────────────────────
//
// An answer points at another entry by quoting its question: See "How do
// offline notifications work…?". Those words are the OTHER entry's subject;
// indexed here they made the pointer outrank the entry it points at. Search
// reads every answer without them (the page still shows them). Only a quoted
// text that IS one of the FAQ's questions goes — a quoted button label or
// error message ("Registration is paused") is what she would search for.

/** Marks that open / close a quotation in the languages the FAQ is written
 *  in: "…", '…', “…”, ‘…’, „…“ and „…”, ‚…‘, «…» (« … » in French), ‹…›,
 *  「…」, 『…』, ＂…＂. */
const QUOTE_OPEN = new Set(['"', "'", '“', '‘', '„', '‚', '«', '‹', '「', '『', '＂']);
const QUOTE_CLOSE = new Set(['"', "'", '”', '’', '“', '‘', '»', '›', '」', '』', '＂']);
const SPACE = /\s/u;

/** `text` with every quotation of one of `questions` taken out. */
function stripCrossRefs(text: string, questions: readonly string[]): string {
	let out = text;
	for (const q of questions) {
		let at = out.indexOf(q);
		while (at !== -1) {
			let open = at - 1;
			while (open >= 0 && SPACE.test(out[open]!)) open--;
			let close = at + q.length;
			while (close < out.length && SPACE.test(out[close]!)) close++;
			if (open >= 0 && QUOTE_OPEN.has(out[open]!) && QUOTE_CLOSE.has(out[close] ?? '')) {
				out = `${out.slice(0, open)} ${out.slice(close + 1)}`;
				at = out.indexOf(q, open + 1);
			} else at = out.indexOf(q, at + 1);
		}
	}
	return out;
}

const indexedCache = new WeakMap<readonly FaqEntry[], FaqEntry[]>();
/** The entries as search reads them: answers without their quoted
 *  cross-references (kept per list, like the IDF table). */
function indexedEntries(entries: FaqEntry[]): FaqEntry[] {
	const hit = indexedCache.get(entries);
	if (hit !== undefined) return hit;
	const questions = [...new Set(entries.map((e) => e.question.trim()))].filter((q) => q !== '');
	const out = entries.map((e) => ({ ...e, answer: stripCrossRefs(e.answer, questions) }));
	indexedCache.set(entries, out);
	return out;
}

/** "How do I know if …", "how will I know whether …": five words that only
 *  frame the question. Counted as words, "know" and "if" made "how do I know
 *  if someone writes to me" an answer about blocking ("If I block someone,
 *  will they know?") — "will they know if I block them" keeps them. */
const KNOW_IF_LEAD =
	/^how (?:do|does|did|can|could|will|would|should) (?:i|we|you|she|he|they) know (?:if|whether) /;

/** Filter query tokens by stripping stopwords. If removing stopwords
 *  would leave nothing, keep everything — the user's intent is
 *  probably just those words. */
function filterStopwords(tokens: readonly string[]): string[] {
	const rest = KNOW_IF_LEAD.test(`${tokens.join(' ')} `) ? tokens.slice(5) : tokens;
	const filtered = rest.filter((t) => !STOPWORDS_EN.has(t));
	return filtered.length > 0 ? filtered : [...tokens];
}

// ─── IDF weighting ─────────────────────────────────────────────────
//
// Count how many FAQ entries contain each token. A token that appears
// in all entries (common brand/domain terms) scores ~0; a token that
// appears in only one entry (very specific) scores ~1. Computed once
// per entry set, memoized by entry-set identity so locale swaps don't
// spend work.

interface TokenStats {
	/** entry count for this token */
	df: number;
	/** inverse document frequency, 0..1 */
	idf: number;
}

const idfCache = new WeakMap<readonly FaqEntry[], Map<string, TokenStats>>();

function computeIdf(entries: readonly FaqEntry[]): Map<string, TokenStats> {
	const cached = idfCache.get(entries);
	if (cached) return cached;

	const dfMap = new Map<string, number>();
	const n = entries.length;
	for (const entry of entries) {
		const seen = new Set<string>();
		for (const tok of tokenize(entry.question)) seen.add(tok);
		for (const tok of tokenize(entry.answer)) seen.add(tok);
		for (const tok of seen) dfMap.set(tok, (dfMap.get(tok) ?? 0) + 1);
	}

	const stats = new Map<string, TokenStats>();
	for (const [tok, df] of dfMap) {
		// Classical smoothed IDF: ln((n+1) / (df+1)) + 1, normalized by
		// the theoretical max of ln((n+1)/1). Gives 0..1 where tokens
		// in every entry are ~0 and tokens in one entry are ~1.
		const raw = Math.log((n + 1) / (df + 1));
		const max = Math.log(n + 1);
		stats.set(tok, { df, idf: raw / max });
	}
	idfCache.set(entries, stats);
	return stats;
}

/** Build the entry list for the current locale. */
export function buildEntries(t: (key: string) => string): FaqEntry[] {
	return FAQ_KEYS.map((key) => ({
		key,
		question: t(`faq.entries.${key}.q`),
		answer: t(`faq.entries.${key}.a`),
		related: FAQ_RELATED[key] ?? []
	}));
}

/**
 * Score an entry against a query. Formula:
 *   +3.0  full query substring in question
 *   +2.0  full query substring in answer
 *   +0.5  question starts with the query
 *   per query token:
 *     +1.0 * (1 + idf)   matched in question
 *     +0.5 * (1 + idf)   matched in answer
 *
 * The IDF multiplier shifts weight toward rare, specific terms.
 * Exact-phrase and prefix bonuses are unchanged from the v1 scorer
 * — those are strong signals of user intent that shouldn't be
 * reweighted by token frequency.
 *
 * The second argument is rawQuery for backward compatibility; the
 * optional third argument carries the precomputed IDF table. When
 * called directly (without the table), we compute a one-entry
 * "table" where every token has idf=1 — so scoring a single entry
 * in isolation still works, just without rare-token weighting.
 */
export function scoreEntry(
	entry: FaqEntry,
	rawQuery: string,
	idf?: ReadonlyMap<string, TokenStats>
): number {
	if (!rawQuery.trim()) return 0;
	const q = normalize(rawQuery.trim());
	const nq = normalize(entry.question);
	const na = normalize(entry.answer);

	let score = 0;
	if (nq.includes(q)) score += 3;
	if (na.includes(q)) score += 2;
	if (nq.startsWith(q)) score += 0.5;

	let qTokens = tokenize(rawQuery);
	if (shouldApplyEnglishAids(rawQuery)) {
		qTokens = filterStopwords(qTokens);
		qTokens = expandWithSynonyms(qTokens);
	}

	const nqTokens = new Set(tokenize(entry.question));
	const naTokens = new Set(tokenize(entry.answer));
	const seen = new Set<string>();

	for (const token of qTokens) {
		// Dedupe within the query — if "free" was synonym-expanded
		// into the query twice, don't double-score.
		if (seen.has(token)) continue;
		seen.add(token);

		const tokIdf = idf?.get(token)?.idf ?? 0.5;
		const weight = 1 + tokIdf; // 1.0..2.0
		if (nqTokens.has(token)) score += 1 * weight;
		else if (naTokens.has(token)) score += 0.5 * weight;
	}

	// Length normalization. A very long answer is more likely to
	// contain any given word by coincidence, which lets catch-all
	// entries (comparisons, how-things-work pages) dominate queries
	// they're not actually the best answer to. Penalty is log-scaled
	// against a reference length of ~900 chars (median entry size);
	// entries at that size are unaffected, shorter entries get a
	// modest bonus, longer entries get a modest penalty.
	//
	// The cap of ±0.85 prevents the penalty from ever going below
	// zero for reasonable inputs and stops it from obliterating
	// genuinely-relevant long entries.
	const LENGTH_REFERENCE = 900;
	const lengthRatio = Math.max(1, entry.answer.length) / LENGTH_REFERENCE;
	const lengthPenalty = Math.max(0.25, Math.min(1.6, 1 / Math.sqrt(lengthRatio)));
	score *= lengthPenalty;

	return score;
}

/** AND semantics for a multi-word query. Space-separated terms are an
 *  AND: "hive engine" must match entries containing BOTH "hive" AND "engine"
 *  (each term, OR one of its synonyms, present in the question or answer), not
 *  entries that merely match one term with a high TF-IDF score. Single-term (or
 *  all-stopword) queries are unaffected — there is nothing to AND. Applied ONLY
 *  to the fuzzy path; the quoted-phrase path is already an exact substring. */
function entryMatchesAllTerms(entry: FaqEntry, rawQuery: string): boolean {
	let terms = tokenize(rawQuery);
	if (shouldApplyEnglishAids(rawQuery)) terms = filterStopwords(terms);
	if (terms.length <= 1) return true;
	const text = normalize(entry.question) + ' ' + normalize(entry.answer);
	return terms.every((term) => {
		const variants = shouldApplyEnglishAids(rawQuery) ? expandWithSynonyms([term]) : [term];
		return variants.some((v) => text.includes(v));
	});
}

export function searchEntries(
	entries: FaqEntry[],
	query: string,
	limit = 10,
	/** This site's brand name (the FAQ text names the site with it). */
	brandName?: string
): FaqHit[] {
	if (!query.trim()) {
		return entries.map((entry) => ({ entry, score: 0 }));
	}

	// Quoted EXACT-phrase search: when the user wraps the query in double
	// quotes — e.g. "post-launch" — match ONLY entries whose question or
	// answer literally contains that phrase as a substring, with no
	// tokenization, synonym expansion, or fuzzy scoring. Case- and
	// diacritic-insensitive (via normalize()), but punctuation and hyphens
	// are preserved, so "post-launch" returns just the one or two entries
	// that contain that exact string — a precise way to pinpoint a term.
	const indexed = indexedEntries(entries);
	const phrase = parseQuotedPhrase(query);
	if (phrase !== null) {
		if (!phrase) return []; // empty quotes ("") → no phrase → no results
		const needle = normalize(phrase);
		return indexed
			.flatMap((entry, i) =>
				normalize(entry.question).includes(needle) || normalize(entry.answer).includes(needle)
					? [entries[i]!]
					: []
			)
			.slice(0, limit)
			.map((entry) => ({ entry, score: 1 }));
	}

	// The FAQ names this site with its brand. Scoring reads every brand
	// mention as "Morphit" again: a brand made of everyday words ("Escrow
	// Shop") would otherwise make every answer that names the site match
	// "escrow" and bury the answers about escrow. A query that names the
	// site (its whole name, in place) reads "morphit" instead.
	const branded = unbrandable(brandName);
	const scored = branded ? unbrandEntries(indexed, brandName) : indexed;
	const q = branded ? unbrandQuery(query, brandName) : query;
	const idf = computeIdf(scored);
	const intro = asksWhatThisSiteIs(q);

	const hits = scored
		.map((entry, i) => ({
			entry: entries[i]!,
			scoredEntry: entry,
			score: scoreEntry(entry, q, idf) + (intro && entry.key === 'what_is_morphit' ? 10 : 0)
		}))
		// The introduction answers "what is this platform about" even though it
		// does not contain every word of the question.
		.filter(
			(h) =>
				h.score > 0 &&
				((intro && h.entry.key === 'what_is_morphit') || entryMatchesAllTerms(h.scoredEntry, q))
		);

	hits.sort((a, b) => b.score - a.score);

	// Normalize to 0–1 scale for display.
	const max = hits[0]?.score ?? 1;
	return hits.slice(0, limit).map((h) => ({ entry: h.entry, score: h.score / max }));
}

/**
 * Reactive FAQ entries — rebuilds when the active locale changes, without
 * any network fetch (translations are already loaded by svelte-i18n).
 */
export const faqEntries: Readable<FaqEntry[]> = derived(
	[_, locale],
	([$t, $locale]: [(key: string) => string, string | null | undefined]) => {
		// Touch $locale so the derivation re-runs on language switch.
		void $locale;
		return buildEntries((key) => $t(key));
	}
);
