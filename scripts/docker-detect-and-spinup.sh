#!/usr/bin/env bash
#
# Eluvix Docker Detection & Orchestration Script
# Detects Docker CLI & daemon, GPU acceleration (NVIDIA CUDA / AMD ROCm / CPU),
# and manages the Eluvix service stack:
# switchyard, vllm-sr, ollama, vllm, agent-router, agentgateway
#

set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

ACTION="${1:-up}"
ARG2="${2:-}"

check_docker() {
  if ! command -v docker &>/dev/null; then
    echo "{\"installed\": false, \"running\": false, \"error\": \"Docker executable not found in PATH.\"}"
    return 1
  fi

  local version
  version="$(docker --version 2>/dev/null | awk '{print $3}' | tr -d ',' || echo 'unknown')"

  if ! docker info &>/dev/null; then
    echo "{\"installed\": true, \"running\": false, \"version\": \"${version}\", \"error\": \"Docker daemon is not running or accessible.\"}"
    return 1
  fi

  return 0
}

detect_and_configure_gpu() {
  local silent="${1:-false}"
  cd "${ROOT_DIR}"

  local gpu_vendor="cpu"
  local gpu_count=0
  local gfx_version="11.0.0"
  local model="CPU Fallback"

  # 1. Test NVIDIA GPU
  # Must satisfy: nvidia-smi executable exists and executes successfully (exit 0)
  # AND docker daemon has NVIDIA container support
  if command -v nvidia-smi &>/dev/null && nvidia-smi &>/dev/null; then
    if docker info 2>/dev/null | grep -qi nvidia || docker run --rm --gpus all alpine true 2>/dev/null; then
      gpu_vendor="nvidia"
      gpu_count="$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | grep -c . || echo 1)"
      if ! [[ "${gpu_count}" =~ ^[0-9]+$ ]] || [ "${gpu_count}" -lt 1 ]; then
        gpu_count=1
      fi
      model="$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -n1 | tr -d '\r' || echo 'NVIDIA GPU')"
    elif [ "$silent" != "true" ]; then
      echo "⚠️ NVIDIA GPU hardware found, but Docker does not have NVIDIA Container Toolkit enabled. Falling back to AMD/CPU."
    fi
  fi

  # 2. Test AMD ROCm GPU (if NVIDIA was not selected)
  if [ "$gpu_vendor" = "cpu" ]; then
    local has_amd=false
    if [ -e /dev/kfd ] && [ -d /dev/dri ]; then
      has_amd=true
    elif [ -d /sys/module/amdgpu ]; then
      has_amd=true
    elif command -v rocminfo &>/dev/null && rocminfo 2>/dev/null | grep -qi amd; then
      has_amd=true
    elif [ -x /opt/rocm/bin/rocminfo ] && /opt/rocm/bin/rocminfo 2>/dev/null | grep -qi amd; then
      has_amd=true
    fi

    if [ "$has_amd" = true ]; then
      gpu_vendor="amd"
      gpu_count=1
      local gfx_target=""
      if command -v rocminfo &>/dev/null; then
        gfx_target="$(rocminfo 2>/dev/null | grep -o 'gfx[0-9]*' | head -n1 || true)"
      elif [ -x /opt/rocm/bin/rocminfo ]; then
        gfx_target="$(/opt/rocm/bin/rocminfo 2>/dev/null | grep -o 'gfx[0-9]*' | head -n1 || true)"
      fi

      case "$gfx_target" in
        gfx11*) gfx_version="11.0.0" ;;
        gfx103*) gfx_version="10.3.0" ;;
        gfx101*) gfx_version="10.1.0" ;;
        gfx9*) gfx_version="9.0.0" ;;
        # Unknown target: leave empty so no HSA_OVERRIDE_GFX_VERSION is
        # emitted and ROCm auto-detects, instead of forcing 11.0.0 onto
        # hardware it does not describe.
        *) gfx_version="" ;;
      esac

      # Extract marketing name or lspci description
      if [ -x /opt/rocm/bin/rocminfo ]; then
        model="$(/opt/rocm/bin/rocminfo 2>/dev/null | grep 'Marketing Name:' | grep -iE 'Graphics|Instinct|Radeon' | tail -n1 | sed 's/.*Marketing Name:[[:space:]]*//' | awk '{$1=$1};1' || true)"
      elif command -v rocminfo &>/dev/null; then
        model="$(rocminfo 2>/dev/null | grep 'Marketing Name:' | grep -iE 'Graphics|Instinct|Radeon' | tail -n1 | sed 's/.*Marketing Name:[[:space:]]*//' | awk '{$1=$1};1' || true)"
      fi

      if [ -z "$model" ]; then
        model="$(lspci 2>/dev/null | grep -iE 'vga|3d|display' | grep -i amd | head -n1 | sed 's/.*: //' | awk '{$1=$1};1' || true)"
      fi

      if [ -z "$model" ]; then
        model="AMD Radeon / Instinct (ROCm)"
      fi
    fi
  fi

  # Apply Docker Compose Override configuration.
  #
  # `detect` is also called as a status read (the dashboard calls
  # `detect --json` as a pre-flight), so it must never silently destroy a
  # hand-customized override: a user-owned file is backed up before it is
  # overwritten, and the CPU branch never deletes a user-owned file at all.
  # A file is "script-owned" iff it carries the header this script writes.
  # Warnings go to stderr in --json mode so stdout stays parseable JSON.
  local override_file="docker-compose.override.yml"
  # Warnings go to stderr in --json mode so stdout stays parseable JSON.
  warn_msg() {
    if [ "$silent" = "true" ]; then printf '%s\n' "$*" >&2; else printf '%s\n' "$*"; fi
  }
  local override_is_ours=false
  if [ -f "${override_file}" ] && grep -q "Eluvix Hardware Override" "${override_file}" 2>/dev/null; then
    override_is_ours=true
  fi
  if [ "$gpu_vendor" = "nvidia" ]; then
    if [ -f "${override_file}" ] && [ "${override_is_ours}" != "true" ]; then
      cp "${override_file}" "${override_file}.user-bak"
      warn_msg "⚠️ Existing ${override_file} was NOT generated by this script; backed up to ${override_file}.user-bak before overwriting."
    fi
    cat <<EOF > docker-compose.override.yml
# Eluvix Hardware Override - NVIDIA CUDA Acceleration
services:
  ollama:
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
  sglang:
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
EOF
    if [ "$silent" != "true" ]; then
      echo "✅ NVIDIA GPU detected ($model). Configured NVIDIA CUDA container acceleration."
    fi
  elif [ "$gpu_vendor" = "amd" ]; then
    if [ -f "${override_file}" ] && [ "${override_is_ours}" != "true" ]; then
      cp "${override_file}" "${override_file}.user-bak"
      warn_msg "⚠️ Existing ${override_file} was NOT generated by this script; backed up to ${override_file}.user-bak before overwriting."
    fi
    # HSA_OVERRIDE_GFX_VERSION is only emitted when the GPU's gfx target
    # was positively identified. Forcing a version on unknown hardware
    # (the old unconditional 11.0.0) misconfigures gfx10xx/gfx12xx GPUs;
    # omitting it lets ROCm auto-detect.
    local gfx_line=""
    if [ -n "${gfx_version}" ]; then
      gfx_line="      - HSA_OVERRIDE_GFX_VERSION=${gfx_version}"
    else
      warn_msg "⚠️ AMD GPU gfx target could not be identified; omitting HSA_OVERRIDE_GFX_VERSION so ROCm auto-detects it."
    fi
    cat <<EOF > docker-compose.override.yml
# Eluvix Hardware Override - AMD ROCm Acceleration
services:
  ollama:
    image: ollama/ollama:0.40.16-rocm
    devices:
      - /dev/kfd:/dev/kfd
      - /dev/dri:/dev/dri
    environment:
      - OLLAMA_IGPU_ENABLE=1
${gfx_line}
EOF
    if [ "$silent" != "true" ]; then
      echo "✅ AMD GPU detected ($model, gfx target: ${gfx_version:-auto}). Configured AMD ROCm container acceleration."
    fi
  else
    if [ -f "${override_file}" ] && [ "${override_is_ours}" != "true" ]; then
      warn_msg "⚠️ No dedicated GPU detected, but ${override_file} was NOT generated by this script, so it was left in place (a stale GPU override may still apply). Move it aside or delete it to run CPU-only."
    elif [ -f "${override_file}" ]; then
      rm -f docker-compose.override.yml
    fi
    if [ "$silent" != "true" ]; then
      echo "ℹ️ No dedicated NVIDIA or AMD ROCm GPU configured. Using CPU-only inference."
    fi
  fi

  if [ "$silent" = "true" ]; then
    # Emit machine-readable JSON with the GPU model string properly
    # escaped (audit S3, CONFIRMED at this HEAD): the model comes from
    # nvidia-smi / rocminfo / lspci and may contain quotes or
    # backslashes, which broke the old unescaped echo and could inject
    # fields into the dashboard's JSON parse. Prefer jq; fall back to
    # python3; if neither exists, report the model as "unknown" rather
    # than emitting invalid JSON. (gpu_vendor / gfx_version / gpu_count
    # are already constrained to safe tokens above.)
    if command -v jq &>/dev/null; then
      jq -n --arg vendor "${gpu_vendor}" --arg model "${model}" --argjson gpuCount "${gpu_count}" --arg gfxVersion "${gfx_version:-auto}" '{vendor: $vendor, model: $model, gpuCount: $gpuCount, gfxVersion: $gfxVersion}'
    elif command -v python3 &>/dev/null; then
      GPU_VENDOR="${gpu_vendor}" GPU_MODEL="${model}" GPU_COUNT="${gpu_count}" GFX_VERSION="${gfx_version:-auto}" python3 -c 'import json, os; print(json.dumps({"vendor": os.environ["GPU_VENDOR"], "model": os.environ["GPU_MODEL"], "gpuCount": int(os.environ["GPU_COUNT"]), "gfxVersion": os.environ["GFX_VERSION"]}))'
    else
      printf '{"vendor":"%s","model":"unknown","gpuCount":%s,"gfxVersion":"%s"}\n' "${gpu_vendor}" "${gpu_count}" "${gfx_version:-auto}"
    fi
  fi
}

get_status() {
  # Exit nonzero when the runtime is missing: callers checking exit status
  # must not read this as a successful status collection.
  if ! check_docker &>/dev/null; then
    check_docker || true
    return 1
  fi

  local version
  version="$(docker --version 2>/dev/null | awk '{print $3}' | tr -d ',' || echo 'unknown')"

  # Every service defined in docker/compose/*.yml, in compose-file order.
  # sglang (inference) and opencode (harnesses) were previously omitted, so
  # the dashboard could never show their state even when they were down.
  local services=("switchyard" "vllm-sr" "ollama" "vllm" "sglang" "agent-router" "agentgateway" "openviking" "lightrag" "graphiti" "trueforge" "opencode" "sandbox")
  local ports=("8080" "8001" "11434" "8000" "30000" "8002" "8003" "1933" "9621" "8004" "8790" "4096" "3986")
  local json_services="["

  cd "${ROOT_DIR}"
  for i in "${!services[@]}"; do
    local s="${services[$i]}"
    local p="${ports[$i]}"
    local container_name="eluvix-${s}"
    local running=false
    local status="stopped"

    if docker ps --format '{{.Names}}' | grep -q "^${container_name}$"; then
      running=true
      status="running"
    elif docker ps -a --format '{{.Names}}' | grep -q "^${container_name}$"; then
      status="exited"
    fi

    if [ "$i" -gt 0 ]; then json_services+=","; fi
    json_services+="{\"name\":\"${s}\",\"container\":\"${container_name}\",\"port\":${p},\"running\":${running},\"status\":\"${status}\"}"
  done
  json_services+="]"

  echo "{\"installed\": true, \"running\": true, \"version\": \"${version}\", \"services\": ${json_services}}"
}

spin_up() {
  echo "🔍 [Eluvix] Detecting Docker installation..."
  if ! check_docker &>/dev/null; then
    echo "❌ Docker is not installed or the daemon is not running."
    echo "Please install Docker (https://docs.docker.com/get-docker/) and start the service."
    exit 1
  fi

  echo "✅ Docker detected! ($(docker --version))"
  cd "${ROOT_DIR}"

  echo "🔍 [Eluvix] Detecting hardware acceleration (NVIDIA CUDA / AMD ROCm / CPU)..."
  local gpu_json
  gpu_json="$(detect_and_configure_gpu "true" || echo '{"vendor":"cpu"}')"
  local gpu_vendor="cpu"
  if echo "${gpu_json}" | grep -q '"vendor":"nvidia"'; then
    gpu_vendor="nvidia"
  elif echo "${gpu_json}" | grep -q '"vendor":"amd"'; then
    gpu_vendor="amd"
  fi
  echo "   Detected acceleration profile: ${gpu_vendor}"

  local profile="${ARG2:-all}"
  local vllm_recipe_override="${ROOT_DIR}/docker/runtime-config/docker-compose.vllm-recipe.yml"
  local sglang_override="${ROOT_DIR}/docker/runtime-config/docker-compose.sglang.yml"
  local compose_cmd=(docker compose)
  if [ -f "${vllm_recipe_override}" ] || [ -f "${sglang_override}" ]; then
    compose_cmd+=(-f docker-compose.yml)
    if [ -f "${ROOT_DIR}/docker-compose.override.yml" ]; then
      compose_cmd+=(-f docker-compose.override.yml)
    fi
    if [ -f "${vllm_recipe_override}" ]; then
      echo "🍳 [Eluvix] Applying vLLM Recipe Compose override: docker/runtime-config/docker-compose.vllm-recipe.yml"
      compose_cmd+=(-f "${vllm_recipe_override}")
    fi
    if [ -f "${sglang_override}" ]; then
      echo "⚡ [Eluvix] Applying SGLang Compose override: docker/runtime-config/docker-compose.sglang.yml"
      compose_cmd+=(-f "${sglang_override}")
    fi
  fi

  echo "🚀 [Eluvix] Spinning up modular containers (profile: ${profile})..."
  if [ "${gpu_vendor}" != "nvidia" ] && { [ "${profile}" = "all" ] || [ "${profile}" = "inference" ]; }; then
    echo "ℹ️ Skipping CUDA-only sglang container on ${gpu_vendor} host."
    if [ "${profile}" = "inference" ]; then
      "${compose_cmd[@]}" --profile all up -d --build ollama vllm
    else
      "${compose_cmd[@]}" --profile all up -d --build switchyard vllm-sr agent-router agentgateway ollama vllm openviking lightrag graphiti trueforge opencode sandbox
    fi
  else
    "${compose_cmd[@]}" --profile "${profile}" up -d --build
  fi

  echo "📦 [Eluvix] Waiting for Ollama to become ready..."
  # Poll the Ollama API until it actually answers (bounded: 30 x 2s = 60s).
  # A fixed sleep + `curl || true` reported success with Ollama down and no
  # model pulled; success lines below print only after the checks pass.
  local ollama_ready=false
  local attempt
  for attempt in $(seq 1 30); do
    if curl -sf http://localhost:11434/api/tags > /dev/null 2>&1; then
      ollama_ready=true
      break
    fi
    sleep 2
  done
  if [ "$ollama_ready" != "true" ]; then
    echo "❌ Ollama did not become ready at http://localhost:11434 within 60s."
    echo "   Inspect 'docker compose logs ollama', fix the cause, and re-run."
    exit 1
  fi

  echo "📦 [Eluvix] Checking Ollama models..."
  if curl -s http://localhost:11434/api/tags | grep -q 'smollm'; then
    echo "✅ Models already present in Ollama."
  else
    echo "🚀 Pulling default model 'smollm:135m' into Ollama..."
    if ! curl -sf -X POST http://localhost:11434/api/pull -d '{"name": "smollm:135m"}' > /dev/null; then
      echo "❌ Failed to pull model 'smollm:135m' from Ollama."
      exit 1
    fi
    echo "✅ Model check complete."
  fi

  # Readiness for the rest of the stack, not just Ollama: previously the
  # banner below printed after the Ollama check alone, reporting a fully
  # launched stack while other containers could be failed. Every HTTP
  # service in the selected profile must answer its /health endpoint
  # (bounded: 30 x 2s = 60s total, all endpoints polled together), and
  # sglang — whose /health endpoint is unverified against the real image —
  # must at least be in the running state per compose.
  echo "📦 [Eluvix] Waiting for the remaining stack services to become ready..."
  local health_checks=()
  case "${profile}" in
    core) health_checks=("Switchyard Balancer:8080" "vLLM-sr Semantic Guard:8001" "Agent Router:8002" "Agent Gateway (MCP):8003") ;;
    inference) health_checks=("vLLM Inference Engine:8000") ;;
    memory) health_checks=("OpenViking Context DB:1933" "LightRAG Graph Index:9621" "Graphiti Temporal Graph:8004") ;;
    harnesses) health_checks=("TrueForge Agent Harness:8790" "OpenCode Harness:4096" "Code Execution Sandbox:3986") ;;
    sandbox) health_checks=("Code Execution Sandbox:3986") ;;
    *) health_checks=("Switchyard Balancer:8080" "vLLM-sr Semantic Guard:8001" "vLLM Inference Engine:8000" "Agent Router:8002" "Agent Gateway (MCP):8003" "OpenViking Context DB:1933" "LightRAG Graph Index:9621" "Graphiti Temporal Graph:8004" "TrueForge Agent Harness:8790" "OpenCode Harness:4096" "Code Execution Sandbox:3986") ;;
  esac
  local pending=("${health_checks[@]}")
  local attempt
  for attempt in $(seq 1 30); do
    local still_pending=()
    local entry
    for entry in "${pending[@]}"; do
      local port="${entry##*:}"
      if ! curl -sf "http://localhost:${port}/health" > /dev/null 2>&1; then
        still_pending+=("${entry}")
      fi
    done
    pending=("${still_pending[@]}")
    if [ ${#pending[@]} -eq 0 ]; then break; fi
    sleep 2
  done
  if [ ${#pending[@]} -gt 0 ]; then
    echo "❌ The following stack services did not become ready within 60s:"
    local entry
    for entry in "${pending[@]}"; do echo "   - ${entry%%:*} (port ${entry##*:})"; done
    echo "   Inspect 'docker compose logs <service>', fix the cause, and re-run."
    exit 1
  fi
  if [ "${gpu_vendor}" = "nvidia" ] && { [ "${profile}" = "inference" ] || [ "${profile}" = "all" ]; }; then
    if ! "${compose_cmd[@]}" --profile "${profile}" ps sglang --format '{{.Status}}' 2>/dev/null | grep -qi "running"; then
      echo "❌ sglang container is not in the running state."
      echo "   Inspect 'docker compose logs sglang', fix the cause, and re-run."
      exit 1
    fi
  fi

  echo "✨ Container stack successfully launched!"
  echo "--------------------------------------------------------"
  echo "  - Ollama Engine:           http://localhost:11434"
  local entry
  for entry in "${health_checks[@]}"; do
    printf '  - %-24s http://localhost:%s\n' "${entry%%:*}" "${entry##*:}"
  done
  echo "--------------------------------------------------------"
}

spin_down() {
  echo "🛑 [Eluvix] Stopping container stack..."
  cd "${ROOT_DIR}"
  docker compose --profile all down
  echo "✓ Containers stopped."
}

case "${ACTION}" in
  detect)
    if [ "${ARG2}" = "--json" ]; then
      detect_and_configure_gpu "true"
    else
      detect_and_configure_gpu "false"
    fi
    ;;
  status)
    get_status
    ;;
  up|start)
    spin_up
    ;;
  down|stop)
    spin_down
    ;;
  restart)
    spin_down
    spin_up
    ;;
  *)
    echo "Usage: $0 {detect|status|up|down|restart} [--json]"
    exit 1
    ;;
esac
