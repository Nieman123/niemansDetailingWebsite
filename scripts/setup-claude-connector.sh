#!/usr/bin/env bash
# One-time setup for the Claude connector. Run it in Google Cloud Shell (it has gcloud and npx):
#
#   bash scripts/setup-claude-connector.sh PROJECT_ID OWNER_EMAIL DEPLOY_SERVICE_ACCOUNT_EMAIL
#
# PROJECT_ID is the Firebase project (niemansdetailing, or the staging project). OWNER_EMAIL is the Google account
# that signs in to /admin. DEPLOY_SERVICE_ACCOUNT_EMAIL is client_email from the GitHub deploy key.
#
# It creates, and is safe to run again:
#   - a separate Firestore database "mcp-auth" for sign-in state, locked to the Admin SDK, with TTL cleanup
#   - a service account mcp-connector@ that can READ the business database but write only to mcp-auth
#   - the MCP_CONNECTOR_CONFIG secret, readable only by that service account
set -euo pipefail

PROJECT="${1:?Usage: setup-claude-connector.sh PROJECT_ID OWNER_EMAIL DEPLOY_SERVICE_ACCOUNT_EMAIL}"
OWNER="${2:?Owner email required}"
DEPLOYER="${3:?Deploy service account email required}"
SA="mcp-connector@${PROJECT}.iam.gserviceaccount.com"
DB="mcp-auth"
SECRET="MCP_CONNECTOR_CONFIG"
here="$(cd "$(dirname "$0")/.." && pwd)"

echo "== APIs"
gcloud services enable firestore.googleapis.com secretmanager.googleapis.com iam.googleapis.com --project "$PROJECT"

echo "== Firestore database $DB"
if ! gcloud firestore databases describe --database="$DB" --project "$PROJECT" >/dev/null 2>&1; then
  location="$(gcloud firestore databases describe --database='(default)' --project "$PROJECT" --format='value(locationId)')"
  gcloud firestore databases create --database="$DB" --location="$location" --type=firestore-native --project "$PROJECT"
fi
for group in mcpAuthRequests mcpCodes mcpGrants mcpTokens mcpAudit mcpRateLimits mcpAppointmentDrafts; do
  gcloud firestore fields ttls update expireAt --collection-group="$group" --enable-ttl --database="$DB" --project "$PROJECT" --async --quiet >/dev/null || true
done

echo "== Lock $DB to server access only"
rules_dir="$(mktemp -d)"
cp "$here/firestore.mcp-auth.rules" "$rules_dir/"
printf '{"firestore":[{"database":"%s","rules":"firestore.mcp-auth.rules"}]}\n' "$DB" > "$rules_dir/firebase.json"
(cd "$rules_dir" && npx -y firebase-tools@15.32.0 deploy --only firestore:rules --project "$PROJECT" --non-interactive)

echo "== Service account $SA"
if ! gcloud iam service-accounts describe "$SA" --project "$PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts create mcp-connector --project "$PROJECT" \
    --display-name "Claude connector (read-only)" \
    --description "Runs the mcp function. Reads business data; writes only to the mcp-auth database."
fi
bind() { gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "$1" "${@:2}" --quiet >/dev/null; }
bind roles/datastore.viewer --condition=None                 # read the business data
bind roles/datastore.user \
  --condition="expression=resource.name == \"projects/${PROJECT}/databases/${DB}\",title=mcp-auth-only,description=Write only the connector sign-in database"
bind roles/firebaseauth.viewer --condition=None              # check the owner's account isn't disabled or signed out
bind roles/logging.logWriter --condition=None
# The deploy account must be allowed to deploy a function that runs as this account.
gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROJECT" \
  --member "serviceAccount:$DEPLOYER" --role roles/iam.serviceAccountUser --quiet >/dev/null

echo "== Secret $SECRET"
config="$(printf '{"ownerEmails":["%s"],"shareContactDetails":true,"allowClaudeCode":false,"sessionDays":30}' "$OWNER")"
if gcloud secrets describe "$SECRET" --project "$PROJECT" >/dev/null 2>&1; then
  echo "  $SECRET already exists; leaving its value alone."
else
  printf '%s' "$config" | gcloud secrets create "$SECRET" --project "$PROJECT" --replication-policy=automatic --data-file=-
fi
gcloud secrets add-iam-policy-binding "$SECRET" --project "$PROJECT" \
  --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor --quiet >/dev/null

echo
echo "Done. Next: in GitHub, add the repository variable ENABLE_MCP_CONNECTOR = true, then re-run the deploy."
