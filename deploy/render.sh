#!/bin/sh
set -eu
cd "$(dirname "$0")"
set -a
. ../.env
set +a
mkdir -p data data/recordings
for name in livekit sip egress; do
  envsubst '${PUBLIC_IP} ${LIVEKIT_API_KEY} ${LIVEKIT_API_SECRET}' < "$name.yaml" > "data/$name.yaml"
  chmod 600 "data/$name.yaml"
done
echo "Rendered data/livekit.yaml, data/sip.yaml and data/egress.yaml"
