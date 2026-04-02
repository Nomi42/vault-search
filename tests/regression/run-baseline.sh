#!/usr/bin/env bash
# Regression test: capture baseline search results for 20 diverse queries
# Run this BEFORE enabling new features to establish a baseline, then compare.
#
# Usage:
#   ./tests/regression/run-baseline.sh baseline    # save baseline results
#   ./tests/regression/run-baseline.sh compare     # run same queries, compare to baseline
#   ./tests/regression/run-baseline.sh features    # test new features specifically

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
RESULTS_DIR="$SCRIPT_DIR/results"
BASELINE_FILE="$RESULTS_DIR/baseline.json"
COMPARE_FILE="$RESULTS_DIR/compare.json"
FEATURES_FILE="$RESULTS_DIR/features.json"

export VS_VAULT_PATH="$HOME/vault"
export VS_DB_PATH="$HOME/.vault-search/data/vault-search.db"

CLI="node $REPO_DIR/dist/src/cli.js"

mkdir -p "$RESULTS_DIR"

# 20 diverse queries covering different topics, modes, and filters
QUERIES=(
  # Basic searches across different domains
  'docker networking'
  'kubernetes homelab'
  'obsidian plugins'
  'self-hosted vpn'
  'backup strategy'
  'linux performance tuning'
  'python automation'
  'terraform infrastructure'
  'nginx reverse proxy'
  'home assistant automation'
  # More specific / niche queries
  'wireguard split tunnel'
  'zfs snapshot replication'
  'prometheus alerting rules'
  'ansible playbook vault'
  'grafana dashboard template'
  # Broader conceptual queries
  'productivity workflow'
  'note taking system'
  'privacy security'
  'machine learning'
  'api design patterns'
)

run_search() {
  local query="$1"
  local extra_args="${2:-}"
  # Suppress stderr (model loading logs), capture only JSON stdout
  $CLI search "$query" --json --limit 10 $extra_args 2>/dev/null
}

capture_results() {
  local output_file="$1"
  local label="$2"
  shift 2
  local extra_args="$*"

  echo "[$label] Running 20 queries${extra_args:+ with $extra_args}..."
  echo "[" > "$output_file"

  local first=true
  for query in "${QUERIES[@]}"; do
    if [ "$first" = true ]; then
      first=false
    else
      echo "," >> "$output_file"
    fi

    local result
    result=$(run_search "$query" "$extra_args" || echo '[]')

    # Wrap each query result with metadata
    cat >> "$output_file" <<ENTRY
  {
    "query": $(echo "$query" | jq -R .),
    "extra_args": $(echo "$extra_args" | jq -R .),
    "result_count": $(echo "$result" | jq 'length'),
    "top_score": $(echo "$result" | jq '.[0].score // 0'),
    "top_path": $(echo "$result" | jq '.[0].path // ""'),
    "results": $result
  }
ENTRY

    # Progress indicator
    local count
    count=$(echo "$result" | jq 'length')
    local top_score
    top_score=$(echo "$result" | jq -r '.[0].score // "n/a"')
    printf "  %-35s → %2d results, top=%.4s\n" "$query" "$count" "$top_score"
  done

  echo "]" >> "$output_file"
  echo "[$label] Saved to $output_file"
}

compare_results() {
  if [ ! -f "$BASELINE_FILE" ]; then
    echo "ERROR: No baseline file found. Run './run-baseline.sh baseline' first."
    exit 1
  fi

  capture_results "$COMPARE_FILE" "COMPARE"

  echo ""
  echo "=== REGRESSION COMPARISON ==="
  echo ""
  printf "%-35s | %6s %6s | %6s %6s | %s\n" "Query" "B#" "C#" "BScore" "CScore" "Status"
  printf "%-35s-+-%6s-%6s-+-%6s-%6s-+-%s\n" "-----------------------------------" "------" "------" "------" "------" "------"

  local pass=0
  local warn=0
  local fail=0
  local total=${#QUERIES[@]}

  for i in $(seq 0 $((total - 1))); do
    local query
    query=$(jq -r ".[$i].query" "$BASELINE_FILE")
    local b_count
    b_count=$(jq -r ".[$i].result_count" "$BASELINE_FILE")
    local c_count
    c_count=$(jq -r ".[$i].result_count" "$COMPARE_FILE")
    local b_score
    b_score=$(jq -r ".[$i].top_score" "$BASELINE_FILE")
    local c_score
    c_score=$(jq -r ".[$i].top_score" "$COMPARE_FILE")
    local b_path
    b_path=$(jq -r ".[$i].top_path" "$BASELINE_FILE")
    local c_path
    c_path=$(jq -r ".[$i].top_path" "$COMPARE_FILE")

    local status="PASS"
    # Check if top result changed
    if [ "$b_path" != "$c_path" ]; then
      # Score dropped significantly = FAIL, minor change = WARN
      local score_diff
      score_diff=$(echo "$b_score - $c_score" | bc -l 2>/dev/null || echo "0")
      if (( $(echo "$score_diff > 0.1" | bc -l 2>/dev/null || echo 0) )); then
        status="FAIL"
        ((fail++))
      else
        status="WARN"
        ((warn++))
      fi
    else
      ((pass++))
    fi

    printf "%-35s | %6d %6d | %6.4f %6.4f | %s\n" "$query" "$b_count" "$c_count" "$b_score" "$c_score" "$status"
  done

  echo ""
  echo "Results: $pass PASS, $warn WARN, $fail FAIL out of $total queries"

  if [ "$fail" -gt 0 ]; then
    echo "REGRESSION DETECTED — review FAIL queries above"
    exit 1
  fi
}

test_features() {
  echo "=== FEATURE TESTS ==="
  echo ""
  local pass=0
  local fail=0

  # Warm up model (first call loads ONNX model)
  echo "Warming up embedding model..."
  run_search "warmup" >/dev/null 2>&1 || true
  echo ""

  # --- Test 1: --format xml ---
  echo "[1/8] Testing --format xml..."
  local xml_out
  xml_out=$($CLI search "docker" --format xml --limit 3 2>/dev/null || echo "")
  if echo "$xml_out" | grep -q "<results>"; then
    echo "  PASS: XML output contains <results> tag"
    ((pass++))
  else
    echo "  FAIL: XML output missing <results> tag"
    ((fail++))
  fi

  # --- Test 2: --format csv ---
  echo "[2/8] Testing --format csv..."
  local csv_out
  csv_out=$($CLI search "docker" --format csv --limit 3 2>/dev/null || echo "")
  if echo "$csv_out" | head -1 | grep -q "path"; then
    echo "  PASS: CSV output has header with 'path'"
    ((pass++))
  else
    echo "  FAIL: CSV output missing header"
    ((fail++))
  fi

  # --- Test 3: --format md ---
  echo "[3/8] Testing --format md..."
  local md_out
  md_out=$($CLI search "docker" --format md --limit 3 2>/dev/null || echo "")
  if echo "$md_out" | grep -q "|"; then
    echo "  PASS: Markdown output contains table pipes"
    ((pass++))
  else
    echo "  FAIL: Markdown output missing table format"
    ((fail++))
  fi

  # --- Test 4: --format files ---
  echo "[4/8] Testing --format files..."
  local files_out
  files_out=$($CLI search "docker" --format files --limit 3 2>/dev/null || echo "")
  if echo "$files_out" | grep -q ".md"; then
    echo "  PASS: Files output contains .md paths"
    ((pass++))
  else
    echo "  FAIL: Files output missing paths"
    ((fail++))
  fi

  # --- Test 5: --intent ---
  echo "[5/8] Testing --intent parameter..."
  local no_intent
  no_intent=$(run_search "performance" || echo "[]")
  local with_intent
  with_intent=$($CLI search "performance" --intent "web application load times" --json --limit 10 2>/dev/null || echo "[]")
  local no_intent_top
  no_intent_top=$(echo "$no_intent" | jq -r '.[0].path // ""')
  local with_intent_top
  with_intent_top=$(echo "$with_intent" | jq -r '.[0].path // ""')
  # Intent should produce results (may or may not differ depending on vault content)
  local intent_count
  intent_count=$(echo "$with_intent" | jq 'length')
  if [ "$intent_count" -gt 0 ]; then
    echo "  PASS: Intent search returned $intent_count results"
    if [ "$no_intent_top" != "$with_intent_top" ]; then
      echo "  INFO: Intent shifted top result from '$no_intent_top' to '$with_intent_top'"
    else
      echo "  INFO: Top result unchanged (intent may not differentiate in this vault)"
    fi
    ((pass++))
  else
    echo "  FAIL: Intent search returned 0 results"
    ((fail++))
  fi

  # --- Test 6: --expand ---
  echo "[6/8] Testing --expand parameter..."
  local no_expand
  no_expand=$(run_search "wireguard split tunnel" || echo "[]")
  local with_expand
  with_expand=$($CLI search "wireguard split tunnel" --expand --json --limit 10 2>/dev/null || echo "[]")
  local expand_count
  expand_count=$(echo "$with_expand" | jq 'length')
  local no_expand_count
  no_expand_count=$(echo "$no_expand" | jq 'length')
  if [ "$expand_count" -gt 0 ]; then
    echo "  PASS: Expanded search returned $expand_count results (was $no_expand_count)"
    ((pass++))
  else
    echo "  FAIL: Expanded search returned 0 results"
    ((fail++))
  fi

  # --- Test 7: context commands ---
  echo "[7/8] Testing context add/list/remove..."
  $CLI context add "Sources/Reddit/" "Reddit posts and discussions from various subreddits" 2>/dev/null
  local ctx_list
  ctx_list=$($CLI context list --json 2>/dev/null || echo "[]")
  if echo "$ctx_list" | jq -e '.[0].path' >/dev/null 2>&1; then
    echo "  PASS: Context add/list works"
    ((pass++))
  else
    echo "  FAIL: Context list returned unexpected output"
    ((fail++))
  fi
  $CLI context remove "Sources/Reddit/" 2>/dev/null

  # --- Test 8: default behavior unchanged ---
  echo "[8/8] Testing default search (no new flags) still works..."
  local default_search
  default_search=$(run_search "kubernetes" "" || echo "[]")
  local default_count
  default_count=$(echo "$default_search" | jq 'length')
  if [ "$default_count" -gt 0 ]; then
    echo "  PASS: Default search returned $default_count results"
    ((pass++))
  else
    echo "  FAIL: Default search returned 0 results"
    ((fail++))
  fi

  echo ""
  echo "Feature tests: $pass PASS, $fail FAIL out of $((pass + fail))"
  if [ "$fail" -gt 0 ]; then
    exit 1
  fi
}

# --- Main ---
case "${1:-help}" in
  baseline)
    capture_results "$BASELINE_FILE" "BASELINE"
    ;;
  compare)
    compare_results
    ;;
  features)
    test_features
    ;;
  all)
    capture_results "$BASELINE_FILE" "BASELINE"
    echo ""
    test_features
    ;;
  *)
    echo "Usage: $0 {baseline|compare|features|all}"
    echo ""
    echo "  baseline  — capture 20-query baseline results"
    echo "  compare   — re-run queries and compare against baseline"
    echo "  features  — test new features (formats, intent, expand, context)"
    echo "  all       — run baseline + features"
    exit 1
    ;;
esac
