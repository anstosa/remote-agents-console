#!/usr/bin/env bash
set -Eeuo pipefail

tmux_binary="${1:?pass the host tmux executable}"
socket_directory="${2:?pass the host socket directory}"
placement="${3:-ordinary}"
socket="$socket_directory/default"

# refuse an unknown placement mode before reaching the selected socket
if [[ "$placement" != ordinary && "$placement" != managed && "$placement" != check-managed ]]; then
  printf 'unknown host tmux placement mode\n' >&2
  exit 1
fi

# select only the configured host socket
unset TMUX TMUX_PANE

# query the existing server without starting one
server_pid() {
  "$tmux_binary" -N -S "$socket" display-message -p '#{pid}'
}

# check the kernel membership of the exact server answering this socket
require_managed_server() {
  local pid="$1" cgroup current
  # refuse malformed or exited server observations
  if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && cgroup="$(<"/proc/$pid/cgroup")" &&
    [[ "$cgroup" == 0::/*/rac-managed-omx.slice/* || "$cgroup" == 0::/rac-managed-omx.slice/* ]] &&
    current="$(server_pid 2>/dev/null)" && [[ "$current" == "$pid" ]]; then
    return 0
  fi
  printf 'host tmux server is outside the required rac-managed-omx.slice. Use a new socket or stop the old server after its sessions are finished.\n' >&2
  return 1
}

# check the selected server before changing its options or installing recovery
if [[ "$placement" == managed || "$placement" == check-managed ]]; then
  # a live server can only keep the placement that it already has
  if pid="$(server_pid 2>/dev/null)"; then
    require_managed_server "$pid"
  fi
  # the installer preflight may never start a server
  if [[ "$placement" == check-managed ]]; then
    exit 0
  fi
fi

# create private socket storage without replacing existing mounts
# keep the caller's file permissions for agent processes
(umask 077; mkdir -p -- "$socket_directory")
# reuse live servers or recover stale sockets through tmux's startup lock
if [[ "$placement" == ordinary ]]; then
  exec "$tmux_binary" -S "$socket" start-server \; set-option -s exit-empty off
fi
"$tmux_binary" -S "$socket" start-server \; set-option -s exit-empty off
# verify the server actually selected after tmux finishes its startup handshake
pid="$(server_pid)"
require_managed_server "$pid"
