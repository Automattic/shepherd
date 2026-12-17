# Shepherd

**A live dashboard of your team's open pull requests, and an MCP server your agents can ask about them.**

[Quick start](#quick-start) · [Run with Docker](#run-with-docker) · [Requirements](#requirements) · [Configuration](#configuration) · [Documentation](#documentation) · [Troubleshooting](#troubleshooting) · [Contributing](CONTRIBUTING.md)

Shepherd tracks your team's open pull requests across one or more GitHub hosts (github.com and any GitHub Enterprise Server) in one table. It answers the questions a lead asks several times a day:

- **What is waiting on me?** PRs that request your review or your review team's, your PRs where someone else had the last word, your own PRs with requested changes, and PRs you're assigned to where the author answered since your last post, marked in orange.
- **What is ready to go out?** Approved work with no conflicts or failed checks, and with an AI review that covers the head and has no open "fix" thread, sits at the top with a green border. Approved work that is blocked follows with a dark cyan border. Approvers and change requests are named.
- **What has the AI reviewer flagged that nobody has resolved?** The count of unresolved threads opened by your code-review bot, split into "fix" and "minor", with links to each finding.
- **Who do I ping, and is it my turn?** Everyone who has commented, reviewed or committed, most recently active first, plus who acted last. When someone else had the last word on a PR you wrote, it's marked as your turn. Someone else's PR waits on you only when your review, or your review team's, is requested, or when you're assigned to it and the author has answered since your last post.
- **How does this work fit together?** Stacked PRs share one row, and each row links its Linear tickets and related PRs.

Rows refresh on their own, one at a time, and update in place. The same data is available to agents over [MCP](docs/mcp.md).

## How it fits together

```mermaid
flowchart LR
    browser["Browser<br/>127.0.0.1:5050"]
    agents["Agents<br/>(Claude Code, etc.)"]
    server["Shepherd server<br/>Bun"]
    gh["gh CLI"]
    dotcom["github.com"]
    proxy["proxy<br/>(optional)"]
    ghes["GitHub Enterprise<br/>(optional)"]
    linear["Linear<br/>(optional)"]

    browser -->|"/api/prs, /api/pr"| server
    agents -->|"/mcp"| server
    server --> gh
    gh --> dotcom
    gh -.-> proxy -.-> ghes
    browser -.->|"ticket links only"| linear
```

Solid lines are required. Dashed lines switch on when you configure them. Shepherd runs `gh api graphql` for every call, so `gh` owns authentication and Shepherd never sees a token. Linear is only linked to; Shepherd does not call its API.

## Requirements

| Component | Required? | What it gives you | Check |
| --- | --- | --- | --- |
| [Bun](https://bun.sh) 1.1+ | **Required** | Runs the server and bundles the page | `bun --version` |
| [GitHub CLI](https://cli.github.com) signed in to each host you track | **Required** | All GitHub data | `gh auth status --hostname github.com` |
| Read access to the tracked repos | **Required** | PRs you cannot read are left out | |
| A SOCKS or HTTP proxy | Optional | Reaching a GitHub Enterprise Server that is only reachable through a proxy | `HTTPS_PROXY=socks5://127.0.0.1:8080 gh auth status --hostname github.example.com` |
| A Linear workspace | Optional | Ticket links on each row | |
| [herdr](https://herdr.dev) | Optional | A chip on each row for the terminal panes working on that PR | |

If one host is unreachable, the dashboard still shows the other hosts' PRs and keeps the last known data for the unreachable one.

## Quick start

### 1. Check GitHub access

```sh
gh auth status --hostname github.com
```

It prints `Logged in to github.com account <you>`. If not, run `gh auth login`. For a GitHub Enterprise host, see [GitHub Enterprise and proxies](docs/github-enterprise.md).

### 2. Install and configure

```sh
git clone git@github.com:Automattic/shepherd.git
cd shepherd
bun install
mkdir -p config
cp config.example.json config/config.json
```

Open `config/config.json`. List your team under `team` (with each person's login per host), set `me` to your own `id`, and list the repos to watch under `repos`. The file is gitignored. See [Configuration](#configuration).

### 3. Start it

```sh
bun run start
```

The server prints:

```text
Shepherd dashboard: http://127.0.0.1:5050
MCP endpoint:       http://127.0.0.1:5050/mcp
```

Open <http://127.0.0.1:5050>. The rows appear within a second or two. Their details fill in over the next several seconds while the cache is empty, and come back faster after that.

If the config has a problem, the server stops before listening and lists what to fix.

### 4. Check the connection

```sh
curl -s 'http://127.0.0.1:5050/api/prs?reviewers=<your-id>' | jq '{count: (.prs | length), errors}'
```

`errors` should be `{}`. If it names a host, see [Troubleshooting](#troubleshooting).

### 5. Connect your agents (optional)

```sh
claude mcp add --transport http --scope user shepherd http://127.0.0.1:5050/mcp
claude mcp list
```

`claude mcp list` shows `shepherd` as connected while the server is running. The tools are `review_queue`, `list_prs`, `merged_prs`, `get_pr` and `team`; see [MCP server for agents](docs/mcp.md) for what each returns and how to register with a token.

## Run with Docker

You need Docker and the GitHub CLI on your computer, with `gh` signed in to each host as in [step 1](#1-check-github-access). You do not need Bun.

From the repository root, build the image and start the container:

```sh
./bin/docker-run.sh
```

The container reads and saves `config/config.json`, the same file that `bun run start` uses, so you can change between the two. On first use, the script copies the root `config.json` if present, or `config.example.json` otherwise. Open <http://127.0.0.1:5050> and click the settings gear. Under **People**, set the GitHub login for `you`. Under **Repos**, replace the example repositories with your own.

`gh` in the container has the same logins as `gh` on your computer. For each host under `hosts` in the config, the script reads the token with `gh auth token --hostname <hostname>` and stores it as the `gh` login for that host in the container. The script reads the tokens only at startup. Run it again after a token changes, or after you add a host in the settings panel. The tokens go to the container on standard input, and the container keeps them in memory (a tmpfs). They are not in the arguments of a process, in the environment of the container or in the image.

For a GitHub Enterprise host, sign in with `gh auth login --hostname github.example.com` and add the host as in [GitHub Enterprise and proxies](docs/github-enterprise.md). If the host needs a proxy, set `proxy` on it, such as `"proxy": "socks5://127.0.0.1:8080"`. Write the address as your computer sees it: the image sends a loopback address in `proxy` to your computer. Do not use `proxychains` in Docker. See [Proxies](docs/github-enterprise.md#proxies).

`PORT` and `SHEPHERD_TOKEN` work as they do for `bun run start`:

```sh
PORT=5051 ./bin/docker-run.sh
```

Without `PORT`, the script uses the `port` key in `config/config.json`, or 5050 if the file has none.

The container has the name `shepherd`. `docker stop shepherd` stops it. While it runs, a second `./bin/docker-run.sh` stops with a name conflict.

### Run as a service on macOS

To start Shepherd at each login, and to start it again when it stops, install it as a LaunchAgent:

```sh
./bin/shepherd-service.sh install
```

The LaunchAgent `com.automattic.shepherd` runs `./bin/docker-run.sh` from this folder, so do not move the folder; after a move, run `install` again. At login it waits until Docker runs. Stop a container that you started with `./bin/docker-run.sh` before you install.

| Command | What it does |
| --- | --- |
| `./bin/shepherd-service.sh install` | Writes `~/Library/LaunchAgents/com.automattic.shepherd.plist` from [the template](bin/com.automattic.shepherd.plist) and starts the service. |
| `./bin/shepherd-service.sh restart` | Stops and starts the service. Do this after a `gh` token changes, or after you add a host. A change to the code also needs it. |
| `./bin/shepherd-service.sh status` | Shows the state of the LaunchAgent and of the container. |
| `./bin/shepherd-service.sh uninstall` | Stops the service and the container, and removes the LaunchAgent. |

The output of the service is in `~/Library/Logs/shepherd.log`. When the container stops, also after `docker stop shepherd`, launchd starts it again within 30 seconds. To stop Shepherd, use `uninstall`.

launchd does not read your shell profile. `install` keeps `PORT` and `SHEPHERD_TOKEN` for the service when they are set, and the folders of `docker` and `gh` from your `PATH`:

```sh
PORT=5051 ./bin/shepherd-service.sh install
```

With `SHEPHERD_TOKEN`, the token is in the LaunchAgent file, and the server prints it in the dashboard link in the log. Only you can read the two files.

## Configuration

`config/config.json` is local and gitignored; `config.example.json` is the template. The keys you need to start:

| Key | Purpose |
| --- | --- |
| `me` | The `id` of the team member the dashboard treats as "you". |
| `team[]` | `id`, `name`, `short` (the label on screen), and `logins`: one login per host key. |
| `hosts.<key>` | Each GitHub host: `hostname`, `label`, and `bot` (the AI-review bot's login, or `null`). |
| `repos[]` | `host` (a key from `hosts`), `owner`, `name`, and `short` (the label on screen). To find the team's PRs in any repo of some orgs, see [PRs in any repo](docs/configuration.md#prs-in-any-repo). |
| `linear` | Optional. Your Linear workspace and team keys, for ticket links. |

The server binds to `127.0.0.1` by default. `bin/docker-run.sh` publishes the port on your computer's loopback address only. On a shared machine, set `SHEPHERD_TOKEN` to lock `/mcp` and `/api/*`; see [Token](docs/configuration.md#token-optional). `bin/docker-run.sh` gives `SHEPHERD_TOKEN` to the container when it is set.

Every key, with defaults, is in [Configuration](docs/configuration.md).

## Documentation

**Using Shepherd**

- [Using the dashboard](docs/dashboard.md): columns, sort order, what "waiting on" means, base age, Shipped, stacks and controls
- [MCP server for agents](docs/mcp.md): tools, arguments, example prompts and token setup
- [herdr terminal panes](docs/herdr.md): linking terminal panes to the PRs they work on
- [How refreshing works](docs/refreshing.md): reload order, rate-limit floors, and how merged or closed PRs leave the list

**Reference**

- [Configuration](docs/configuration.md): every `config.json` key, the token and AI-review bots
- [Review teams](docs/review-teams.md): count a GitHub team review request as waiting on each member
- [Push policies](docs/push-policy.md): whether an author wants comments only, stacked PRs, or pushes to their branch
- [GitHub Enterprise and proxies](docs/github-enterprise.md)
- [Embedding the client](docs/embedding.md): set the API path, extra request headers, the mount element and the brand header from a host page

**Working on Shepherd**

- [Contributing](CONTRIBUTING.md): checks and code layout

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `No config found at …/config/config.json` on start | Run `mkdir -p config && cp config.example.json config/config.json` and fill it in. |
| `config.json has problems:` on start | Fix each listed item. A team member with old `ghe`/`github` fields needs them moved into `logins`. |
| Red banner: **\<host\> could not be reached** | `gh` is not signed in to that host, or its proxy is down. Run the `gh auth status` check for that host. |
| Red banner: **The dashboard cannot read this server** | The client and the server come from different Shepherd commits, so their API versions differ. Build both from the same commit. See [API version](CONTRIBUTING.md#api-version). |
| Red banner: **The dashboard could not load /api/config** | The API at `/api/config` sent an error, or a page that is not JSON. A host that embeds the client must serve the Shepherd API at `/api/` on the same origin. See [Build the client for another host](CONTRIBUTING.md#build-the-client-for-another-host). |
| Red banner: **Dashboard server could not be reached** | The server stopped. Start it again with `bun run start` or `./bin/docker-run.sh`. |
| A row shows a red triangle instead of the refresh icon | That row's last reload failed; hover it to read why. The row keeps its last data and tries again on the next tick. |
| "Waiting on you" differs from GitHub's review count | Shepherd counts direct review requests, PRs where it's your turn, your PRs with requested changes, and PRs you're assigned to where the author replied after your last post. Requests to a team count only when the team is in the host's `reviewTeams`; other teams show as grey chips. See [What "waiting on" means](docs/dashboard.md#what-waiting-on-means). |
| A PR you expect is missing | Check the filters, then **Drafts** and **Dormant 60d+**. Only PRs by people in `team`, PRs that request a review from someone whose bell is on or have them as an assignee, and PRs that request one of the `reviewTeams`, are tracked. |
| A teammate's avatar shows initials | They have no `github` login in `logins`; avatars come from github.com. |
| A bot appears in Participants | Add its login to `ignoreParticipants` and restart. |
| The rate badge in the header turns red | Fewer than 500 github.com points are left this hour. Refreshing slows down by itself and recovers at the reset time shown when you hover the badge. See [How refreshing works](docs/refreshing.md). |
| `claude mcp list` shows shepherd as failed | The server is not running, or it runs on another port, or it has a token and the registration has no `Authorization` header. Start it and check the URL and header you registered. |
| `EADDRINUSE` on start, or `port is already allocated` from Docker | Something else uses the port. Stop it, or start with `PORT=5051 bun run start` or `PORT=5051 ./bin/docker-run.sh`. |

## Development

```sh
bun run dev         # restarts the server when a file changes
bun run check       # typecheck, plus a bundle of the browser client
bun test            # unit tests (src/*.test.ts)
```

See [Contributing](CONTRIBUTING.md) for the code layout.

## License

[MIT](LICENSE).
