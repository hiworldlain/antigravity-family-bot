#!/usr/bin/env bash
# Deploys or updates the family relay on Cloud Run + Firestore Enterprise.
# Initial deploy leaves the relay UNCLAIMED behind CLAIM_SECRET for `python3 family_limit.py setup`.
# Re-running updates code in place without rotating CLAIM_SECRET. Compatible with macOS bash 3.2.
set -euo pipefail
cd "$(dirname "$0")"

export CLOUDSDK_CORE_PROJECT="${1:-$(gcloud config get project --quiet)}"
[ -n "$CLOUDSDK_CORE_PROJECT" ] || { echo "Set a project (gcloud config set project <ID>) or pass it as \$1." >&2; exit 1; }
export CLOUDSDK_CORE_DISABLE_PROMPTS=1 CLOUDSDK_CORE_INTERACTIVE_UX_STYLE=OFF
gcloud alpha run --help >/dev/null 2>&1 || { echo "Install the gcloud alpha component first: gcloud components install alpha" >&2; exit 1; }

SERVICE="${SERVICE_NAME:-family-relay}"
DB="${FIRESTORE_DATABASE:-family-relay-db}"
tag() { gcloud resource-manager tags bindings list --effective --filter="namespacedTagValue$1" --format='value(namespacedTagValue)' \
  --parent="//cloudresourcemanager.googleapis.com/projects/$CLOUDSDK_CORE_PROJECT" 2>/dev/null | head -1 || true; }
describe() { # Sets OUT to stdout if found, returns 1 on NOT_FOUND, or exits on auth/API errors.
  local err_f rc=0 err
  err_f="$(mktemp)"
  OUT="$("$@" 2>"$err_f")" || rc=$?
  err="$(cat "$err_f")"; rm -f "$err_f"
  [ "$rc" -eq 0 ] && return 0
  OUT=""
  case "$err" in *NOT_FOUND*|*"Cannot find"*|*"not found"*|*"does not exist"*) return 1 ;; esac
  printf '%s\n' "$err" >&2; exit 1
}

STARTER="$(tag =google/system:managedBy/GCP-SaaS)"
PREF="$(tag '~preferred-region')"
REGION="${REGION:-${PREF##*/}}"
REGION="${REGION:-us-east1}"
# Access-token auth needs an explicit quota project after tag lookup (which must omit billing-project).
[ -z "${CLOUDSDK_AUTH_ACCESS_TOKEN:-}${CLOUDSDK_AUTH_ACCESS_TOKEN_FILE:-}" ] || export CLOUDSDK_BILLING_QUOTA_PROJECT="$CLOUDSDK_CORE_PROJECT"
echo "Project: $CLOUDSDK_CORE_PROJECT | Region: $REGION | Service: $SERVICE | Database: $DB"

describe gcloud firestore databases describe --database="$DB" ||
  gcloud firestore databases create --database="$DB" --location="$REGION" --edition=enterprise \
    --enable-firestore-data-access ${STARTER:+--free-tier-limited}
# Starter Tier has no free Managed TTL (relay/main.py sweeps expired docs itself); billed projects can also enable TTL.
[ -n "$STARTER" ] || gcloud firestore fields ttls update expire_at --collection-group=messages --database="$DB" --enable-ttl --async >/dev/null 2>&1 || true
gcloud alpha firebase security-rules release "cloud.firestore/$DB" --source=firestore.rules || {
  [ -z "$STARTER" ] || exit 1
  echo "Warning: could not release Firestore rules (enable firebaserules.googleapis.com if Firebase client SDKs are used)." >&2
}

describe gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)' || true
EXISTING_URL="$OUT"
case "${CLAIM_SECRET:-}${RELAY_COLLECTION_PREFIX:-}" in *,*) echo "CLAIM_SECRET and RELAY_COLLECTION_PREFIX must not contain commas." >&2; exit 1 ;; esac
ENV_VARS="FIRESTORE_DATABASE=$DB${RELAY_COLLECTION_PREFIX:+,RELAY_COLLECTION_PREFIX=$RELAY_COLLECTION_PREFIX}"
if [ -z "$EXISTING_URL" ] || [ -n "${CLAIM_SECRET:-}" ]; then
  CLAIM_SECRET="${CLAIM_SECRET:-$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')}"
  ENV_VARS="$ENV_VARS,CLAIM_SECRET=$CLAIM_SECRET"
fi

rm -rf vendor
python3 -m pip install --quiet --target vendor -r requirements.txt \
  --platform manylinux2014_x86_64 --implementation cp --python-version 3.14 --only-binary=:all:

gcloud alpha run deploy "$SERVICE" --source . --no-build --base-image=python314 --run-upload \
  --region="$REGION" --allow-unauthenticated --labels=managed-by=antigravity --max=1 ${STARTER:+--no-cpu-boost} \
  --update-env-vars "$ENV_VARS"

URL="$(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')"
if [ -z "${CLAIM_SECRET:-}" ]; then
  echo "Updated existing relay at: $URL (existing CLAIM_SECRET preserved; no re-claim needed if already set up)."
else
  echo "Deployed unclaimed relay at: $URL"
  echo "Paste this into setup (python3 family_limit.py setup, or setup --relay to switch): $URL#$CLAIM_SECRET"
fi
