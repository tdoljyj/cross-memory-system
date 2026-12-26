#!/usr/bin/env bash
set -euo pipefail

SITE="home"
RUNNER_NAME=""
REPOSITORY_URL="https://github.com/tdoljyj/cross-memory-system"
ROOT="${HOME}/actions-runner"
RUNNER_VERSION="2.339.1"
RUNNER_SHA256="54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f"
REPLACE=0
PRINT_LABELS=0
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILES_FILE="${SCRIPT_DIR}/node-profiles.json"

usage() {
  cat <<'EOF'
Usage:
  bootstrap-linux-runner.sh [--site home|company|other] [--runner-name NAME]
                            [--root PATH] [--repository URL] [--replace]
                            [--print-labels]

A second runner on the same host needs its own --runner-name and --root, for
example:
  bootstrap-linux-runner.sh --site company --runner-name whimwren-ci-company-linux-02 \
    --root "$HOME/actions-runner-02"

The registration labels are not given here: they are read from the runner's
entry in node-profiles.json (required_custom_labels, capabilities, site-<site>
and the route label). A runner name that node-profiles.json does not list is
refused. --print-labels prints those labels, comma separated, and exits without
downloading or registering anything.

The script expects a non-root Linux user with sudo, systemd, Git, curl,
tar, sha256sum, and a working native Docker Engine accessible to the user.
EOF
}

# The first python3/python on PATH that actually runs (a store app execution alias may answer first).
python_command() {
  local candidate
  for candidate in python3 python; do
    # An app execution alias (or any non-working shim) may sit on PATH; take the first interpreter that runs.
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys' >/dev/null 2>&1; then
      command -v "$candidate"
      return 0
    fi
  done
  echo "python3 is required to read ${PROFILES_FILE}." >&2
  return 1
}

# Labels for a runner name, from node-profiles.json only: the same rule as
# scripts/ci/runner-jit/worker.ts slotTable (required_custom_labels without the
# OS label, capabilities, site-<site>, route label; deduplicated in that order).
runner_labels() {
  local python_bin
  python_bin="$(python_command)" || return 1
  "$python_bin" - "$PROFILES_FILE" "$1" <<'PY'
import json
import sys

profiles_path, runner_name = sys.argv[1], sys.argv[2]
try:
    with open(profiles_path, encoding="utf-8") as handle:
        data = json.load(handle)
except OSError as error:
    sys.stderr.write(f"Cannot read node-profiles.json: {error}\n")
    sys.exit(2)

found = None
for host in data.get("hosts", []):
    entries = [host.get("windows_runner"), host.get("linux_runner"), *host.get("additional_linux_runners", [])]
    for runner in entries:
        if not runner or (runner.get("state") or host.get("state")) == "retired":
            continue
        if runner.get("name") == runner_name:
            found = (host, runner)
if found is None:
    sys.stderr.write(f"Runner {runner_name} is not an active entry of {profiles_path}.\n")
    sys.exit(3)

host, runner = found
profile = data.get("runner_profiles", {}).get(runner.get("profile", ""))
if not profile:
    sys.stderr.write(f"Unknown runner profile {runner.get('profile')!r} for runner {runner_name}.\n")
    sys.exit(3)

labels = []
for label in [
    *[label for label in profile.get("required_custom_labels", []) if label != profile.get("os")],
    *(runner.get("capabilities") or []),
    f"site-{host.get('site')}",
]:
    if label not in labels:
        labels.append(label)
route_label = runner.get("route_label")
if isinstance(route_label, str) and route_label and route_label not in labels:
    labels.append(route_label)
print(",".join(labels))
PY
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --site) SITE="$2"; shift 2 ;;
    --name|--runner-name) RUNNER_NAME="$2"; shift 2 ;;
    --root) ROOT="$2"; shift 2 ;;
    --repository) REPOSITORY_URL="$2"; shift 2 ;;
    --replace) REPLACE=1; shift ;;
    --print-labels) PRINT_LABELS=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$SITE" in home|company|other) ;; *) echo "Invalid site: $SITE" >&2; exit 2 ;; esac
[ -n "$RUNNER_NAME" ] || RUNNER_NAME="whimwren-ci-${SITE}-linux-01"

labels="$(runner_labels "$RUNNER_NAME")"
if [ "$PRINT_LABELS" -eq 1 ]; then
  printf '%s\n' "$labels"
  exit 0
fi

if [ "$(id -u)" -eq 0 ]; then
  echo "Run this bootstrap as the intended runner user, not root." >&2
  exit 1
fi

for command in git curl tar sha256sum systemctl sudo docker; do
  command -v "$command" >/dev/null || { echo "Missing required command: $command" >&2; exit 1; }
done

[ "$(uname -s)" = "Linux" ] || { echo "Linux is required." >&2; exit 1; }
[ "$(uname -m)" = "x86_64" ] || { echo "x86_64 is required." >&2; exit 1; }
systemctl is-system-running >/dev/null 2>&1 || { echo "systemd is not running." >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "Native Docker Engine is not usable by $(whoami)." >&2; exit 1; }
id -nG | tr ' ' '\n' | grep -qx docker || { echo "Runner user must belong to the docker group." >&2; exit 1; }
sudo -v

mkdir -p "$ROOT"
if [ -f "$ROOT/.runner" ] && [ "$REPLACE" -ne 1 ]; then
  echo "Runner is already configured at $ROOT. Use --replace only for an intentional re-registration." >&2
  exit 1
fi

asset="actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz"
url="https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/${asset}"
archive="$ROOT/$asset"

echo "Downloading GitHub Actions runner v$RUNNER_VERSION..."
curl -L --fail --retry 3 --connect-timeout 15 "$url" -o "$archive"
actual="$(sha256sum "$archive" | awk '{print $1}')"
[ "$actual" = "$RUNNER_SHA256" ] || {
  echo "Runner SHA-256 mismatch. Expected $RUNNER_SHA256, got $actual" >&2
  exit 1
}

tar xzf "$archive" -C "$ROOT"
"$ROOT/bin/Runner.Listener" --version | grep -Fx "$RUNNER_VERSION" >/dev/null

# --replace on a configured root (for example the Whimwren rename of clued-ci-company-linux-02): config.sh refuses a
# configured root, so the runner configured there is retired first: its service stopped and uninstalled (with the
# containment drop-in), then unregistered with a one-time removal token, or, without one, its local registration files
# moved aside so the old GitHub registration stays offline until it is removed in Settings > Actions > Runners.
if [ -f "$ROOT/.runner" ]; then
  old_unit=""
  [ -f "$ROOT/.service" ] && old_unit="$(head -n 1 "$ROOT/.service")"
  (
    cd "$ROOT"
    sudo ./svc.sh stop || true
    sudo ./svc.sh uninstall || true
  )
  if [ -n "$old_unit" ] && [ -d "/etc/systemd/system/${old_unit}.d" ]; then
    # A runner installed before the rename carries the clued drop-in; one installed since carries the whimwren one.
    sudo rm -f "/etc/systemd/system/${old_unit}.d/20-whimwren-process-containment.conf" \
      "/etc/systemd/system/${old_unit}.d/20-clued-process-containment.conf"
    sudo rmdir "/etc/systemd/system/${old_unit}.d" 2>/dev/null || true
    sudo systemctl daemon-reload
  fi
  printf 'Paste a one-time removal token for the runner configured at %s (Enter to skip): ' "$ROOT"
  IFS= read -r -s removal_token
  printf '\n'
  if [ -n "$removal_token" ]; then
    (
      cd "$ROOT"
      ./config.sh remove --token "$removal_token"
    )
  else
    aside="$ROOT/.replaced-$(date +%s)"
    mkdir -p "$aside"
    for file in .runner .credentials .credentials_rsaparams .service; do
      [ -e "$ROOT/$file" ] && mv "$ROOT/$file" "$aside/"
    done
    echo "No removal token: the old registration stays on GitHub (offline) until removed in Settings > Actions > Runners; its local files are in $aside."
  fi
  unset removal_token
fi

printf 'Paste the one-time GitHub runner registration token: '
IFS= read -r -s token
printf '\n'
[ -n "$token" ] || { echo "Registration token was empty." >&2; exit 1; }

args=(--unattended --url "$REPOSITORY_URL" --token "$token" --name "$RUNNER_NAME" --labels "$labels" --work _work)
[ "$REPLACE" -eq 1 ] && args+=(--replace)

(
  cd "$ROOT"
  ./config.sh "${args[@]}"
)
unset token

(
  cd "$ROOT"
  sudo ./svc.sh install "$(whoami)"
)
unit="$(systemctl list-unit-files 'actions.runner.*.service' --no-legend | awk -v n="$RUNNER_NAME" '$1 ~ n {print $1; exit}')"
[ -n "$unit" ] || { echo "Unable to resolve the installed runner service." >&2; exit 1; }

dropin_dir="/etc/systemd/system/${unit}.d"
dropin_path="${dropin_dir}/20-whimwren-process-containment.conf"
sudo install -d -m 0755 "$dropin_dir"
printf '%s\n' '[Service]' 'KillMode=control-group' | sudo tee "$dropin_path" >/dev/null
sudo systemctl daemon-reload
sudo systemctl start "$unit"
sudo systemctl is-enabled --quiet "$unit"
sudo systemctl is-active --quiet "$unit"
[ "$(systemctl show -p KillMode --value "$unit")" = "control-group" ] || {
  echo "Runner service containment hardening did not take effect for $unit." >&2
  exit 1
}

echo "Bootstrap complete."
echo "Runner: $RUNNER_NAME"
echo "Labels: $labels"
echo "Service: $unit"
echo "Docker: $(docker info --format 'Server={{.ServerVersion}} OS={{.OSType}} Driver={{.Driver}}')"
