#!/bin/sh
# Makes .env with long random passwords and the key pair that seals source passwords.
# Run once, in this folder. It never replaces an .env or a key that exists.
set -eu
cd "$(dirname "$0")"

if [ -e .env ]; then
  echo ".env exists already: nothing changed. Delete it first only if nothing was installed with it." >&2
  exit 1
fi

random() { od -An -tx1 -N24 /dev/urandom | tr -d ' \n'; }

# Each change-me value gets its own password. The file is written whole at the end, so a failed
# step leaves no half-made .env behind.
settings=$(while IFS= read -r line; do
  case "$line" in
    *=change-me-*) printf '%s=%s\n' "${line%%=*}" "$(random)" ;;
    *) printf '%s\n' "$line" ;;
  esac
done < .env.example)

echo "Building the images and making the key pair. The first time takes a few minutes."
# The keys service reads .env too: give it the new file before it runs.
umask 077
printf '%s\n' "$settings" > .env
if ! key=$(docker compose run --rm --quiet-pull keys | grep '^SEAL_PUBLIC_KEY='); then
  rm -f .env
  echo "The key pair couldn't be made. If a key exists already, the volume decoyline_keys holds it." >&2
  exit 1
fi
printf '%s\n' "$settings" | sed "s|^SEAL_PUBLIC_KEY=.*|$key|" > .env
echo "Done. .env holds the passwords; the private key is in the volume decoyline_keys."
