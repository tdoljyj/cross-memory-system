#!/bin/bash
# First install, host preparation of the resident distribution (WhimwrenResident-Linux), ROOT, idempotent: every step that is already
# as wanted is only checked. Run by windows/first-install-host.ps1 (elevated, P1) through
#   wsl.exe -d WhimwrenResident-Linux -u root --exec /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG=C LC_ALL=C HOME=/root \
#       /usr/bin/bash --noprofile --norc <this file> <debs dir> <debs list> <toolchain node tarball> <toolchain node sha256>
# It makes the host reinstall/linux/first-install.py's phase A expects (host_ready): systemd as PID 1, cgroup v2, docker.service active
# with the CONTAINERD image store, /usr/bin/python3.12 and /usr/bin/git, the toolchain node at its fixed path with the pinned sha256.
# It does NOT make the result key (reinstall/linux/tools/make-result-key.sh, run next by P1) and installs nothing of the Linux CI itself.
#
#   <debs dir>, <debs list>  the docker closure and python3.12 as .deb files (the prerequisite manifest's `debs`), staged and held to
#                     their sha256 by P1, and the list "<sha256>  <file name>" per line. Nothing is resolved or downloaded: the list is
#                     checked with sha256sum -c in that directory, then dpkg -i installs exactly those files (apt-get, even with
#                     --no-download, resolved against the image's lists and wanted the network: drill VM, 2026-11-16 12:58). python3.12
#                     comes from these files too (its source package at the version whose /usr/bin/python3.12 the fleet pins, one patch
#                     newer than the image's); git is the pinned Ubuntu image's own package.
#   <toolchain node tarball>  the official node-v<ver>-linux-x64.tar.xz as P1 staged it (its sha256 checked by P1 against the manifest);
#                     its bin/node must have <toolchain node sha256> (the template role policies' nodeExecutableSha256, from the kit).
#
# Docker's image store: an image ID means one thing, the containerd image store's `docker image inspect` .Id (the OCI index or manifest
# digest; Fable ruling 0e418483, r7 phase B, 2.1). The classic store is not supported. The role policies, the kit, the release asset
# role-image-<id>.tar.gz, phase B's check and the worker's all use that value, and the fleet's nodes run the containerd store. Docker
# Engine 29 defaults a new install to it; this does not rely on the default: /etc/docker/daemon.json is written with
# "features": {"containerd-snapshotter": true} (or, already there, must say so), and then only `docker info` decides: its driver status
# must name the containerd snapshotter.
#
# Exit 0 and last line {"status":"LINUX_HOST_READY",...}; exit 2 and {"status":"RESTART_THIS_DISTRIBUTION"} when systemd was just
# enabled (P1 then restarts ONLY this distribution, `wsl -t WhimwrenResident-Linux`, never `wsl --shutdown`, and runs this again);
# exit 1 and {"status":"REFUSED","code":...,"tail":...} otherwise (tail: the last lines the failing command wrote, JSON-escaped).
set -euo pipefail
umask 022
# B7-4b: the node's own name. Names written below are in the new spelling (whimwren-*); a node under the old root keeps
# the old clued spelling, derived here. The brand is read from this script's own location, never from a switch.
case "${BASH_SOURCE[0]:-}" in /opt/whimwren-independent-ci/*) NODE_BRAND=whimwren ;; *) NODE_BRAND=clued ;; esac
nodeName() {  # nodeName <name written as whimwren-*> [brand]
  local n=$1 b=${2:-$NODE_BRAND}
  if [ "$b" = whimwren ]; then printf '%s' "$n"; return 0; fi
  printf '%s' "$n" | sed -e 's/Whimwren/Clued/g' -e 's/whimwren/clued/g' -e 's/WHIMWREN/CLUED/g'
}
refuse() { echo "{\"status\":\"REFUSED\",\"code\":\"$1\"}"; exit 1; }
# a refusal with the failing command's output tail (stderr and stdout, 25 lines), escaped for JSON
refuse_tail() {
  local t
  t=$(tail -n 25 "$2" 2>/dev/null | /usr/bin/python3.12 -I -c 'import json,sys; print(json.dumps(sys.stdin.read()))' 2>/dev/null || echo '""')
  echo "{\"status\":\"REFUSED\",\"code\":\"$1\",\"tail\":$t}"; exit 1
}
[ "$(id -u)" = 0 ] || refuse ROOT_REQUIRED
[ "$#" = 4 ] || refuse USAGE
DEBS=$1; LIST=$2; NODE_TGZ=$3; NODE_SHA=$4
[[ "$NODE_SHA" =~ ^[0-9a-f]{64}$ ]] || refuse TOOLCHAIN_NODE_SHA_SHAPE
[ -d "$DEBS" ] && [ ! -L "$DEBS" ] || refuse DEBS_DIRECTORY_MISSING
[ -f "$LIST" ] && [ ! -L "$LIST" ] || refuse DEBS_LIST_MISSING
[ -f "$NODE_TGZ" ] && [ ! -L "$NODE_TGZ" ] || refuse TOOLCHAIN_NODE_TARBALL_MISSING
export DEBIAN_FRONTEND=noninteractive
NODE=/var/lib/clued-independent-ci/toolchain-build-legacy-v1/node
DAEMON=/etc/docker/daemon.json
# the boot clock step 4 waits on
UPTIME=/proc/uptime
LOG=$(mktemp "/root/$(nodeName whimwren-first-host-prep)-XXXX.log")

# 1. systemd as PID 1 (the WSL boot setting; a change needs a restart of this distribution only)
if [ "$(cat /proc/1/comm)" != systemd ]; then
  if ! grep -qxE 'systemd=true' /etc/wsl.conf 2>/dev/null; then
    if [ -e /etc/wsl.conf ]; then
      grep -qE '^\[boot\]' /etc/wsl.conf && refuse WSL_CONF_HAS_A_BOOT_SECTION_WITHOUT_SYSTEMD_TRUE
      printf '\n[boot]\nsystemd=true\n' >> /etc/wsl.conf
    else
      printf '[boot]\nsystemd=true\n' > /etc/wsl.conf
    fi
  fi
  echo '{"status":"RESTART_THIS_DISTRIBUTION","windows":"wsl -t WhimwrenResident-Linux","never":"wsl --shutdown"}'; exit 2
fi
# 2. cgroup v2 (unified hierarchy)
[ -e /sys/fs/cgroup/cgroup.controllers ] || refuse CGROUP_V2_REQUIRED

# 3. the pinned .debs (the docker closure, python3.12): every listed file exactly as pinned, then dpkg -i of exactly those files
#    (once; found installed at the listed versions, only checked). The list's names are plain .deb file names; nothing else in the directory is used.
grep -qvE '^[0-9a-f]{64}  [A-Za-z0-9][A-Za-z0-9._+~-]{0,200}\.deb$' "$LIST" && refuse DEBS_LIST_SHAPE
[ "$(grep -c . "$LIST")" -ge 1 ] || refuse DEBS_LIST_EMPTY
(cd "$DEBS" && sha256sum --quiet --strict -c "$LIST") >"$LOG" 2>&1 || refuse_tail DEBS_NOT_THE_PINNED_FILES "$LOG"
mapfile -t FILES < <(cut -d' ' -f3- "$LIST")
# the runner slots' rootless-docker packages (the manifest's target "runner-host": uidmap, slirp4netns, rootlesskit and their
# libraries) are not this distribution's: linux/bin/whimwren-runner-slots --prepare-host installs them into the slot's own distribution
# (cbe653ca step 4; test_runner_slot_linux.py and test-bootstrap.ps1 hold this list equal to the manifest's)
RUNNER_HOST_PACKAGES=(libslirp0 libsubid4 rootlesskit slirp4netns uidmap)
KEEP=()
for f in "${FILES[@]}"; do
  pkg=$(dpkg-deb -f "$DEBS/$f" Package) || refuse_tail "DEB_UNREADABLE:$f" "$LOG"
  case " ${RUNNER_HOST_PACKAGES[*]} " in *" $pkg "*) ;; *) KEEP+=("$f") ;; esac
done
FILES=("${KEEP[@]}")
[ "${#FILES[@]}" -ge 1 ] || refuse DEBS_LIST_EMPTY
missing=0
for f in "${FILES[@]}"; do
  pkg=$(dpkg-deb -f "$DEBS/$f" Package) || refuse_tail "DEB_UNREADABLE:$f" "$LOG"
  ver=$(dpkg-deb -f "$DEBS/$f" Version) || refuse_tail "DEB_UNREADABLE:$f" "$LOG"
  have=$(dpkg-query -W -f='${Status} ${Version}' "$pkg" 2>/dev/null || true)
  [ "$have" = "install ok installed $ver" ] || missing=1
done
if [ "$missing" = 1 ]; then
  paths=(); for f in "${FILES[@]}"; do paths+=("$DEBS/$f"); done
  dpkg -i --force-confold "${paths[@]}" >"$LOG" 2>&1 || refuse_tail DPKG_INSTALL_FAILED "$LOG"
  [ -z "$(dpkg --audit 2>&1)" ] || { dpkg --audit >"$LOG" 2>&1; refuse_tail DPKG_AUDIT_NOT_CLEAN "$LOG"; }
  for f in "${FILES[@]}"; do
    pkg=$(dpkg-deb -f "$DEBS/$f" Package); ver=$(dpkg-deb -f "$DEBS/$f" Version)
    [ "$(dpkg-query -W -f='${Status} ${Version}' "$pkg")" = "install ok installed $ver" ] || refuse "DEB_NOT_THE_PINNED_VERSION:$pkg"
  done
fi
[ -x /usr/bin/python3.12 ] && [ -x /usr/bin/git ] && [ -x /usr/bin/docker ] || refuse EXECUTABLES_MISSING

# 4. docker: systemd's manager answering first, then the containerd image store, then enabled and active
#    On a cold boot of this distribution systemd may not answer yet (its bus not up), and every systemctl below would fail on that
#    alone (task 87d330d0, 1.1 item 3). So first, read only: the manager's Version, once a second, for at most 180 seconds on the boot
#    clock (UPTIME above; bash's SECONDS is the wall clock, which a suspended guest steps), whatever made a query fail (its message
#    is never read). Then SYSTEMCTL_FAILED, the scene on stderr first as docker_ready writes it (reinstall/linux/first-install.py):
#    the long parts first, the last query's own message and a short block after them, and the code last.
sd_limit=180 sd_mark=0 sd_marked=$SECONDS sd_now=0 sd_t0=0 sd_rem=0
sd_clock() { local s; if { IFS=. read -r s _ <"$UPTIME"; } 2>/dev/null && [[ $s =~ ^[0-9]+$ ]]; then sd_now=$s sd_mark=$s sd_marked=$SECONDS; else sd_now=$((sd_mark + SECONDS - sd_marked)); fi; }
sd_clock; sd_t0=$sd_now
while :; do
  sd_clock; sd_rem=$((sd_limit - (sd_now - sd_t0)))
  if [ "$sd_rem" -le 0 ]; then
    {
      echo "systemd_wait: SYSTEMCTL_FAILED; the scene:"
      echo "-- journalctl -b 0, its last 40 lines:"
      { timeout --signal=KILL 10s journalctl -b 0 -o short-monotonic --no-pager || echo "(journalctl: exit $?)"; } | tail -n 40
      echo "-- ps, its first 25 lines:"
      { timeout --signal=KILL 10s ps -eo pid,ppid,etimes,stat,comm --sort=start_time || echo "(ps: exit $?)"; } | head -n 25
      echo "-- dmesg, its last 15 lines:"
      { timeout --signal=KILL 10s dmesg || echo "(dmesg: exit $?)"; } | tail -n 15
      timeout --signal=KILL 10s systemctl show -p ActiveState,SubState,Result,Job docker.service || echo "(systemctl show: exit $?)"
      { timeout --signal=KILL 10s systemctl list-jobs --no-legend || echo "(systemctl list-jobs: exit $?)"; } | head -n 20
      timeout --signal=KILL 10s systemctl is-system-running || echo "(systemctl is-system-running: exit $?)"
      echo "-- the last query's stderr:"; tail -n 3 "$LOG" 2>/dev/null || :
      echo "uptime=$(timeout --signal=KILL 10s cat "$UPTIME" 2>&1 || echo "(cat: exit $?)")"
      if [ -S /run/systemd/private ]; then echo private=socket; elif [ -e /run/systemd/private ]; then echo private=not-a-socket; else echo private=absent; fi
      echo "pid1=$(timeout --signal=KILL 10s sed -n 's/^State:[[:space:]]*//p' /proc/1/status 2>&1 || echo "(sed: exit $?)")"
      sd_v=$(timeout --signal=KILL 10s free -m 2>&1) && sd_v=$(printf '%s\n' "$sd_v" | awk '/^Mem:/ { print $7 }') || sd_v="(free: exit $?)"
      echo "mem=$sd_v"
      sd_p=; for sd_k in cpu memory io; do sd_v=$(timeout --signal=KILL 10s sed -n 's/^some avg10=\([0-9.]*\).*/\1/p' "/proc/pressure/$sd_k" 2>/dev/null) && [ -n "$sd_v" ] || sd_v='?'; sd_p="$sd_p${sd_p:+ }$sd_k:$sd_v"; done
      echo "psi=$sd_p"
      echo "systemd_wait: SYSTEMCTL_FAILED after $((sd_now - sd_t0))s"
    } >&2 || :
    refuse SYSTEMCTL_FAILED
  fi
  timeout --signal=KILL "${sd_rem}s" systemctl show --property=Version >/dev/null 2>"$LOG" && break
  sleep 1 || :
done
want_daemon='{"features":{"containerd-snapshotter":true}}'
if [ -e "$DAEMON" ]; then
  /usr/bin/python3.12 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d.get("features",{}).get("containerd-snapshotter") is True else 1)' "$DAEMON" \
    || refuse DOCKER_DAEMON_JSON_NOT_THE_CONTAINERD_STORE
else
  install -d -o root -g root -m 0755 /etc/docker
  printf '%s\n' "$want_daemon" > "$DAEMON"
  systemctl restart docker.service >"$LOG" 2>&1 || true
fi
systemctl enable docker.service >"$LOG" 2>&1 || refuse_tail DOCKER_ENABLE_FAILED "$LOG"
[ "$(systemctl is-active docker.service)" = active ] || systemctl start docker.service >"$LOG" 2>&1 || refuse_tail DOCKER_START_FAILED "$LOG"
driver=$(docker info --format '{{.Driver}}' 2>"$LOG") || refuse_tail DOCKER_INFO_FAILED "$LOG"
status=$(docker info --format '{{json .DriverStatus}}' 2>"$LOG") || refuse_tail DOCKER_INFO_FAILED "$LOG"
case "$status" in *io.containerd.snapshotter*) ;; *) refuse "DOCKER_NOT_THE_CONTAINERD_STORE:$driver" ;; esac

# 5. the toolchain node at its fixed path (root-owned, not writable by others), with the pinned sha256
if [ -e "$NODE" ]; then
  [ "$(sha256sum "$NODE" | cut -d' ' -f1)" = "$NODE_SHA" ] || refuse TOOLCHAIN_NODE_PRESENT_NOT_THE_PINNED_ONE
else
  T=$(mktemp -d "/root/$(nodeName whimwren-first-host-node)-XXXX")
  tar -xJf "$NODE_TGZ" -C "$T" --wildcards --no-anchored 'bin/node' >"$LOG" 2>&1 || { rm -rf "$T"; refuse_tail TOOLCHAIN_NODE_EXTRACT_FAILED "$LOG"; }
  found=$(find "$T" -path '*/bin/node' -type f)
  [ "$(printf '%s\n' "$found" | grep -c .)" = 1 ] || { rm -rf "$T"; refuse TOOLCHAIN_NODE_NOT_ONE_IN_THE_TARBALL; }
  [ "$(sha256sum "$found" | cut -d' ' -f1)" = "$NODE_SHA" ] || { rm -rf "$T"; refuse TOOLCHAIN_NODE_NOT_THE_PINNED_ONE; }
  [ -e /var/lib/clued-independent-ci ] || install -d -o root -g root -m 0700 /var/lib/clued-independent-ci
  install -d -o root -g root -m 0755 /var/lib/clued-independent-ci/toolchain-build-legacy-v1
  install -o root -g root -m 0755 "$found" "$NODE"
  rm -rf "$T"
fi
for d in /var/lib/clued-independent-ci /var/lib/clued-independent-ci/toolchain-build-legacy-v1; do
  [ -d "$d" ] && [ ! -L "$d" ] && [ "$(stat -c %u "$d")" = 0 ] && [ $(( 0$(stat -c %a "$d") & 022 )) = 0 ] || refuse "TOOLCHAIN_DIRECTORY_NOT_ROOT_PROTECTED:$d"
done
[ ! -L "$NODE" ] && [ "$(stat -c %u "$NODE")" = 0 ] && [ $(( 0$(stat -c %a "$NODE") & 022 )) = 0 ] || refuse TOOLCHAIN_NODE_NOT_ROOT_PROTECTED
rm -f "$LOG"

echo "{\"status\":\"LINUX_HOST_READY\",\"dockerDriver\":\"$driver\",\"toolchainNodeSha256\":\"$NODE_SHA\",\"debs\":${#FILES[@]},\"python\":\"$(/usr/bin/python3.12 -c 'import platform; print(platform.python_version())')\",\"git\":\"$(git --version | cut -d' ' -f3)\"}"
