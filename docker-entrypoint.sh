#!/bin/sh
# The entrypoint of the Docker image. bin/docker-run.sh sends the gh logins (a hosts.yml) on standard
# input, so no token is in the arguments or the environment of the container. This script stores
# them where gh reads its logins, then starts the command.
set -eu

if [ "${SHEPHERD_GH_LOGINS:-}" = "stdin" ]; then
	dir="${GH_CONFIG_DIR:-$HOME/.config/gh}"
	mkdir -p "$dir"
	(
		umask 077
		# With a version, gh reads hosts.yml as it is and does not ask GitHub for each login's name.
		printf 'version: "1"\n' > "$dir/config.yml"
		cat > "$dir/hosts.yml"
	)
	exec "$@" < /dev/null
fi

exec "$@"
