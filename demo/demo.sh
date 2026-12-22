#!/bin/sh
# The demo: the real product, installed as infra/install does it, on its own ports and volumes,
# with an invented shop. `up` starts and fills it, `down` removes everything it made.
set -eu
cd "$(dirname "$0")/.."
state=demo/.state
compose() {
  docker compose -p decoyline-demo -f infra/install/compose.yaml -f demo/compose.yaml \
    --env-file "$state/.env" \
    --profile sample "$@"
}

case "${1:-}" in
  up)
    if [ -e "$state" ]; then
      echo "A demo exists already, perhaps half made. pnpm demo:down removes it." >&2
      exit 1
    fi
    mkdir -p "$state"
    random() { od -An -tx1 -N24 /dev/urandom | tr -d ' \n'; }
    {
      while IFS= read -r line; do
        case "$line" in
          *=change-me-*) printf '%s=%s\n' "${line%%=*}" "$(random)" ;;
          API_PORT=*) echo 'API_PORT=4300' ;;
          COPIES_PUBLIC_PORT=*) echo 'COPIES_PUBLIC_PORT=5435' ;;
          PUBLIC_URL=*) echo 'PUBLIC_URL=http://localhost:4300' ;;
          COPIES_DISK_GB=*) echo 'COPIES_DISK_GB=10' ;;
          SEAL_PUBLIC_KEY=*) ;;
          *) printf '%s\n' "$line" ;;
        esac
      done < infra/install/.env.example
      echo 'DECOYLINE_API_IMAGE=decoyline-api:demo'
      echo 'DECOYLINE_WORKER_IMAGE=decoyline-worker:demo'
    } > "$state/.env"
    echo "Building the images and starting the demo. The first time takes a few minutes."
    key=$(compose --profile setup run --rm --quiet-pull keys | grep '^SEAL_PUBLIC_KEY=')
    echo "$key" >> "$state/.env"
    compose up -d --wait --quiet-pull
    # A database in use has statistics; a new one has none, and every row count would say 0. Done
    # by the invented source's own admin, like its setup scripts; Decoyline itself only reads.
    compose exec -T sample psql -q -U postgres -d shop -c ANALYZE
    # The api prints the first admin's link once it has started.
    token=''
    for _ in $(seq 60); do
      token=$(compose logs api | grep -o 'first=1#[A-Za-z0-9_-]*' | tail -1 | cut -d'#' -f2)
      [ -n "$token" ] && break
      sleep 1
    done
    node demo/seed.ts http://localhost:4300 "$token"
    echo
    echo "The demo is ready: http://localhost:4300"
    echo "Sign in as rosa@fernhill.example (admin), tomas@fernhill.example (reviewer) or"
    echo "priya@fernhill.example (developer). The password is fernhill-demo-1."
    ;;
  down)
    if [ -e "$state/.env" ]; then
      compose --progress quiet --profile setup down --volumes --remove-orphans
    fi
    docker image rm -f decoyline-api:demo decoyline-worker:demo > /dev/null 2>&1 || true
    rm -rf "$state"
    echo "The demo is removed: containers, volumes, network, images and settings."
    ;;
  *)
    echo "usage: demo/demo.sh up|down" >&2
    exit 2
    ;;
esac
