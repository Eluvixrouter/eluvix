#!/usr/bin/env bash
#
# Eluvix k3d Kubernetes Cluster Orchestration Script
# Manages local multi-node k3d cluster and Helm release for Eluvix
#

set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CLUSTER_NAME="${ELUVIX_CLUSTER_NAME:-eluvix-local}"
NAMESPACE="${ELUVIX_NAMESPACE:-eluvix}"
K3D_CONFIG="${ROOT_DIR}/k3d-config.yaml"

ACTION="${1:-status}"

check_prereqs() {
  local missing=()
  for cmd in docker k3d kubectl helm; do
    if ! command -v "$cmd" &>/dev/null; then
      missing+=("$cmd")
    fi
  done

  if [ ${#missing[@]} -gt 0 ]; then
    echo "{\"installed\": false, \"error\": \"Missing required tools: ${missing[*]}\"}"
    return 1
  fi

  if ! docker info &>/dev/null; then
    echo "{\"installed\": true, \"running\": false, \"error\": \"Docker daemon is not running.\"}"
    return 1
  fi

  return 0
}

get_status() {
  # Exit nonzero when the runtime is missing: callers checking exit status
  # must not read this as a successful status collection.
  if ! check_prereqs &>/dev/null; then
    check_prereqs || true
    return 1
  fi

  # get_status pipes kubectl output through jq; without it, nodes/pods
  # silently reported as [] — indistinguishable from an empty cluster.
  # Fail loudly instead.
  if ! command -v jq &>/dev/null; then
    echo "{\"installed\": false, \"error\": \"Missing required tool: jq (needed to parse cluster status)\"}"
    return 1
  fi

  local k3d_ver kubectl_ver helm_ver
  k3d_ver="$(k3d version 2>/dev/null | head -n 1 | awk '{print $3}' || echo 'unknown')"
  kubectl_ver="$(kubectl version --client -o json 2>/dev/null | grep -o '"gitVersion": *"[^"]*"' | head -n 1 | cut -d'"' -f4 || echo 'unknown')"
  helm_ver="$(helm version --short 2>/dev/null || echo 'unknown')"

  local cluster_exists=false
  local cluster_running=false
  local nodes="[]"
  local pods="[]"
  local release_status="not_installed"

  if k3d cluster list --no-headers 2>/dev/null | grep -q "^${CLUSTER_NAME}\b"; then
    cluster_exists=true
    if kubectl cluster-info --context "k3d-${CLUSTER_NAME}" &>/dev/null; then
      cluster_running=true
      
      # Query nodes. Readiness comes from the condition whose type is
      # "Ready" — NOT conditions[-1]: the last condition in the list is
      # not guaranteed to be the Ready condition, so a healthy node could
      # be reported not-ready (or vice versa).
      nodes="$(kubectl get nodes --context "k3d-${CLUSTER_NAME}" -o json 2>/dev/null | jq -c '[.items[] | {name: .metadata.name, status: ((first(.status.conditions[] | select(.type == "Ready")) | .status) // "Unknown"), ready: (((first(.status.conditions[] | select(.type == "Ready")) | .status) // "False") == "True"), roles: (.metadata.labels | to_entries | map(select(.key | contains("node-role.kubernetes.io/"))) | map(.key | split("/") | .[1]))}]' 2>/dev/null || echo '[]')"

      # Query pods in eluvix namespace
      pods="$(kubectl get pods -n "${NAMESPACE}" --context "k3d-${CLUSTER_NAME}" -o json 2>/dev/null | jq -c '[.items[] | {name: .metadata.name, status: .status.phase, ready: (.status.containerStatuses[0].ready // false), restarts: (.status.containerStatuses[0].restartCount // 0), component: .metadata.labels["app.kubernetes.io/component"]}]' 2>/dev/null || echo '[]')"

      # Query helm release
      # NOTE (hunt-2 S2): `helm status` exits 0 for ANY existing release
      # (deployed, failed, pending), so its exit code only proves the
      # release exists. Parse the JSON status instead of trusting it.
      local helm_status=""
      helm_status="$(helm status eluvix -n "${NAMESPACE}" --kube-context "k3d-${CLUSTER_NAME}" -o json 2>/dev/null | jq -r '.info.status // empty' 2>/dev/null || true)"
      if [ -n "${helm_status}" ]; then
        release_status="${helm_status}"
      fi
    fi
  fi

  # Emit the status JSON with jq (audit S3, CONFIRMED at this HEAD): the
  # old heredoc interpolated tool-version strings unescaped, so a quote
  # or backslash in a version string broke the dashboard's JSON parse.
  # jq is already a hard requirement of get_status (it fails loudly
  # without it above); nodes/pods are JSON fragments produced by jq -c.
  jq -n \
    --arg k3dVer "${k3d_ver}" --arg kubectlVer "${kubectl_ver}" --arg helmVer "${helm_ver}" \
    --arg clusterName "${CLUSTER_NAME}" --arg namespace "${NAMESPACE}" \
    --argjson clusterExists "${cluster_exists}" --argjson clusterRunning "${cluster_running}" \
    --argjson nodes "${nodes}" --argjson pods "${pods}" \
    --arg releaseStatus "${release_status}" \
    '{installed: true, dockerRunning: true, tools: {k3d: $k3dVer, kubectl: $kubectlVer, helm: $helmVer}, cluster: {name: $clusterName, context: ("k3d-" + $clusterName), exists: $clusterExists, running: $clusterRunning, nodes: $nodes}, release: {name: "eluvix", namespace: $namespace, status: $releaseStatus, pods: $pods}}'
}

# The chart references local-only images (eluvix-nextjs, eluvix-switchyard,
# eluvix-agent-router, eluvix-agentgateway) that exist in no registry.
# Build them from the repo and import them into the cluster, or the pods
# sit in ImagePullBackOff forever. `set -e` makes any build/import failure
# abort loudly instead of reporting a hollow success. Shared by `up` (for
# new clusters) and `deploy` (always — deploy is the explicit "push new
# images" path).
build_and_import_images() {
  echo "🔨 Building Eluvix application images..."
  docker build -t eluvix-nextjs:latest -f apps/nextjs/Dockerfile .
  docker build -t eluvix-switchyard:latest docker/switchyard
  docker build -t eluvix-agent-router:latest docker/agent-router
  docker build -t eluvix-agentgateway:latest docker/agentgateway

  echo "📥 Importing Eluvix images into cluster '${CLUSTER_NAME}'..."
  k3d image import \
    eluvix-nextjs:latest \
    eluvix-switchyard:latest \
    eluvix-agent-router:latest \
    eluvix-agentgateway:latest \
    --cluster "${CLUSTER_NAME}"
}

cluster_up() {
  echo "🔍 [Eluvix k3d] Checking prerequisites..."
  check_prereqs

  cd "${ROOT_DIR}"
  local cluster_existed=false
  if k3d cluster list --no-headers 2>/dev/null | grep -q "^${CLUSTER_NAME}\b"; then
    cluster_existed=true
    echo "ℹ️ Cluster '${CLUSTER_NAME}' already exists. Ensuring nodes are active..."
    k3d cluster start "${CLUSTER_NAME}" || true
  else
    echo "🚀 Creating k3d cluster '${CLUSTER_NAME}' with mapped host ports (3588, 8080, 11434, 8002, 8003)..."
    k3d cluster create --config "${K3D_CONFIG}"
  fi

  echo "⏳ Waiting for cluster nodes to become ready..."
  kubectl wait --for=condition=Ready nodes --all --context "k3d-${CLUSTER_NAME}" --timeout=90s

  echo "📦 Ensuring namespace '${NAMESPACE}' exists..."
  kubectl create namespace "${NAMESPACE}" --context "k3d-${CLUSTER_NAME}" --dry-run=client -o yaml | kubectl apply --context "k3d-${CLUSTER_NAME}" -f -

  # Rebuilding all four images on every `up` — even when the cluster
  # already exists and the images were already imported — made `up` slow
  # for no benefit. Skip the rebuild for existing clusters; a rebuild is
  # still forced with ELUVIX_REBUILD_IMAGES=1, and `deploy` always builds.
  if [ "${cluster_existed}" = "true" ] && [ "${ELUVIX_REBUILD_IMAGES:-0}" != "1" ]; then
    echo "ℹ️ Cluster already existed: skipping image rebuild/import (images were imported when the cluster was created). Set ELUVIX_REBUILD_IMAGES=1 to force a rebuild."
  else
    build_and_import_images
  fi

  echo "🚀 Deploying Eluvix Helm Chart..."
  helm upgrade --install eluvix "${ROOT_DIR}/helm/eluvix" \
    -f "${ROOT_DIR}/helm/eluvix/values-local.yaml" \
    --namespace "${NAMESPACE}" \
    --kube-context "k3d-${CLUSTER_NAME}"

  echo "✨ k3d Cluster and Eluvix Helm release successfully provisioned!"
  echo "--------------------------------------------------------"
  echo "  - Web Dashboard:       http://localhost:3588"
  echo "  - Switchyard Gateway:  http://localhost:8080/v1"
  echo "  - Ollama Engine:       http://localhost:11434"
  echo "  - Kubernetes Context:  k3d-${CLUSTER_NAME}"
  echo "--------------------------------------------------------"
}

cluster_down() {
  if ! command -v k3d &>/dev/null; then
    echo "⚠️ k3d is not installed; there is no cluster to delete."
    return 0
  fi
  if ! k3d cluster list --no-headers 2>/dev/null | grep -q "^${CLUSTER_NAME}\b"; then
    echo "ℹ️ Cluster '${CLUSTER_NAME}' does not exist; nothing to delete."
    return 0
  fi
  echo "🛑 [Eluvix k3d] Deleting cluster '${CLUSTER_NAME}'..."
  if k3d cluster delete "${CLUSTER_NAME}"; then
    echo "✓ Cluster deleted."
  else
    echo "❌ Failed to delete cluster '${CLUSTER_NAME}'."
    return 1
  fi
}

case "${ACTION}" in
  status)
    get_status
    ;;
  up|start)
    cluster_up
    ;;
  down|delete|stop)
    cluster_down
    ;;
  restart)
    cluster_down
    cluster_up
    ;;
  deploy)
    echo "🚀 Deploying/Upgrading Eluvix Helm release..."
    check_prereqs
    # `deploy` previously ran only `helm upgrade --install`, while `up`
    # builds + imports the local-only images the chart references — so a
    # deploy to a fresh cluster (or after an image change) left pods in
    # ImagePullBackOff while reporting a successful deploy. Build + import
    # here too, and fail fast if the cluster does not exist yet (run `up`
    # first) instead of failing later inside helm.
    if ! k3d cluster list --no-headers 2>/dev/null | grep -q "^${CLUSTER_NAME}\b"; then
      echo "❌ Cluster '${CLUSTER_NAME}' does not exist. Run '$0 up' first to create it."
      exit 1
    fi
    cd "${ROOT_DIR}"
    build_and_import_images
    helm upgrade --install eluvix "${ROOT_DIR}/helm/eluvix" \
      -f "${ROOT_DIR}/helm/eluvix/values-local.yaml" \
      --namespace "${NAMESPACE}" \
      --create-namespace \
      --kube-context "k3d-${CLUSTER_NAME}"
    ;;
  *)
    echo "Usage: $0 {status|up|down|restart|deploy}"
    exit 1
    ;;
esac
