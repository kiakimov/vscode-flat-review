# Flat Review

Review uncommitted changes in VS Code across every repository and submodule in a folder.
Flat Review lists the changed repositories and their files and opens a file in the native diff editor, where its
working copy stays editable. A partially staged file opens in the multi-file diff editor with its unstaged and staged
parts as two blocks. The editor toolbar stages, unstages or discards the file.

For a partially staged file, the editor's `...` menu switches between both parts together and one part at a time.
In the second view the file opens in the regular diff editor, and the same menu shows the staged or the unstaged part.
The choice is saved as the `flatReview.partiallyStagedView` setting (`blocks` or `single`, default `blocks`).

Planned: review comments on diff lines, sent to the [Varro](https://github.com/kiakimov/opencode-varro) chat composer.

## Recommended settings

A file changed in only one layer opens in the regular diff editor. That editor collapses unchanged lines only when
this setting is on, so add it to your user settings:

```json
"diffEditor.hideUnchangedRegions.enabled": true
```

In the inline diff view, the code action light bulb is drawn over the `+` and `−` signs next to the line numbers.
This setting removes the signs in diff editors only; added and deleted lines keep their colors:

```json
"diffEditor.renderIndicators": false
```

Two more settings make the diff gutter narrower:

```json
"diffEditor.hideOriginalLineNumbers": true,
"diffEditor.renderGutterMenu": false
```

- `diffEditor.hideOriginalLineNumbers` hides the column of original line numbers in the inline diff view.
  A narrow editor shows diffs inline, so this column appears next to the new line numbers.
- `diffEditor.renderGutterMenu` hides the gutter with the revert arrow of each change.
  VS Code shows this gutter only for an editable working file, so the unstaged block of a partially staged file
  is otherwise wider than its staged block. Without it, **Revert Selected Ranges** in the editor's `...` menu
  still reverts the selected lines.

To keep both sides of a diff next to each other in a narrow editor, also add
`"diffEditor.useInlineViewWhenSpaceIsLimited": false`.

All these settings apply to every diff editor in VS Code, including the built-in Git diffs.
Flat Review does not change them for you.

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
| Tests   | `npm test` (opens VS Code windows; needs no other VS Code running) |
| Core tests | `npm run test:core` (Git and parsing only, without a VS Code window) |
| Package | `npm run vsix`                              |

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
