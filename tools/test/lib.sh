# Shared helpers for HemoPaws pre-release test scripts.
# Source from a script after setting ROOT. Never touches user state.

PASSES=0
FAILS=0
SKIPS=0

pass() { PASSES=$((PASSES + 1)); printf 'PASS  %-12s %s\n' "$1" "$2"; }
fail() { FAILS=$((FAILS + 1)); printf 'FAIL  %-12s %s\n' "$1" "$2"; }
skip() { SKIPS=$((SKIPS + 1)); printf 'SKIP  %-12s %s\n' "$1" "$2"; }
section() { printf '\n== %s ==\n' "$1"; }

summary() {
  printf '\n---- SUMMARY: %d passed, %d failed, %d skipped ----\n' "$PASSES" "$FAILS" "$SKIPS"
  if [ "$FAILS" -eq 0 ]; then
    echo 'RESULT: no failures'
    return 0
  fi
  echo 'RESULT: FAILURES PRESENT'
  return 1
}
