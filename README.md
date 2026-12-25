# Flat Review

Review uncommitted changes in VS Code across every repository and submodule in a folder.
Flat Review lists the changed repositories and their files and opens a file in the native diff editor, where its
working copy stays editable. A partially staged file opens in the multi-file diff editor with its unstaged and staged
parts as two blocks. The editor toolbar stages, unstages or discards the file. The [Commit](#commit) section commits
the staged changes of several repositories with one message.

For a partially staged file, the editor's `...` menu switches between both parts together and one part at a time.
In the second view the file opens in the regular diff editor, and the same menu shows the staged or the unstaged part.
The choice is saved as the `flatReview.partiallyStagedView` setting (`blocks` or `single`, default `blocks`).

The button in the view title shows the files of each repository as a list or as a tree of folders. The choice is
saved as the `flatReview.viewMode` setting (`list` or `tree`, default `list`). In the tree, folders that hold only one
folder are joined into one row when `explorer.compactFolders` is on, as in the Explorer. In the list, a file shows its
status and line counts first and then its folder; a folder path longer than three folders is shortened in the middle,
for example `src/…/billing/service`. The tooltip shows the whole path.

The view title shows **Collapse All** (`$(collapse-all)`) while any repository is expanded. It collapses every
repository and folder. When every repository is collapsed, the button changes to **Expand All** (`$(expand-all)`).

Flat Review lists every change that Git reports. Untracked files that Git ignores are not listed. To keep generated
files out of the list, ignore them in `.gitignore` or `.git/info/exclude`. A tracked file that matches an ignore
pattern is still listed when it changes, as in `git status`.

The checkbox of a file stages or unstages it. The checkbox of a repository stages every listed file of the repository,
or unstages them all when every file is staged already; its tooltip shows how many files are staged. Conflicted files
are skipped: stage each one on its own after you resolve it.

The HEAD and index sides of a diff are read-only and have breadcrumbs with the file's path in the workspace.
In the two blocks of a partially staged file they carry the file's full path instead, so VS Code shows each block as a
change to the file rather than as a renamed file.
VS Code decodes them as it decodes the working file, so `files.encoding` applies to both sides, and a binary file
shows as binary.

## Commit

The `$(git-commit)` button in the view title opens the Commit section under the file list and puts the cursor in the
summary; a second click closes it. **Close Commit** (`$(close)`) in the title of the section also closes it, and
**Flat Review: Commit Staged Changes** in the Command Palette opens it.

1. The section lists each repository with staged changes as a small chip with its number of staged files.
   Click `×` on a chip to leave the repository out of the commit; click the dimmed chip to include it again.
   A click on `×` does not change what is staged in the repository. One exception: when a submodule is committed
   and its superproject has the submodule staged, the superproject gets the new commit staged, also when it is left out.
2. Type a summary and, if you like, a description. The description becomes the body of the commit message.
   Or click **Generate**: [OpenCode](https://opencode.ai) writes both from the staged changes of the included
   repositories (see [Generated messages](#generated-messages)).
3. Click **Commit** or press `Cmd+Enter` (`Ctrl+Enter`). Each included repository gets one commit of its staged
   changes at its current HEAD, all with the same message.

Before the commit, Flat Review reads the repositories again, so the commit covers what is staged at that moment.
While the commit runs, the message and the chips cannot be changed.

Submodules are committed before their superprojects. When the superproject has the submodule staged, it is staged
again at the new commit, so the superproject records the commit just made. A conflict or a staged removal of the
submodule in the superproject is left as it is. A commit at a detached HEAD asks for a confirmation first.

When a commit fails, for example because of a hook or an unresolved conflict, the other repositories are still
committed, and nothing is undone. The message stays in the section, so the next **Commit** covers the remaining
repositories. **Show Output** in the error message opens the Flat Review output with the full error. After every
commit succeeds, the message is cleared and the section closes.

The message is kept while you write it, also when the section closes or the window reloads. The repositories you
left out are included again when the section closes.

### Generated messages

**Generate** runs `opencode run` with the staged diff of the included repositories and puts the answer in the summary
and the description, in place of what they held. While it runs, the button turns into **Cancel**. The `opencode`
command must be in the PATH of VS Code, and OpenCode must have a model it can use.

- `flatReview.commitMessage.model`: the model, as `provider/model` or `provider/model#variant`, the same form as
  `opencode run --model`. Empty uses the default model of OpenCode.
- `flatReview.commitMessage.prompt`: the instructions for the model. The default asks for a Conventional Commits
  summary in English and a short description of why the change is made. Flat Review adds the answer format and the
  diff after them, so an edited prompt still gives an answer it can read.

The model gets no tools. OpenCode runs in a folder of Flat Review's own storage with the hidden agent
`flat-review-commit-message`, whose rules deny every action, so text in the diff cannot make the model run commands
or change files. Your global OpenCode configuration and instructions still apply; a global policy can only deny more.

The diff goes to the provider of the model, as with any OpenCode prompt. A diff longer than 120 000 characters is cut;
the file statistics of every repository still go in, up to 200 files each. Each generation is an archived OpenCode
session, so it stays out of the session list. **Cancel** and the timeout of 3 minutes stop the `opencode` process; the
shared OpenCode service may still finish the answer it was writing, but Flat Review drops it.

## Review comments

Review comments go to the chat draft of the [OpenCode VS Code extension](https://github.com/kiakimov/vscode-opencode)
(`kiakimov.opencode`). The OpenCode CLI alone is not enough: without the extension, the diffs offer no comments.

1. In a diff, click `+` in the gutter of a changed hunk, or select lines and click `+`. Both sides of a diff take
   comments, also the working file in a regular editor while it has unstaged changes.
2. Type the comment and click **Add to Chat**. OpenCode attaches it to its chat draft with the file, the diff, the side,
   the line numbers and the quoted diff lines. Nothing is sent: finish the prompt and send it in OpenCode.
3. To comment on the whole file, click **Comment on File** (`+`) in the editor toolbar of the review tab, or use
   **Comment on File** in the context menu of a file in the tree, and type the comment in the input box.
   For a partially staged file, pick the part first. This also works for a deleted or binary file.
4. **Edit** and **Save** replace the comment in the chat draft. **Delete** removes it from the draft too.
   A sent or queued message keeps its comments.

A comment leaves the diff when OpenCode sends it, when it is removed from the chat draft, or when the diff of its layer
changes, for example after the file is saved with other edits or staged. A changed diff leaves the chat draft as it is.
If OpenCode rejects an edited comment, the chat draft keeps its previous version, and the comment says so. Comments are kept only in the window: after a reload they are still in
the chat draft but no longer in the diffs.

## Recommended settings

A file changed in only one layer opens in the regular diff editor. That editor collapses unchanged lines only when
this setting is on, so add it to your user settings:

```json
"diffEditor.hideUnchangedRegions.enabled": true
```

In the inline diff view, a deleted block shows a light bulb with **Copy deleted lines** next to the line numbers,
over its `−` signs. VS Code always shows it there and has no setting for it.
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
- The chat draft keeps the line numbers and the quoted lines of a review comment as they were when it was added.
  Edits of the file after that do not change them. The hunks of a file with unsaved edits come from the saved file.
- A row of a VS Code tree view has one line, so the list cannot show a file's folder under its name.
  The list shows the shortened folder after the line counts, and the tooltip shows the whole path.
- Staging a deleted file whose path is now a folder stages the files in that folder too, as `git add` does.
  If such a folder holds a repository of its own, Git stages that repository as a submodule commit.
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
