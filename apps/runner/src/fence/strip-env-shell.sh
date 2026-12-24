#!/bin/sh
# The shell OpenCode runs an agent's commands through (BOS-4439). OpenCode starts every command with $SHELL; the runner
# points $SHELL here and names the real shell in BOSSMAN_REAL_SHELL and the variables to keep from the command in
# BOSSMAN_STRIP_NAMES (names only, space separated). The names are taken out of the environment, then the real shell
# starts with the same arguments, so `bash`, `sh -c`, `env`, `xargs` and `nohup` inside the command inherit none of them.
# The program itself keeps its model login: it was started before this script ran.
# A missing real shell stops the command with a message rather than starting it with the login still set.
real="${BOSSMAN_REAL_SHELL:-}"
if [ -z "$real" ] || [ ! -x "$real" ]; then
  echo "strip-env-shell: no usable real shell, so the command was not started" >&2
  exit 126
fi
for name in ${BOSSMAN_STRIP_NAMES:-}; do
  case "$name" in
    *[!A-Za-z0-9_]* | "") ;;
    *) unset "$name" ;;
  esac
done
SHELL="$real"
export SHELL
exec "$real" "$@"
