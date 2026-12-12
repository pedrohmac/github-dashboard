# Merge Desk

A local dashboard for every open pull request across your GitHub account and organizations. Merge the clean ones in a batch, and hand the conflicted ones to Claude Code without leaving the page.

## Features

- **One view of all open PRs** from your account and every org you belong to, filterable by owner, repo or text (`⌘K`).
- **Batch merge**: tick the PRs that have no conflicts and merge them in one go (squash, merge commit or rebase). Each row also has its own Merge button. Merges run one at a time, and each is pinned to the commit you saw, so a PR that changed in the meantime is refused, not merged.
- **Fix with Claude**: on a conflicted PR this clones the repo into `~/.merge-desk/work/`, checks out the branch and starts `claude` in a real terminal in the side panel. Claude merges the base branch in (no rebase or force-push), resolves the conflicts, runs the tests and asks you before pushing. You can type into the session at any time; it keeps running if you reload the page.
- **Worktree cleanup (optional)**: if you use treehouse worktrees with `work-axi`, merging a PR that was built in one runs `work-axi finish` or `work-axi finish-pr` to release and remove it. Without those tools this step simply never runs.

## Requirements

- Node.js (tested on 24)
- [GitHub CLI](https://cli.github.com/) (`gh`), logged in with `gh auth login`
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`) on your `PATH`, for Fix with Claude

## Run

```sh
npm install
npm start
```

Then open <http://localhost:4600>. Set `PORT` to use another port. `npm test` runs the tests.

Restart the server after pulling changes: the page reloads from disk, but the server code doesn't.

## Security

- The server listens on `127.0.0.1` only, and rejects requests whose `Host` or `Origin` isn't this server. Other websites open in your browser can't call it.
- It stores no credentials. All GitHub access goes through your existing `gh` login.
- Fix with Claude runs `claude` against the PR's code. That's fine for your own repositories; be careful with PRs from forks you don't trust.
- The page loads Inter and JetBrains Mono from Google Fonts.

## License

[MIT](LICENSE)
