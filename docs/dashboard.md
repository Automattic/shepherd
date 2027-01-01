# Using the dashboard

## The table

| Column | What it shows |
| --- | --- |
| **Pull request** | State icon, title and number, repo, author, the [push policy](push-policy.md) that applies to the PR (from the author, the repo or a fork; none on your own PRs), Linear tickets, and related PRs. A stacked PR sits under its parent in smaller, inset text. Click the state icon to copy the PR's URL. On the top PR of a stack, a click copies every URL in the stack, one per line; ⌘+click or Ctrl+click copies only that PR's URL. |
| **Waiting on** | Reviewers asked directly, plus an orange **You** pill whenever the PR is waiting on you for any reason (hover it for why). A red **Author** pill means changes were requested and the author hasn't pushed since. Teammates whose bell is on get an orange ring. Team requests (for example from CODEOWNERS) are grey chips. When the team is one of your `reviewTeams`, the **You** pill gets a team icon. |
| **Approvals** | Who approved (green check) and who asked for changes (red cross), with names. |
| **AI review** | Unresolved review threads opened by the AI-review bot of the PR's org: the host's `botsByOwner` entry for the org, or else its `bot`. **fix** means severity medium or higher and not a nit; **minor** covers everything else. Click the count to list every finding with its file and a link. An orange clock and **Behind** mean that the bot's last review is older than the newest commit, so it does not cover the head (see [Is the review current?](configuration.md#is-the-review-current)). Shows "n/a" when the org has no bot. The column name comes from `aiReviewLabel`. |
| **Participants** | Everyone who commented, reviewed or committed, except the author and bots, most recently active first. Hover an avatar to see when that person was last active. Below them, a small line shows who acted last (author included) and how: comment, review or push. It turns orange as **your turn** when someone else had the last word on a PR you wrote, or when the author answered on a PR you're assigned to. |
| **Status** | Draft, checks, merge conflicts, a thumbs-up when the review decision is approved, how old the base is (see below), and lines added and removed. |
| **Updated** | When the PR last changed. Hover the row for a refresh button that reloads just that row. |

Hover a column header, tile, chip or pill to read what it shows or what a click does.

If [herdr](herdr.md) is running, rows also show a chip for each terminal pane working on the PR. For how often rows reload, see [How refreshing works](refreshing.md).

## Order and approved work

Rows are sorted in four bands:

1. **Ready to ship** (green border): approved, with no merge conflicts and no failed checks, and the AI review is not in the way. Pending checks don't block.
2. **Approved but blocked** (dark cyan border): approved, but a PR has merge conflicts or failed checks, an AI review that is behind the head, or an unresolved **fix** thread of the AI-review bot.

   A PR that the bot has not reviewed at all is not blocked, and neither is a PR in an org with no bot.
3. **Waiting on you** (orange left bar).
4. Everything else, most recently updated first.

This is the **Review order**, the default. Choose **Newest first** in the sort control to sort by the last update instead:

- A group sorts by the newest update of its PRs, so a stack stays together.
- The bands have no effect on the position of a group. Each group keeps its green, dark cyan or orange left border.
- The page saves your choice.

## How old the base is

Some hosts reject a push when the PR's base is older than a set number of hours. Shepherd shows a **base 26h old** pill so you see it before the push fails.

- The age is the committer date of the merge base between the PR branch and its base branch, from GitHub's compare API.
- For a stacked PR, the age is measured against the repo's default branch, since that is what the bottom of the stack has to catch up with.
- Set `maxBaseAgeHours` on a repo to get a limit. It only applies to PRs measured against the default branch; a PR into another branch, such as a release branch, shows its age without the limit. The pill appears at half the limit and turns orange past it. If the age can't be checked, the pill reads **base ?** instead of looking fresh.
- Without a limit, the pill only appears once the base is a week old, and never warns.

The MCP tools return `baseAgeHours` for every open PR, and `baseTooOld` when the repo has a limit.

## Shipped

The **Shipped** section, collapsed under the tiles, lists the PRs the team merged in the tracked repos (and in any repo on hosts in [any-repo mode](configuration.md#prs-in-any-repo)): **This week** (since Monday 00:00 in your time zone), **Last week** (the Monday to Sunday before) or **Last 30 days**. A line on top counts them per person; the list below is newest first. A row has a grey **no approval** label when no person other than the author approved the PR before it merged. Hover the label to see who merged it. The **No approval** chip shows only those rows. The server searches the last 32 days once a minute, one search per host, and the page filters to the range you pick, so switching ranges sends no request. The page remembers the range and whether the section is open. To remove the section, or only its follow-ups, see [Turn features off](configuration.md#turn-features-off).

### No approval

The label states a fact about the PR, and says nothing about whether it needed an approval. What counts as an approval:

- A review that approves, from someone other than the author, sent before the merge. It counts from anyone, also from outside the team.
- Not one that was dismissed, and not one from a reviewer who asked for changes after it.
- Not one from a bot: the AI-review bots, the logins in `ignoreParticipants`, a login that ends in `[bot]` or `-bot`, and any actor that GitHub types as a `Bot`.

Shepherd reads each reviewer's latest approval or change request, up to 30 reviewers per PR.

### Follow-ups

Reviewers often approve with a list of asks that don't block the merge. Once the PR merges, nobody sees them again. A Shipped row shows a **3 follow-ups** pill when people left such asks on the PR; click it to list them, with who wrote each one, where (description, review, comment, or file and line) and a link.

The **Needs follow-up** chip next to the range shows only the merged PRs with at least one follow-up, and the section summary says how many there are (for example **51 this week · 30 need follow-up**). The count ends in **+** while follow-ups are still loading. It appears once the section has been opened, since follow-ups load only then. The page remembers whether the chip is on.

What counts as a follow-up:

- Every list item under a heading, or a short line ending in a colon, that says the list doesn't block, such as **Notes that do not block:**, **Non-blocking:**, **Optional:**, **Nits:**, **Follow-ups:**, **Before merging:** or **Fix these before the next PR:**. The list ends at the next paragraph. Ticked checkboxes and empty items such as "None" are left out.
- Any other line that asks for later work, except a ticked checklist item: "in a follow-up", "a follow-up issue", "follow-up for Domains", "(follow-up)", needs a decision, doesn't block, an upper-case TODO, or a line that starts with "Optional:", "Non-blocking:", "Nit:" or "Follow-up:". "follow-up" as a noun or adjective for something else ("the follow-up review marks it resolved", "This follow-up changes…") doesn't count.
- In a review or comment, a line that puts work in a separate, next or later PR. In the description, the same words describe the author's own stack ("the next PR adds the loader line"), so they don't count there.

A line that ends in a colon introduces what follows, so it never counts on its own. "Out of scope" never counts: it explains why something isn't part of the work.

Shepherd reads the description, the last 50 reviews, the last 100 comments and the first 10 comments of the first 100 inline threads. It skips the AI-review bot of the PR's org (its findings have their own column), other bots, comments addressed to the bot, resolved inline threads, quoted text, tables and code blocks. Without any matching text, the row has no pill.

A wrong flag costs more than a missed one, so an ask the code may have handled since doesn't count: one from a review of an older commit, a comment written before the last commit, or an outdated inline thread. Nothing in GitHub's data says which ask a commit handled, so some real asks drop out too. The popover lists them dimmed under **May be done**, after the ones that count. A PR with only such asks has no pill. The description always counts, since it describes the final code.

Follow-ups load only while Shipped is open, for the PRs in the range shown. The server asks GitHub for up to 10 PRs of a repo in one GraphQL query and keeps the result for 10 minutes, so a week with 50 merged PRs in one repo costs about 5 queries, then none for 10 minutes.

## What "waiting on" means

A PR is waiting on someone when any of these is true:

- **Requested:** GitHub lists them as a pending reviewer, asked directly rather than through a team. Submitting any review clears it; the author can re-request it.
- **Team:** the PR requests a review from one of the host's `reviewTeams` (see [Review teams](review-teams.md)). It counts for every team member except the author. It doesn't count on drafts, for someone also asked directly, or for someone whose approval still stands. It also doesn't count for someone who commented, reviewed or pushed after the author's last activity, until the author answers.
- **Their turn:** someone else commented, reviewed or pushed most recently on a PR they wrote. Taking part in someone else's PR doesn't count unless they're assigned to it (see **Reply**).
- **Author:** they wrote it, someone requested changes, and nothing has been pushed since.
- **Reply:** they're assigned to someone else's PR, and its author commented, reviewed or pushed after their last comment, review or push. Assigned means they're in the PR's Assignees, or their review was asked for directly and they have since given it (GitHub clears the request when they review). It stops once their approval stands, and drafts don't count. Removing yourself as a reviewer while the request is still pending takes the PR off your list; after you review, approving is the way off. A team request doesn't make you assigned, and when the author's activity is unknown (for example, commits not linked to their account), it doesn't fire. The dashboard also finds PRs that you're an assignee of outside the team's PRs, with an `assignee:` search for each person whose bell is on. It doesn't find a PR by someone outside the team once your direct request has cleared, because no search matches it then.

The **Waiting on you** tile, the orange left bar, the sort order and each person's hourglass all use this definition, as does the `review_queue` MCP tool. The rules live in `src/waiting.ts`.

A PR counts as approved when GitHub's review decision is approved, or when at least one person approved and nobody requested changes. A stack counts as approved only when every open PR in it is approved, and it is green only when none of them has conflicts or failed checks. A partly approved stack stays in the normal order; its Approvals column shows which parts are done.

## Related pull requests

- **Stacks.** A PR whose base branch is another tracked PR's head branch in the same repo shares that PR's row, at any depth. Every PR after the first sits one level in, in stack order. If the parent is not tracked (for example, someone outside the team wrote it), the row shows an **on #N** chip that links to it.
- **Chips.** Dashed chips link to PRs that share a Linear ticket, PRs linked in the description, and untracked PRs stacked on this one. A row shows at most five, then **+N**.
- **Linear tickets.** When `linear` is configured: taken from `linear.app` links in the description, and from the configured team keys (such as `ENG-1234`) in the title or branch name.

## Controls

- **Refresh interval.** 1m, 5m or 15m (default), or the pause button. The thin bar under the header shows the time until the next check. When the refresh is paused, the page checks the list only when it loads and when you click refresh (or press `r`), and the line under the title says so. A browser keeps the interval it has saved; one with none saved, or with a value that is no longer offered (such as 5s or 30s), uses 15m.
- **Refresh now.** The button in the header, or press `R`. It reloads every row.
- **Theme.** Light or dark. It follows your system until you choose.
- **Settings.** The gear button opens the settings panel: the team, repos, review teams, Linear and features. See [Settings in the dashboard](configuration.md#settings-in-the-dashboard). A server without a settings API has no gear. In a team or member view, the bar says whose dashboard it is instead, with a link to your own.
- **Summary tiles.** Click one to filter: Waiting on you, Approved, Changes requested, AI review open. **Open PRs** clears the filter.
- **People.** Each person has three buttons:
  - **Name** (with their PR count): show only PRs they wrote.
  - **Hourglass** (with a count): show only PRs waiting on them, for any reason in [What "waiting on" means](#what-waiting-on-means).
  - **Bell:** add PRs from anyone that request that person's review or have them as an assignee, and ring them in orange in **Waiting on**. Yours is on by default.

  Selecting several names shows PRs by any of them, and the same goes for hourglasses. Names and hourglasses combine, so Miguel's name plus your hourglass shows Miguel's PRs waiting on you. An hourglass only sees PRs already on the dashboard, so turn on that person's bell to include PRs from outside the team.
- **Repo and approval chips.** These narrow the list. With none selected in a cluster, nothing is filtered; select any combination to show only those.
  - **Repos:** one chip per tracked repo. When the server sends no repo list (`repos: []` in `/api/config`), or a host is in [any-repo mode](configuration.md#prs-in-any-repo), the page also makes one chip for each other repo (host, owner and name) that has PRs in the list, after the tracked repos, and the header counts those repos too. A chip shows the repo name, or `owner/name` when two repos (or a tracked repo's label) have the same name, plus the host label when two hosts have the same `owner/name`. The tracked repos come first, in the order of the config; the other chips follow in label order, and a selected repo that has no chip comes last. A selected repo with no PRs in the list keeps its chip, with a count of 0, so you can see why the list is empty and clear the filter.
  - **[GitHub labels](configuration.md#github-labels)**. Select the button with a repo name and labels to replace the repo selection. It shows PRs by any author with all the labels. Other filters still apply. Shepherd keeps stacks together and marks matching PRs with a tag icon. Select the button again to clear the filter.
  - **Approved** (approved PRs and fully approved stacks) and **Partially approved** (stacks where only some PRs are approved). They act on whole stacks, never splitting one, and each chip counts its groups. Select both to see all approved work.
- **Drafts and Dormant 60d+.** Show or hide those PRs. Drafts are shown by default. Dormant PRs (no update for 60 days) are hidden by default, unless they request your review, directly or through a [review team](review-teams.md).
- **Sort.** **Review order** (default) or **Newest first**. See [Order and approved work](#order-and-approved-work). On narrow screens, it is under the **Filters** button. **Newest first** adds 1 to the count on that button, so you can see that the list is not in review order.
- **Search.** Matches title, branch, repo, number, author and ticket. Press `/` to focus it.

Your choices are saved in the browser.
