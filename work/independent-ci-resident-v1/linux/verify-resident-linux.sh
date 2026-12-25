#!/bin/bash
# Read-only verification of the Linux half (DRAFT). Run as root in the node's WSL distribution (node profile
# wslDistribution): wsl -d <wslDistribution> -u root -- bash <this>
# Prints one JSON verdict; exit 0 only when every check passes. Writes nothing.
set -uo pipefail
export PATH=/usr/bin:/bin LANG=C LC_ALL=C
# B7-4b: the node's own name. Installed names are written in the new spelling (whimwren-*); a node under the old root
# keeps the old clued spelling, derived here. The brand is read from this script's own location, never from a switch.
case "${BASH_SOURCE[0]:-}" in /opt/whimwren-independent-ci/*) NODE_BRAND=whimwren ;; *) NODE_BRAND=clued ;; esac
nodeName() {  # nodeName <name written as whimwren-*> [brand]
  local n=$1 b=${2:-$NODE_BRAND}
  if [ "$b" = whimwren ]; then printf '%s' "$n"; return 0; fi
  printf '%s' "$n" | sed -e 's/Whimwren/Clued/g' -e 's/whimwren/clued/g' -e 's/WHIMWREN/CLUED/g'
}
# F5: the units this node installs (its own brand) and the patterns that see a unit of either brand.
UNITS="$(nodeName whimwren-ci-worker@.service) $(nodeName whimwren-ci-wsprep@.service) $(nodeName whimwren-ci-archive@.service)"
UNIT_PATTERNS="$(nodeName 'whimwren-ci-*@*.service' clued) whimwren-ci-*@*.service"
OPT=/opt/clued-independent-ci/resident-v1
# Upgrade channel (task 018da927): the frozen upgrade tool and the upgrade-ordinal record of what is live.
UPG=/opt/clued-independent-ci/upgrade-v2
CURRENT=/var/lib/clued-independent-ci/resident/upgrade/current.json
UPG_PINS='import json,hashlib,sys
m=json.load(open("/opt/clued-independent-ci/upgrade-v2/manifest.json")); fs=m["files"]
want={"/opt/clued-independent-ci/upgrade-v2/bin/clued-ci-upgrade-linux","/opt/clued-independent-ci/upgrade-v2/bin/clued-ci-sign-qualification-v2.mjs"}
sys.exit(not (m["contract"]=="whimwren.independent-ci.linux-upgrade-tool-manifest/1" and sorted(f["installedPath"] for f in fs)==sorted(want)
  and all(hashlib.sha256(open(f["installedPath"],"rb").read()).hexdigest()==f["sha256"] for f in fs)))'
GEN_OF='import json,sys
c=json.load(open(sys.argv[1])); g=c["upgradeOrdinal"]
assert c["contract"]=="whimwren.independent-ci.linux-upgrade-current/2" and type(g) is int and g>=1
print(g)'
ok=1; out=()
chk() { if eval "$2" >/dev/null 2>&1; then out+=("\"$1\":true"); else out+=("\"$1\":false"); ok=0; fi; }
chk root '[ "$(id -u)" = 0 ]'
chk systemd-pid1 '[ "$(cat /proc/1/comm)" = systemd ]'
chk docker-service 'systemctl is-active --quiet docker.service'
chk opt-owner 'stat -c %U:%G:%a "$OPT" | grep -qx root:root:755'
chk cgroup-v2 '[ -e /sys/fs/cgroup/cgroup.controllers ]'
chk pins 'python3.12 -I -c "import json,hashlib,sys;m=json.load(open(\"$OPT/manifest.json\"));sys.exit(any(hashlib.sha256(open(f[\"installedPath\"],\"rb\").read()).hexdigest()!=f[\"sha256\"] for f in m[\"files\"]))"'
for u in $UNITS; do
  chk "unit:$u" "stat -c %U:%G:%a /etc/systemd/system/$u | grep -qx root:root:644 && systemd-analyze verify /etc/systemd/system/$u"
  # The template units have no [Install] section, so systemd reports them "static" (exit 0); not enabled
  # means static (or disabled) and no enablement link anywhere under /etc/systemd.
  chk "not-enabled:$u" "case \"\$(systemctl is-enabled $u 2>/dev/null)\" in static|disabled) [ -z \"\$(find /etc/systemd -name '${u%@.service}@*' -type l)\" ];; *) false;; esac"
done
chk no-active-job '[ -z "$(systemctl list-units --plain --no-legend --state=active,activating $UNIT_PATTERNS)" ]'
chk upgrade-v2-owner '[ ! -L "$UPG" ] && [ ! -L "$UPG/bin" ] && [ "$(stat -c %U:%G:%a "$UPG" "$UPG/bin" | sort -u)" = root:root:755 ]'
chk upgrade-v2-pins 'python3.12 -I -c "$UPG_PINS"'
# The frozen tool verifies the live upgrade ordinal read-only: identities, contents, pins, roles, loadQualifiedPolicyV2.
chk upgrade-ordinal-current 'gen=$(python3.12 -I -c "$GEN_OF" "$CURRENT") && python3.12 -I "$UPG/bin/clued-ci-upgrade-linux" verify --upgrade-ordinal "$gen"'
chk old-runner-disabled '! systemctl is-enabled --quiet actions.runner.tdoljyj-cross-memory-system.whimwren-ci-home-linux-01.service'
status=$([ $ok = 1 ] && echo RESIDENT_LINUX_VERIFIED || echo RESIDENT_LINUX_VERIFICATION_FAILED)
echo "{\"status\":\"$status\",$(IFS=,; echo "${out[*]}")}"
[ $ok = 1 ]
