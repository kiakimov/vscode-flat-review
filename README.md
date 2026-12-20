# Flat Review

Review uncommitted changes in VS Code across every repository and submodule in a folder.
Flat Review lists the changed repositories and their files, opens each file in the native multi-file diff editor,
and stages, unstages or discards changes from the editor toolbar.

Planned: review comments on diff lines, sent to the [Varro](https://github.com/kiakimov/opencode-varro) chat composer.

## Limitations

- Flat Review lists the repositories it finds in the workspace folders and their submodules registered in `.gitmodules`.
  A standalone repository nested inside another repository is not listed; Git shows it as one untracked folder.
  Open such a repository as its own workspace folder to review it.
- Line counts of untracked files are computed without Git, so `.gitattributes` settings such as `binary` or `-diff`
  do not apply to them. A file with a NUL byte in its first 8000 bytes counts as binary, as in Git.

## Development

| Task    | Command                                     |
| ------- | ------------------------------------------- |
| Build   | `npm run compile`                           |
| Watch   | `npm run watch` (or F5 in VS Code)          |
| Tests   | `npm test` (needs no other VS Code running) |
| Package | `npm run vsix`                              |

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
