/**
 * Site commands and boot presentation loaded into the Rush shell.
 *
 * Rush owns parsing, expansion, state, and evaluation. This module only turns
 * portfolio content into Rush function definitions and prerenderable VT bytes.
 */

import { bold, boldFg, Color, CRLF, fg, lines, link, RESET } from './ansi';
import type { PreviousLogin } from './session';
import {
	about,
	BEAVER,
	BOBR_POST,
	COMMANDS,
	contactRows,
	fetchRows,
	helpEntries,
	host,
	now,
	posts,
	profile,
	projects,
	sayings,
	urls
} from './content';

/** Render the site prompt for a display path, e.g. `uzaaft@bobr:~$ `. */
export function prompt(cwd: string): string {
	return (
		boldFg(Color.Green, `${host.user}@${host.machine}`) +
		fg(Color.Dim, ':') +
		fg(Color.Blue, cwd) +
		fg(Color.Dim, '$ ')
	);
}

const pad = (text: string, width: number): string => text.padEnd(width, ' ');

/** Command the live terminal runs on a fresh load. */
export const BOOT_COMMAND = 'fastfetch';

const FASTFETCH_WIDE_COLUMNS = 60;

/** Keep the beaver beside the profile only when both columns fit. */
export function fastfetch(columns = 0): string {
	const labelWidth = Math.max(...fetchRows.map((row) => row.label.length)) + 2;
	const rows = [
		'',
		boldFg(Color.Yellow, profile.name),
		profile.role,
		'',
		...fetchRows.map((row) => fg(Color.Cyan, pad(row.label, labelWidth)) + row.value),
		'',
		[link(urls.github, 'github'), link(urls.linkedin, 'linkedin'), link(urls.email, 'email')]
			.map((text) => fg(Color.Blue, text)).join('   ')
	];
	if (columns < FASTFETCH_WIDE_COLUMNS) return lines(...rows);
	const artWidth = Math.max(...BEAVER.map((line) => line.length)) + 4;
	return lines(...rows.map((row, i) => fg(Color.Magenta, pad(BEAVER[i] ?? '', artWidth)) + row));
}

/**
 * The bytes a fresh visit writes: login banner, the boot command, its
 * output, the hint, and a prompt. Shared by the prerendered transcript and
 * the live VT so hydration paints the same grid the HTML already showed.
 */
export function bootOutput(previous: PreviousLogin | null, columns = 0): string {
	return (
		banner(previous) +
		prompt('~') +
		BOOT_COMMAND +
		CRLF +
		fastfetch(columns) +
		CRLF +
		hint() +
		prompt('~')
	);
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = [
	'Jan',
	'Feb',
	'Mar',
	'Apr',
	'May',
	'Jun',
	'Jul',
	'Aug',
	'Sep',
	'Oct',
	'Nov',
	'Dec'
] as const;

const two = (n: number): string => String(n).padStart(2, '0');

/**
 * `date`'s login format: `Fri Aug  8 09:12:44`, day space-padded to two
 * columns. Local time, matching what a real shell reports.
 */
export function formatLoginTime(at: Date): string {
	const day = String(at.getDate()).padStart(2, ' ');
	const time = `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
	return `${DAYS[at.getDay()]} ${MONTHS[at.getMonth()]} ${day} ${time}`;
}

/**
 * The boot banner, written before the first prompt.
 *
 * `previous` is this browser's last recorded visit, or null on a first visit —
 * the line is only printed when it is actually true.
 */
export function banner(previous: PreviousLogin | null): string {
	const login =
		previous === null
			? sayings.firstLogin
			: `Last login: ${formatLoginTime(previous.at)} on ${previous.tty}`;

	return lines(fg(Color.Dim, login));
}

export function hint(): string {
	return lines(sayings.hint, '');
}

function help(): string {
	return lines(
		bold('builtins'),
		...helpEntries.map(
			(entry) => fg(Color.Green, '  ' + pad(entry.usage, 12)) + fg(Color.Dim, entry.blurb)
		),
		''
	);
}

function listDirectory(cwd: string): string {
	if (cwd === '~/blog') {
		return lines(
			...posts.map(
				(post) =>
					fg(Color.Blue, pad(`${post.slug}.md`, 22)) + fg(Color.Dim, post.date)
			),
			''
		);
	}

	if (cwd === '~/projects') {
		return lines(projects.map((p) => fg(Color.Cyan, pad(p.name, 16))).join(''), '');
	}

	return lines(
		[
			fg(Color.Blue, pad('about.md', 14)),
			fg(Color.Blue, pad('now.md', 14)),
			fg(Color.Blue, pad('contact.md', 14)),
			fg(Color.Magenta, 'cv.pdf')
		].join(''),
		[
			fg(Color.Cyan, pad('projects/', 14)),
			fg(Color.Cyan, pad('blog/', 14)),
			fg(Color.Dim, '.rushrc')
		].join(''),
		''
	);
}

function contact(): string {
	return lines(
		...contactRows.map(
			(row) => fg(Color.Cyan, pad(row.label, 10)) + link(row.uri, row.value)
		),
		'',
		fg(Color.Dim, sayings.contactNote),
		''
	);
}

function readFile(name: string): string {
	if (name.startsWith('about')) {
		return lines(boldFg(Color.Yellow, '# about'), '', ...about, '');
	}
	if (name.startsWith('now')) {
		return lines(boldFg(Color.Yellow, '# now'), '', ...now, '');
	}
	if (name.startsWith('contact')) return contact();
	if (name === '.rushrc') return lines(fg(Color.Dim, sayings.rushrc), '');
	if (name === 'cv.pdf') return lines(fg(Color.Red, sayings.cvBinary), '');
	if (!name) return lines(fg(Color.Red, 'cat: missing operand'), '');
	return lines(fg(Color.Red, `cat: ${name}: No such file or directory`), '');
}

const OPEN_TARGETS: Readonly<Record<string, string>> = {
	github: urls.github,
	linkedin: urls.linkedin,
	crates: urls.crates,
	astrocommunity: urls.astrocommunity,
	bobrwm: 'https://github.com/bobrwm/bobrwm',
	email: urls.email
};

const shellLiteral = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;

const printFunction = (name: string, output: string): string =>
	`${name}() { printf '%s' ${shellLiteral(output)}; }`;

const effectMarker = (kind: 'open' | 'train' | 'blog', payload = ''): string =>
	`\x1b]777;uzaaft;${kind};${encodeURIComponent(payload)}\x07`;

const blogOutput =
	lines(
		boldFg(Color.Yellow, `# ${BOBR_POST.title}`),
		fg(Color.Dim, `${BOBR_POST.date} · ${BOBR_POST.tags.join(', ')}`),
		'',
		...BOBR_POST.body,
	);

const projectsOutput = lines(
	...projects.map(
		(project) =>
			fg(Color.Cyan, pad(project.name, 17)) +
			fg(Color.Dim, pad(project.language, 6)) +
			project.description
	),
	''
);

const VIRTUAL_FILES = [
	'/about.md',
	'/now.md',
	'/contact.md',
	'/cv.pdf',
	'/.rushrc',
	...posts.map((post) => `/blog/${post.slug}.md`),
	...projects.map((project) => `/projects/${project.name}`)
].join('|');

const cdError = (prefix: string, suffix: string): string =>
	`printf '%s%s%s' ${shellLiteral(`\x1b[${Color.Red}mcd: ${prefix}`)} "$__cd_arg" ${shellLiteral(`${suffix}${RESET}${CRLF}`)} >&2`;

const cdStaticError = (message: string): string =>
	`printf '%s' ${shellLiteral(fg(Color.Red, `cd: ${message}`) + CRLF)} >&2`;

/**
 * Virtual `cd` wrapper for Rush on wasm32.
 *
 * Rush's wasm host has no real filesystem: `cd -L` rejects any `..` traversal
 * because `fileStatus` returns null, while `changeDir` accepts nonexistent
 * paths. Resolve and validate paths against the site's virtual directories
 * first, then delegate to `command cd -P` so `$PWD`, `$OLDPWD`, and `pwd`
 * stay in sync.
 */
const CD_FUNCTION = `cd() {
	local __cd_print=0 __cd_end_opts=0 __cd_arg __cd_path __cd_part __cd_resolved=""
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--) __cd_end_opts=1; shift; break ;;
			-L|-P) shift ;;
			-) break ;;
			-*)
				__cd_arg="$1"
				${cdError('invalid option: ', '')}
				return 2
				;;
			*) break ;;
		esac
	done
	if [ "$#" -gt 1 ]; then
		${cdStaticError('too many arguments')}
		return 1
	fi
	if [ "$#" -eq 0 ]; then
		__cd_arg="\${HOME:-/}"
	elif [ "$__cd_end_opts" -eq 0 ] && [ "$1" = "-" ]; then
		if [ -z "\${OLDPWD:-}" ]; then
			${cdStaticError('OLDPWD not set')}
			return 1
		fi
		__cd_arg="$OLDPWD"
		__cd_print=1
	else
		__cd_arg="$1"
	fi
	if [ -z "$__cd_arg" ]; then
		return 0
	fi
	case "$__cd_arg" in
		/*) __cd_path="$__cd_arg/" ;;
		*) __cd_path="\${PWD:-/}/$__cd_arg/" ;;
	esac
	while [ -n "$__cd_path" ]; do
		__cd_part="\${__cd_path%%/*}"
		__cd_path="\${__cd_path#*/}"
		case "$__cd_part" in
			''|.) continue ;;
			..)
				case "\${__cd_resolved:-/}" in
					/|/blog|/projects) __cd_resolved="\${__cd_resolved%/*}" ;;
					${VIRTUAL_FILES})
						${cdError('', ': Not a directory')}
						return 1
						;;
					*)
						${cdError('', ': No such file or directory')}
						return 1
						;;
				esac
				;;
			*)
				case "\${__cd_resolved:-/}" in
					${VIRTUAL_FILES})
						${cdError('', ': Not a directory')}
						return 1
						;;
				esac
				__cd_resolved="$__cd_resolved/$__cd_part"
				;;
		esac
	done
	[ -n "$__cd_resolved" ] || __cd_resolved="/"
	case "$__cd_resolved" in
		/|/blog|/projects)
			command cd -P "$__cd_resolved" || return "$?"
			if [ "$__cd_print" -eq 1 ]; then
				printf '%s\n' "$PWD"
			fi
			return 0
			;;
		${VIRTUAL_FILES})
			${cdError('', ': Not a directory')}
			return 1
			;;
		*)
			${cdError('', ': No such file or directory')}
			return 1
			;;
	esac
}`;

/** Rush source evaluated once to install the portfolio's virtual commands. */
export const RUSH_INIT_SCRIPT = [
	'HOME=/; export HOME',
	CD_FUNCTION,
	printFunction('help', help()),
	printFunction('whoami', lines(sayings.whoami, '')),
	printFunction('bobr', lines(sayings.bobr)),
	`fastfetch() {
		if [ "${'$'}{COLUMNS:-0}" -ge ${FASTFETCH_WIDE_COLUMNS} ]; then
			printf '%s' ${shellLiteral(fastfetch(FASTFETCH_WIDE_COLUMNS) + CRLF)}
		else
			printf '%s' ${shellLiteral(fastfetch() + CRLF)}
		fi
	}`,
	`ls() {
		case "$PWD" in
			/blog) printf '%s' ${shellLiteral(listDirectory('~/blog'))} ;;
			/projects) printf '%s' ${shellLiteral(listDirectory('~/projects'))} ;;
			*) printf '%s' ${shellLiteral(listDirectory('~'))} ;;
		esac
	}`,
	printFunction('sl', effectMarker('train')),
	`cat() {
		case "$1" in
			hello-world.md|blog/hello-world.md|/blog/hello-world.md) printf '%s' ${shellLiteral(blogOutput)} ;;
			about*) printf '%s' ${shellLiteral(readFile('about'))} ;;
			now*) printf '%s' ${shellLiteral(readFile('now'))} ;;
			contact*) printf '%s' ${shellLiteral(readFile('contact'))} ;;
			.rushrc) printf '%s' ${shellLiteral(readFile('.rushrc'))} ;;
			cv.pdf) printf '%s' ${shellLiteral(readFile('cv.pdf'))} ;;
			'') printf '%s' ${shellLiteral(readFile(''))} ;;
			*) printf '%s%s%s' ${shellLiteral(`\x1b[${Color.Red}mcat: `)} "$1" ${shellLiteral(`: No such file or directory${RESET}${CRLF}${CRLF}`)} ;;
		esac
	}`,
	printFunction('blog', effectMarker('blog')),
	printFunction('projects', projectsOutput),
	printFunction('contact', contact()),
	`open() {
		case "$1" in
			blog) printf '%s' ${shellLiteral(effectMarker('blog'))} ;;
			${Object.entries(OPEN_TARGETS)
				.map(
					([target, url]) =>
						`${target}) printf '%s' ${shellLiteral(lines(fg(Color.Dim, 'opening ') + link(url, url) + fg(Color.Dim, ' …'), '') + effectMarker('open', url))} ;;`
				)
				.join('\n')}
			*) printf '%s%s%s' ${shellLiteral(`\x1b[${Color.Red}mopen: unknown target ‘`)} "$*" ${shellLiteral(`’${RESET}${CRLF}${CRLF}`)} ; return 1 ;;
		esac
	}`,
	printFunction('theme', lines(fg(Color.Magenta, sayings.theme), '')),
	printFunction('sudo', lines(fg(Color.Red, sayings.sudo), '')),
	printFunction('q', lines(fg(Color.Yellow, sayings.exit), '')),
	printFunction('clear', '\x1b[2J\x1b[H'),
	`__site_prompt() {
		site_status=$?
		case "$PWD" in
			/) site_pwd='~' ;;
			*) site_pwd="~$PWD" ;;
		esac
		printf '%s%s%s' ${shellLiteral(boldFg(Color.Green, `${host.user}@${host.machine}`) + fg(Color.Dim, ':') + `\x1b[${Color.Blue}m`)} "$site_pwd" ${shellLiteral(RESET + fg(Color.Dim, '$ '))}
		return "$site_status"
	}`
].join('\n');

/**
 * Normalize single-line terminal input before Rush parses it.
 *
 * Browsers and XKB/macOS layouts can emit non-breaking or typographic spaces
 * (e.g. U+00A0 from Shift+Space / Option+Space) into `<textarea>`, which look
 * identical to ASCII space in a monospace font but cause Rush to treat them as
 * part of the command name (`ls\u00a0: not found`).
 */
export const normalizeCommandInput = (input: string): string =>
	input.replace(/[\r\n]+/g, ' ').replace(/[^\S\t ]/g, ' ');

/**
 * Tab completion over the builtin list.
 *
 * Returns the completed input when exactly one command matches, the list of
 * candidates when several do, and nothing when none do.
 */
export function complete(
	input: string
): { readonly kind: 'none' } | { readonly kind: 'single'; readonly input: string } | {
	readonly kind: 'many';
	readonly matches: readonly string[];
} {
	if (input.includes(' ')) return { kind: 'none' };
	const matches = COMMANDS.filter((command) => command.startsWith(input));
	if (matches.length === 0) return { kind: 'none' };
	if (matches.length === 1) return { kind: 'single', input: `${matches[0]} ` };
	return { kind: 'many', matches };
}
