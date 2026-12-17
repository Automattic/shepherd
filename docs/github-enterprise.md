# GitHub Enterprise and proxies

Add the Enterprise host under `hosts`, give each person a login for it, and point repos at it:

```json
"hosts": {
  "github": { "hostname": "github.com", "label": "GitHub", "bot": null },
  "work": { "hostname": "github.example.com", "label": "GHE", "concurrency": 8, "bot": "review-bot" }
}
```

Sign `gh` in to it with `gh auth login --hostname github.example.com`.

## Proxies

If the host is only reachable through a proxy, set `proxy` on that host to the URL of the proxy:

```json
"work": { "hostname": "github.example.com", "label": "GHE", "bot": null, "proxy": "socks5://127.0.0.1:8080" }
```

Shepherd then sets `HTTPS_PROXY` to that URL for the `gh` calls to that host only. The calls to the other hosts do not use it. The URL starts with `socks5://`, `socks5h://` (the proxy looks up the host name), `http://` or `https://`. Check access the same way Shepherd will:

```sh
HTTPS_PROXY=socks5://127.0.0.1:8080 gh auth status --hostname github.example.com
```

A host without `proxy` uses the proxy settings that the server inherits. So `HTTPS_PROXY=socks5://127.0.0.1:8080 bun run start` sends the calls to every such host through one proxy.

The settings panel shows that a host goes through a proxy. It does not show or change the URL.

### In Docker

Write the URL as your computer sees it, such as `socks5://127.0.0.1:8080`. In a container, a loopback address (`127.0.0.1`, `localhost` or `[::1]`) is the container, not your computer. The Docker image sets `SHEPHERD_PROXY_LOOPBACK=host.docker.internal`, and the server replaces a loopback address in `proxy` with that name. With Docker Desktop or OrbStack, `host.docker.internal` is your computer. One `config/config.json` then works for `bun run start` and for `./bin/docker-run.sh`.

### proxychains

On macOS, a host can have `"proxychains": "~/.proxychains.conf"` instead. Shepherd then runs `gh` through `proxychains4` with that config file, for that host only. Check access with `proxychains4 -q -f ~/.proxychains.conf gh auth status --hostname github.example.com`. When a host has both keys, Shepherd uses `proxy`.

proxychains does not work on Linux, so it does not work in Docker, and the image does not include `proxychains4`. proxychains replaces the `connect()` function of libc. `gh` is a Go program, and on Linux Go makes the `connect` system call without libc, so `gh` would connect directly and ignore the proxy. On macOS, Go calls the system library, so proxychains works there.

## GH_HOST

Don't leave `GH_HOST` exported in your shell. Shepherd removes it from its own `gh` calls, but your manual checks would go to the wrong host.
