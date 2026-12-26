# Sourced by verify.sh and verify-shards.sh. The doctor refuses a checkout with a .env (the throwaway
# QA server must not read live secrets), but a release slot keeps one for the gates. The outermost
# run parks every .env* file the doctor looks for in a private folder beside the checkout and puts
# it back on exit: on success, on a failure and on TERM or INT. A hold left by a killed run is
# restored first; if the checkout has a .env again as well, the run refuses rather than overwrite
# either copy. A run started by verify-shards.sh (VERIFY_ENV_PARKED=1) leaves this to its parent.
ENV_HOLD=""
env_files() { find "$1" -maxdepth 1 -name ".env*" ! -name "*.example" ! -name "*.sample" ! -name "*.template" 2>/dev/null; }
env_restore() {
  [[ -n "$ENV_HOLD" && -d "$ENV_HOLD" ]] || return 0
  local f ok=1
  for f in "$ENV_HOLD"/.env*; do
    [[ -e "$f" ]] || continue
    if [[ -e "$ENV_ROOT/$(basename "$f")" ]]; then ok=0; echo "verify: NOT restoring $(basename "$f"): the checkout has one again; the parked copy stays in $ENV_HOLD" >&2
    else mv -n "$f" "$ENV_ROOT/" || ok=0; fi
  done
  [[ $ok -eq 1 ]] && rmdir "$ENV_HOLD" 2>/dev/null && echo "verify: .env restored to the checkout" >&2
  ENV_HOLD=""
}
# env_park <folder in the checkout>: sets VERIFY_WHY and returns 2 when it cannot.
env_park() {
  local hold moved f
  [[ "${VERIFY_ENV_PARKED:-}" != 1 ]] || return 0
  ENV_ROOT=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null) || ENV_ROOT=""
  [[ -n "$ENV_ROOT" ]] || return 0
  hold="$(dirname "$ENV_ROOT")/.$(basename "$ENV_ROOT").verify-env-hold"
  if [[ -d "$hold" ]]; then
    [[ -z "$(env_files "$ENV_ROOT")" ]] || { VERIFY_WHY="both the checkout and $hold have a .env; restore one by hand"; return 2; }
    ENV_HOLD=$hold; env_restore
    [[ -d "$hold" ]] && { VERIFY_WHY="could not restore the .env left in $hold"; return 2; }
  fi
  moved=$(env_files "$ENV_ROOT")
  [[ -n "$moved" ]] || return 0
  mkdir -m 700 "$hold" || { VERIFY_WHY="cannot make $hold"; return 2; }
  ENV_HOLD=$hold
  while IFS= read -r f; do mv -n "$f" "$hold/" || { VERIFY_WHY="cannot park $f"; return 2; }; done <<< "$moved"
  echo "verify: parked $(wc -l <<< "$moved") .env file(s) beside the checkout for the run; they are put back on exit" >&2
}
