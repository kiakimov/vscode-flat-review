function globToRegExp(pattern: string): RegExp {
	let source = '';
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index];
		if (char === '*') {
			source += '.*';
		} else if (char === '?') {
			source += '.';
		} else if (char === '[') {
			const end = pattern.indexOf(']', index + 1);
			if (end === -1) {
				source += '\\[';
				continue;
			}
			let body = pattern.slice(index + 1, end).replace(/\\/g, '\\\\');
			if (body.startsWith('!')) {
				body = '^' + body.slice(1);
			}
			source += `[${body}]`;
			index = end;
		} else {
			source += char.replace(/[.+^${}()|\\/]/g, '\\$&');
		}
	}
	return new RegExp(`^${source}$`, 's');
}

/**
 * Compiles exclude patterns once into a test for repository paths: a pattern without `/` matches any file or
 * folder name, a pattern with `/` matches the path in the repository.
 */
export function excludeMatcher(patterns: string[]): (path: string) => boolean {
	const byName = patterns.filter((pattern) => !pattern.includes('/')).map(globToRegExp);
	const byPath = patterns
		.filter((pattern) => pattern.includes('/'))
		.map((pattern) => pattern.replace(/^\/+|\/+$/g, ''))
		.flatMap((trimmed) => [globToRegExp(trimmed), globToRegExp(`${trimmed}/*`)]);
	return (path) => byPath.some((matcher) => matcher.test(path)) || path.split('/').some((part) => byName.some((matcher) => matcher.test(part)));
}

export const matchesExclude = (path: string, patterns: string[]): boolean => excludeMatcher(patterns)(path);
