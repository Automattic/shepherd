#!/usr/bin/env bash
set +x
set -euo pipefail

usage() {
	cat <<'EOF'
Usage: ./bin/docker-run.sh

Builds the image and starts Shepherd in a container named "shepherd". The
container reads and saves config/config.json.

The container gets the gh login of each host in the config. Sign in on this
computer first: gh auth login --hostname <hostname>

Environment, as for `bun run start`:
  PORT            The port to listen on. Without it, the port in the config (or 5050).
  SHEPHERD_TOKEN  Locks /mcp and /api/* with this token.
EOF
}

case "${1:-}" in
"") ;;
-h | --help)
	usage
	exit 0
	;;
*)
	usage >&2
	exit 2
	;;
esac

# The project folder: the build context, and the folder that holds config/.
cd "$(dirname "$0")/.."

IMAGE_TAG="shepherd-local:1"
CONTAINER_NAME="shepherd"

if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
	echo "A container with the name \"$CONTAINER_NAME\" exists. Stop it first: docker stop $CONTAINER_NAME" >&2
	exit 1
fi

# The server saves settings with a temp file and a rename. A rename onto a
# single-file bind mount fails, so mount the folder that holds the file.
CONFIG_DIR="$(pwd)/config"

mkdir -p "$CONFIG_DIR"
if [ ! -f "$CONFIG_DIR/config.json" ]; then
	if [ -f config.json ]; then
		cp config.json "$CONFIG_DIR/config.json"
	else
		cp config.example.json "$CONFIG_DIR/config.json"
	fi
fi

docker build . -t "$IMAGE_TAG"

# The first line is the port of the config, and each next line is the name of a host. Bun in the
# image reads the file, so this computer needs no JSON tool. A host name with other characters is
# left out here; the server names it as a problem when it starts.
CONFIG_INFO="$(docker run --rm --mount "type=bind,source=$CONFIG_DIR,dst=/app/config,readonly" "$IMAGE_TAG" \
	bun -e '
		const config = await Bun.file("config/config.json").json();
		console.log(Number.isInteger(config.port) ? config.port : 5050);
		for (const host of Object.values(config.hosts ?? {})) {
			const name = host?.hostname;
			if (typeof name === "string" && /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(name)) console.log(name);
		}
	')"

CONFIG_PORT=""
HOSTNAMES=()
while IFS= read -r line; do
	if [ -z "$CONFIG_PORT" ]; then
		CONFIG_PORT="$line"
	else
		HOSTNAMES+=("$line")
	fi
done <<<"$CONFIG_INFO"

# PORT in the environment wins over the port in the config, as it does for `bun run start`.
export PORT="${PORT:-$CONFIG_PORT}"
if ! [[ "$PORT" =~ ^[0-9]+$ ]]; then
	echo "PORT must be a number, not \"$PORT\"." >&2
	exit 2
fi

# The logins for gh in the container: a hosts.yml with the token that gh on this computer has for
# each host. It goes to the container on standard input, so no token is in the arguments of a
# process (any user can read those with ps) or in the environment of the container.
HOSTS_YML=""
for hostname in ${HOSTNAMES[@]+"${HOSTNAMES[@]}"}; do
	token="$(gh auth token --hostname "$hostname" 2>/dev/null || true)"
	if ! [[ "$token" =~ ^[A-Za-z0-9_]+$ ]]; then
		echo "gh has no login for $hostname, so the dashboard cannot read it. Run: gh auth login --hostname $hostname" >&2
		continue
	fi
	user="$(gh config get user --host "$hostname" 2>/dev/null || true)"
	if ! [[ "$user" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
		user="shepherd"
	fi
	HOSTS_YML+="$hostname:"$'\n'"    oauth_token: $token"$'\n'"    user: $user"$'\n'"    git_protocol: https"$'\n'
done
unset token

RUN_ARGS=(
	--rm --init --interactive
	--name "$CONTAINER_NAME"
	--env SHEPHERD_GH_LOGINS=stdin
	--env PORT
	--tmpfs "/home/bun/.config/gh:uid=1000,gid=1000,mode=0700"
	--mount "type=bind,source=$CONFIG_DIR,dst=/app/config"
	--publish "127.0.0.1:$PORT:$PORT"
	--user "1000:1000"
)

# Only the name is in the arguments. Docker reads the value from the environment of this script.
if [ -n "${SHEPHERD_TOKEN+set}" ]; then
	RUN_ARGS+=(--env SHEPHERD_TOKEN)
fi

printf '%s' "$HOSTS_YML" | docker run "${RUN_ARGS[@]}" "$IMAGE_TAG"
