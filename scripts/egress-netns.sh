#!/usr/bin/env bash
# Root-only network-namespace egress for swarm lanes.
#
# Each lane i (1..N) gets its own network namespace `swarm-lane-i`, connected to
# the host through a veth pair (host 10.200.i.1, lane 10.200.i.2), with its own
# WireGuard interface brought up inside the namespace from a per-lane WARP
# profile. The orchestrator reaches the lane's OpenCode server over the veth
# (lanes.listenHost=0.0.0.0, lanes.connectHosts=["10.200.1.2", ...]).
#
# Requirements: root, iproute2 (`ip`), wireguard-tools (`wg-quick`), iptables,
# wgcf (to create per-lane WARP profiles), and kernel WireGuard support.
#
# Usage:
#   sudo scripts/egress-netns.sh profiles [N]          # create missing WARP profiles (wgcf, no root needed)
#   sudo scripts/egress-netns.sh up [N] [PROFILE_DIR]  # default N=2, PROFILE_DIR=.swarm/egress/netns/profiles
#   sudo scripts/egress-netns.sh status [N]
#   sudo scripts/egress-netns.sh down [N]
#
# Then merge this into .swarm/config.json (the `up` command prints it):
#   "lanes": {
#     "count": 2,
#     "listenHost": "0.0.0.0",
#     "connectHosts": ["10.200.1.2", "10.200.2.2"],
#     "laneExec": [["ip","netns","exec","swarm-lane-1"], ["ip","netns","exec","swarm-lane-2"]]
#   }
#
# Note: the host needs IP forwarding and NAT for the lane namespace to reach the
# WARP endpoint on the first hop; traffic then exits through each lane's own
# WireGuard tunnel. `down` removes namespaces, veths, wg configs and rules.

set -euo pipefail

BASE_DIR="${SWARM_EGRESS_DIR:-$PWD/.swarm/egress/netns}"
PROFILE_DIR_DEFAULT="$BASE_DIR/profiles"
NETNS_PREFIX="swarm-lane"
HOST_IF_PREFIX="vswh"
LANE_IF_PREFIX="vswl"
SUBNET_PREFIX="10.200"

usage() {
  sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
}

require_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    echo "error: this command must be run as root (sudo)" >&2
    exit 1
  fi
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "error: '$1' is required but not found in PATH" >&2
    exit 1
  }
}

ns_name() { echo "${NETNS_PREFIX}-$1"; }
wg_name() { echo "${NETNS_PREFIX}-$1"; }
host_ip() { echo "${SUBNET_PREFIX}.$1.1"; }
lane_ip() { echo "${SUBNET_PREFIX}.$1.2"; }
host_if() { echo "${HOST_IF_PREFIX}-$1"; }
lane_if() { echo "${LANE_IF_PREFIX}-$1"; }

make_profiles() {
  local n="$1" dir="${2:-$PROFILE_DIR_DEFAULT}"
  require_cmd wgcf
  mkdir -p "$dir"
  chmod 700 "$dir"
  for ((i = 1; i <= n; i++)); do
    local work="$dir/lane-$i"
    local out="$dir/lane-$i.conf"
    if [[ -f "$out" ]]; then
      echo "profile lane-$i exists: $out"
      continue
    fi
    echo "registering WARP profile lane-$i ..."
    mkdir -p "$work"
    (
      cd "$work"
      wgcf register --accept-tos >/dev/null
      wgcf generate >/dev/null
    )
    cp "$work/wgcf-profile.conf" "$out"
    chmod 600 "$out"
    echo "  wrote $out"
  done
}

install_wg_config() {
  local i="$1" profile="$2"
  local name
  name="$(wg_name "$i")"
  if [[ ! -f "$profile" ]]; then
    echo "error: missing profile $profile (run 'profiles [N]' first)" >&2
    exit 1
  fi
  mkdir -p /etc/wireguard
  # Strip DNS so wg-quick never depends on resolvconf inside the namespace.
  grep -vE '^[[:space:]]*DNS[[:space:]]*=' "$profile" >"/etc/wireguard/$name.conf"
  chmod 600 "/etc/wireguard/$name.conf"
}

up_lanes() {
  local n="$1" profile_dir="$2"
  require_root
  require_cmd ip
  require_cmd wg-quick
  require_cmd iptables

  sysctl -q -w net.ipv4.ip_forward=1

  for ((i = 1; i <= n; i++)); do
    local ns hif lif hip lip wgname
    ns="$(ns_name "$i")"
    hif="$(host_if "$i")"
    lif="$(lane_if "$i")"
    hip="$(host_ip "$i")"
    lip="$(lane_ip "$i")"
    wgname="$(wg_name "$i")"

    if ! ip netns list | awk '{print $1}' | grep -qx "$ns"; then
      ip netns add "$ns"
    fi
    if ! ip link show "$hif" >/dev/null 2>&1; then
      ip link add "$hif" type veth peer name "$lif"
      ip link set "$lif" netns "$ns"
      ip addr add "$hip/30" dev "$hif"
      ip link set "$hif" up
    fi
    ip netns exec "$ns" ip link set lo up
    if ! ip netns exec "$ns" ip addr show dev "$lif" | grep -q "$lip/30"; then
      ip netns exec "$ns" ip addr add "$lip/30" dev "$lif"
    fi
    ip netns exec "$ns" ip link set "$lif" up

    # Fallback default via the host veth (metric 200) so wg-quick can reach the
    # WireGuard endpoint before/while the tunnel routing table is installed.
    if ! ip netns exec "$ns" ip route show default | grep -q "via $hip"; then
      ip netns exec "$ns" ip route add default via "$hip" metric 200 || true
    fi

    # Host NAT + forwarding for the lane subnet.
    iptables -t nat -C POSTROUTING -s "${SUBNET_PREFIX}.0.0/16" -j MASQUERADE 2>/dev/null ||
      iptables -t nat -A POSTROUTING -s "${SUBNET_PREFIX}.0.0/16" -j MASQUERADE
    iptables -C FORWARD -i "$hif" -j ACCEPT 2>/dev/null ||
      iptables -A FORWARD -i "$hif" -j ACCEPT
    iptables -C FORWARD -o "$hif" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null ||
      iptables -A FORWARD -o "$hif" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT

    install_wg_config "$i" "$profile_dir/lane-$i.conf"
    if ! ip netns exec "$ns" wg show "$wgname" >/dev/null 2>&1; then
      echo "bringing up WireGuard $wgname inside $ns ..."
      ip netns exec "$ns" wg-quick up "$wgname"
    fi
    echo "lane-$i ready: netns=$ns connect=$(ip netns exec "$ns" wg show "$wgname" 2>/dev/null >/dev/null && echo "$lip")"
  done

  echo
  echo "Add to .swarm/config.json:"
  echo '"lanes": {'
  echo "  \"count\": $n,"
  echo '  "listenHost": "0.0.0.0",'
  printf '  "connectHosts": ['
  for ((i = 1; i <= n; i++)); do
    [[ "$i" -gt 1 ]] && printf ', '
    printf '"%s"' "$(lane_ip "$i")"
  done
  printf '],\n'
  printf '  "laneExec": ['
  for ((i = 1; i <= n; i++)); do
    [[ "$i" -gt 1 ]] && printf ', '
    printf '["ip","netns","exec","%s"]' "$(ns_name "$i")"
  done
  printf ']\n'
  echo '}'
}

down_lanes() {
  local n="$1"
  require_root
  require_cmd ip
  for ((i = 1; i <= n; i++)); do
    local ns hif wgname
    ns="$(ns_name "$i")"
    hif="$(host_if "$i")"
    wgname="$(wg_name "$i")"
    if ip netns list | awk '{print $1}' | grep -qx "$ns"; then
      if ip netns exec "$ns" wg show "$wgname" >/dev/null 2>&1; then
        ip netns exec "$ns" wg-quick down "$wgname" 2>/dev/null || true
      fi
      ip netns del "$ns" 2>/dev/null || true
    fi
    ip link del "$hif" 2>/dev/null || true
    rm -f "/etc/wireguard/$wgname.conf"
    iptables -D FORWARD -i "$hif" -j ACCEPT 2>/dev/null || true
    iptables -D FORWARD -o "$hif" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || true
  done
  iptables -t nat -D POSTROUTING -s "${SUBNET_PREFIX}.0.0/16" -j MASQUERADE 2>/dev/null || true
  echo "removed $n lane namespace(s)"
}

status_lanes() {
  local n="$1"
  for ((i = 1; i <= n; i++)); do
    local ns wgname
    ns="$(ns_name "$i")"
    wgname="$(wg_name "$i")"
    if ip netns list | awk '{print $1}' | grep -qx "$ns"; then
      local hs
      hs="$(ip netns exec "$ns" wg show "$wgname" 2>/dev/null | head -n 4 | tr '\n' ';' || true)"
      echo "lane-$i: netns=$ns veth=$(host_if "$i")->$(lane_ip "$i") wg=${hs:-down}"
    else
      echo "lane-$i: netns $ns not present"
    fi
  done
}

cmd="${1:-}"
shift || true
case "$cmd" in
  profiles)
    make_profiles "${1:-2}" "${2:-$PROFILE_DIR_DEFAULT}"
    ;;
  up)
    up_lanes "${1:-2}" "${2:-$PROFILE_DIR_DEFAULT}"
    ;;
  down)
    down_lanes "${1:-${SWARM_LANE_COUNT:-2}}"
    ;;
  status)
    require_root
    require_cmd ip
    status_lanes "${1:-${SWARM_LANE_COUNT:-2}}"
    ;;
  -h|--help|help|"")
    usage
    ;;
  *)
    echo "error: unknown command '$cmd'" >&2
    usage >&2
    exit 2
    ;;
esac
