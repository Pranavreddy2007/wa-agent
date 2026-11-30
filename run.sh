#!/bin/sh
# Keeps the agent running: restarts it after a crash, a !restart, or an update to index.js.
# Press Ctrl+C to stop it for good.
cd "$(dirname "$0")"
trap 'echo "Stopped."; exit 0' INT TERM
while true; do
  node --env-file-if-exists=.env index.js
  echo "Agent exited, restarting in 3 s… (Ctrl+C to stop)"
  sleep 3
done
