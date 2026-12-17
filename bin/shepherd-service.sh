#!/usr/bin/env bash
# Runs Shepherd in Docker as a macOS service: a LaunchAgent that runs ./bin/docker-run.sh when you log
# in, and runs it again when it stops.
set +x
set -euo pipefail

LABEL="com.automattic.shepherd"
# The name that bin/docker-run.sh gives the container.
CONTAINER_NAME="shepherd"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEMPLATE="$ROOT/bin/$LABEL.plist"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/shepherd.log"
DOMAIN="gui/$(id -u)"

usage() {
	cat <<'EOF'
Usage: ./bin/shepherd-service.sh <command>

  install    Installs the LaunchAgent and starts Shepherd. Shepherd then starts at each login.
  uninstall  Stops Shepherd and removes the LaunchAgent.
  restart    Stops and starts Shepherd. Do this after a gh token changes, or after you add a host.
  status     Shows the state of the LaunchAgent and of the container.
  run        What the LaunchAgent runs: waits for Docker, then runs ./bin/docker-run.sh.

The output of the service is in ~/Library/Logs/shepherd.log.

`install` keeps PORT and SHEPHERD_TOKEN for the service when they are set. Run `install` again
to change them.
EOF
}

loaded() {
	launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1
}

# Stops the service, and with it the container. Does nothing when the LaunchAgent is not loaded,
# so a container that you started with ./bin/docker-run.sh stays.
stop_service() {
	loaded || return 0
	launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
	# bootout can return before the service has stopped.
	local tries=0
	while loaded; do
		tries=$((tries + 1))
		if [ "$tries" -gt 60 ]; then
			echo "The LaunchAgent $LABEL did not stop." >&2
			exit 1
		fi
		sleep 1
	done
	# launchd kills a service that does not stop in time. Its container then still runs.
	docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
}

start_service() {
	launchctl bootstrap "$DOMAIN" "$PLIST"
	echo "Shepherd runs as the LaunchAgent $LABEL. The first start builds the image."
	echo "Output: $LOG"
}

install() {
	local tool
	for tool in docker gh; do
		if ! command -v "$tool" >/dev/null; then
			echo "$tool is not installed, or not on your PATH." >&2
			exit 1
		fi
	done
	if [ -n "${PORT:-}" ] && ! [[ "$PORT" =~ ^[0-9]+$ ]]; then
		echo "PORT must be a number, not \"$PORT\"." >&2
		exit 2
	fi

	stop_service
	if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
		echo "A container with the name \"$CONTAINER_NAME\" exists. Stop it first: docker stop $CONTAINER_NAME" >&2
		exit 1
	fi

	# launchd gives a service a short PATH. Put the folders of docker and gh in front of it. The
	# Docker credential helper is in the folder of docker or in a Homebrew folder.
	local path="" dir
	for dir in "$(dirname "$(command -v docker)")" "$(dirname "$(command -v gh)")" /opt/homebrew/bin /usr/local/bin /usr/bin /bin /usr/sbin /sbin; do
		case ":$path:" in
		*":$dir:"*) ;;
		*) path="${path:+$path:}$dir" ;;
		esac
	done

	mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
	# With SHEPHERD_TOKEN, the LaunchAgent has the token, and the server prints it in its dashboard
	# link. So only you can read the two files.
	(
		umask 077
		cp "$TEMPLATE" "$PLIST"
		touch "$LOG"
	)
	chmod 600 "$PLIST" "$LOG"

	# For an item of an array, `plutil -replace` adds an item, so remove the item first.
	plutil -remove ProgramArguments.0 "$PLIST"
	plutil -insert ProgramArguments.0 -string "$ROOT/bin/shepherd-service.sh" "$PLIST"
	plutil -replace WorkingDirectory -string "$ROOT" "$PLIST"
	plutil -replace StandardOutPath -string "$LOG" "$PLIST"
	plutil -replace StandardErrorPath -string "$LOG" "$PLIST"
	plutil -replace EnvironmentVariables.PATH -string "$path" "$PLIST"
	# PORT and SHEPHERD_TOKEN are for bin/docker-run.sh. The others say where gh and docker keep their
	# settings, for a shell that sets them: launchd does not read your shell profile.
	local name
	for name in PORT SHEPHERD_TOKEN GH_CONFIG_DIR XDG_CONFIG_HOME DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG; do
		if [ -n "${!name:-}" ]; then
			plutil -replace "EnvironmentVariables.$name" -string "${!name}" "$PLIST"
		fi
	done

	case "$ROOT/" in
	"$HOME/Desktop/"* | "$HOME/Documents/"* | "$HOME/Downloads/"*)
		echo "macOS can keep a LaunchAgent out of the Desktop, Documents and Downloads folders. If the output shows \"Operation not permitted\", move this repository and run install again." >&2
		;;
	esac

	start_service
}

uninstall() {
	stop_service
	rm -f "$PLIST"
	echo "The LaunchAgent $LABEL is removed. The output stays in $LOG."
}

restart() {
	if [ ! -f "$PLIST" ]; then
		echo "The LaunchAgent is not installed. Run: ./bin/shepherd-service.sh install" >&2
		exit 1
	fi
	stop_service
	start_service
}

status() {
	if loaded; then
		echo "LaunchAgent $LABEL:"
		launchctl print "$DOMAIN/$LABEL" | grep -E $'^\t(state|pid|last exit code) = ' || true
	else
		echo "The LaunchAgent $LABEL is not loaded."
	fi
	local container
	container="$(docker ps --filter "name=^${CONTAINER_NAME}\$" --format '{{.Status}}, {{.Ports}}' 2>/dev/null || true)"
	echo "Container $CONTAINER_NAME: ${container:-not running}"
	echo "Output: $LOG"
}

# The command of the LaunchAgent. launchd starts it again each time it ends.
run() {
	echo "$(date '+%Y-%m-%d %H:%M:%S') Starting Shepherd."

	# At login, the LaunchAgent can start before Docker.
	local waiting=""
	until docker info >/dev/null 2>&1; do
		if [ -z "$waiting" ]; then
			echo "Waiting for Docker to start."
			waiting=1
		fi
		sleep 5
	done

	# After a run that did not stop cleanly, its container is still there, and bin/docker-run.sh
	# does not start while a container has the name.
	docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true

	# With job control, bin/docker-run.sh and its docker commands are one process group, so the stop
	# signal of launchd can go to all of them. `docker stop` then ends a container that the
	# signal did not end.
	set -m
	local child="" status=0
	stop() {
		if [ -n "$child" ]; then
			kill -TERM -- "-$child" 2>/dev/null || true
		fi
		docker stop "$CONTAINER_NAME" >/dev/null 2>&1 || true
	}
	trap stop TERM INT

	"$ROOT/bin/docker-run.sh" &
	child=$!
	wait "$child" || status=$?
	# A signal ends `wait` before bin/docker-run.sh has ended, so wait again.
	while kill -0 "$child" 2>/dev/null; do
		wait "$child" || status=$?
	done

	docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
	echo "$(date '+%Y-%m-%d %H:%M:%S') Shepherd stopped (exit code $status)."
	exit "$status"
}

case "${1:-}" in
install) install ;;
uninstall) uninstall ;;
restart) restart ;;
status) status ;;
run) run ;;
-h | --help)
	usage
	;;
*)
	usage >&2
	exit 2
	;;
esac
