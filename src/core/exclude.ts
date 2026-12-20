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
 * Matches a repository path against exclude patterns: a pattern without `/` matches any file or folder name,
 * a pattern with `/` matches the path in the repository.
 */
export function matchesExclude(path: string, patterns: string[]): boolean {
	const parts = path.split('/');
	return patterns.some((pattern) => {
		if (pattern.includes('/')) {
			const trimmed = pattern.replace(/^\/+|\/+$/g, '');
			return globToRegExp(trimmed).test(path) || globToRegExp(`${trimmed}/*`).test(path);
		}
		const matcher = globToRegExp(pattern);
		return parts.some((part) => matcher.test(part));
	});
}
