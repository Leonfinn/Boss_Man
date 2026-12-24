#!/usr/bin/env bash
# BOS-4053: unified database backup retention and byte-ceiling prune across deploy.sh, rebuild-live.sh,
# host-deployer.sh and daily-backup.sh.
#
# Rules (safe to run twice; keeps paths generic via BOSSMAN_BACKUP_DIR):
#   1. Safety guard: never delete anything while the newest daily-*.sql.gz is missing or older than
#      BOSSMAN_DAILY_MAX_HOURS (default 24h). A backup you have not got is a hope.
#   2. Never delete the newest dump of any kind (bossman-*, rebuild-*, daily-*).
#   3. Drop rebuild-*.sql.gz older than BOSSMAN_REBUILD_MAX_DAYS (default 7d) once a newer dump of any kind exists
#      (the newest rebuild-* is still kept by rule 2).
#   4. Count cap: keep at most BOSSMAN_BACKUP_KEEP (default 14) newest files per kind.
#   5. Byte ceiling: keep all in-scope dumps under BOSSMAN_BACKUP_MAX_GB (default 35 GiB across bossman + rebuild +
#      daily). Trims to a little below it, so the next daily backup still fits. Trims oldest non-newest rebuild-*
#      first, then alternates from whichever of bossman-* or daily-* uses more bytes (ties go to bossman-* so daily
#      history is preserved), always keeping the newest file of each kind. --daily-only sees one folder of three, so
#      it has no byte ceiling of its own unless BOSSMAN_DAILY_BACKUP_MAX_GB sets one.
#   6. Always logs the per-folder sizes and total at the end.
#
# Usage:
#   scripts/prune-backups.sh               prune bossman-*, rebuild-* in BOSSMAN_BACKUP_DIR and daily-* in BOSSMAN_DAILY_DIR
#   scripts/prune-backups.sh --daily-only  prune only daily-*.sql.gz in BOSSMAN_BACKUP_DIR (used inside the backup container)
#   scripts/prune-backups.sh --dry-run     log what would be removed without deleting anything
#   scripts/prune-backups.sh --facts       delete nothing; print bytes and file counts as bossman:n:rebuild:n:daily:n:ceiling
#                                          (ceiling in bytes, 0 = off) for the host report, from the same folders and settings
#
# Exit: 0 = pruned (or nothing to do); 3 = skipped by rule 1, nothing removed; 2 = wrong arguments.
#
# Environment (BOSSMAN_BACKUP_KEEP and BOSSMAN_BACKUP_MAX_GB are also read from the checkout's .env when not set here):
#   BOSSMAN_CHECKOUT             the checkout whose .env to read (default: the one this script is in). The host deployer
#                                runs root's own copy of this script, which is not in the checkout.
#   BOSSMAN_BACKUP_DIR           backup root folder (default: parent of the checkout)
#   BOSSMAN_DAILY_DIR            daily backup folder (default: $BOSSMAN_BACKUP_DIR/daily together with daily/ in .env's
#                                BOSSMAN_BACKUP_DIR, when that is another folder; in --daily-only, $BOSSMAN_BACKUP_DIR)
#   BOSSMAN_BACKUP_KEEP          max files per kind (default: 14)
#   BOSSMAN_REBUILD_MAX_DAYS     max age in days for rebuild-*.sql.gz (default: 7)
#   BOSSMAN_DAILY_MAX_HOURS      max age in hours of newest daily dump before pruning is skipped (default: 24)
#   BOSSMAN_BACKUP_MAX_GB        total ceiling in GiB across all dump folders (default: 35; 0 or off disables byte trim)
#   BOSSMAN_DAILY_BACKUP_MAX_GB  ceiling in GiB for --daily-only mode (default: none)
#   BOSSMAN_BACKUP_MAX_BYTES     exact byte ceiling override (takes precedence over *_MAX_GB; useful for tests)
#
# Only touches plain files matching bossman-*.sql.gz, rebuild-*.sql.gz, and daily-*.sql.gz whose names hold nothing but
# letters, digits, dots, dashes and underscores. Never touches restore-test-*, before-restore-*, penpot-*, symlinks, or
# anything else.
set -euo pipefail
export LC_ALL=C # A-Z means those 26 letters, and times have a dot, whatever the user's language

SCOPE="all"
DRY=0
FACTS=0
while (($#)); do
  case "$1" in
    --daily-only) SCOPE="daily" ;;
    --dry-run) DRY=1 ;;
    --facts) FACTS=1 ;;
    -h | --help) awk 'NR > 1 { if (!/^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "Usage: $0 [--daily-only] [--dry-run | --facts]" >&2; exit 2 ;;
  esac
  shift
done

CHECKOUT="$(cd "${BOSSMAN_CHECKOUT:-$(dirname "${BASH_SOURCE[0]}")/..}" && pwd)"

env_get() { # key: its last value in the checkout's .env (the same parser as deploy.sh); the file is read, never run
  local line v
  [[ -f $CHECKOUT/.env ]] || return 0
  line="$({ grep -sE "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$CHECKOUT/.env" || true; } | tail -n 1)"
  [[ -n $line ]] || return 0
  v="${line#*=}"; v="${v#"${v%%[![:space:]]*}"}"
  if [[ $v == \"* ]]; then v="${v#\"}"; v="${v%%\"*}"
  elif [[ $v == \'* ]]; then v="${v#\'}"; v="${v%%\'*}"
  else v="${v%%[[:space:]]#*}"; v="${v%"${v##*[![:space:]]}"}"; fi
  printf '%s\n' "$v"
}

BACKUP_DIR="${BOSSMAN_BACKUP_DIR:-$(cd "$CHECKOUT/.." && pwd)}"
if [[ $SCOPE == daily ]]; then
  DAILY_DIRS=("$BACKUP_DIR")
else
  DAILY_DIRS=("${BOSSMAN_DAILY_DIR:-$BACKUP_DIR/daily}")
  # Compose puts daily/ inside the BOSSMAN_BACKUP_DIR of .env, which this script may not have in its environment. Both folders
  # count as one: after a move the old daily backups stay behind in the first, and must neither hide the fresh ones in the
  # second (rule 1 would stop every run) nor fill the disk for good without being counted.
  if [[ -z ${BOSSMAN_DAILY_DIR:-} ]]; then
    env_dir="$(env_get BOSSMAN_BACKUP_DIR)"
    [[ -z $env_dir || $env_dir == /* ]] || env_dir="$CHECKOUT/$env_dir"
    if [[ -n $env_dir && -d $env_dir/daily && ! $env_dir/daily -ef ${DAILY_DIRS[0]} ]]; then DAILY_DIRS+=("$env_dir/daily"); fi
  fi
fi

# The daily service gets BOSSMAN_BACKUP_KEEP from .env through Compose. Read it there too, or an update would cut the same
# daily folder to 14 when the user asked for more.
KEEP="${BOSSMAN_BACKUP_KEEP:-$(env_get BOSSMAN_BACKUP_KEEP)}"
REBUILD_MAX_DAYS="${BOSSMAN_REBUILD_MAX_DAYS:-7}"
DAILY_MAX_HOURS="${BOSSMAN_DAILY_MAX_HOURS:-24}"
GIB=1073741824

num() { # value default: the value as a plain decimal (so 08 is 8), or the default when it is no number of up to 15 digits
  if [[ $1 =~ ^[0-9]{1,15}$ ]]; then printf '%s\n' "$((10#$1))"; else printf '%s\n' "$2"; fi
}
KEEP="$(num "$KEEP" 14)"; ((KEEP >= 1)) || KEEP=14
REBUILD_MAX_DAYS="$(num "$REBUILD_MAX_DAYS" 7)"
DAILY_MAX_HOURS="$(num "$DAILY_MAX_HOURS" 24)"; ((DAILY_MAX_HOURS >= 1)) || DAILY_MAX_HOURS=24

# The byte ceiling, 0 = none. --daily-only counts one folder of the three, so it cannot tell whether the total is over:
# the run over all kinds (each update, and the host deployer once a day) holds the total, and here only a ceiling set for
# this folder counts. A daily count the owner raised (BOSSMAN_BACKUP_KEEP=30) is then never cut by a limit they did not set.
DEFAULT_MAX_GB=35
[[ $SCOPE == daily ]] && DEFAULT_MAX_GB=0
if [[ $SCOPE == daily ]]; then
  maxgb="${BOSSMAN_DAILY_BACKUP_MAX_GB:-}"
else
  maxgb="${BOSSMAN_BACKUP_MAX_GB:-$(env_get BOSSMAN_BACKUP_MAX_GB)}"
fi
case "$maxgb" in off | OFF | no) maxgb=0 ;; esac
[[ ${#maxgb} -le 6 ]] || maxgb=""
MAX_BYTES=$(($(num "$maxgb" "$DEFAULT_MAX_GB") * GIB))
if [[ -n ${BOSSMAN_BACKUP_MAX_BYTES:-} ]]; then
  case "$BOSSMAN_BACKUP_MAX_BYTES" in
    off | OFF | no) MAX_BYTES=0 ;;
    *) MAX_BYTES="$(num "$BOSSMAN_BACKUP_MAX_BYTES" "$MAX_BYTES")" ;;
  esac
fi

say() { printf '%s\n' "$*"; }

fmt_gib() {
  awk -v b="${1:-0}" 'BEGIN { printf "%.2f GiB", b / 1073741824 }'
}

# List plain files matching pattern in the folders as: "<mtime_sec> <bytes> <path>", sorted newest first.
# This runs as root, and whoever can write to a backup folder chooses the names in it. A name with a line break would start a
# record of its own, with any "size" (bash arithmetic runs a command written in an array index) and any path. So only plain
# names are listed, and a record counts only when its time and size are plain numbers. -H: the folder itself may be a link.
list_kind() { # pattern dir...
  local pat=$1 dir
  shift
  for dir in "$@"; do
    [[ -d $dir ]] || continue
    find -H "$dir" -maxdepth 1 -type f -name "$pat" ! -name '*[!A-Za-z0-9._-]*' -printf '%T@ %s %p\n' 2>/dev/null
  done | sort -k1,1rn \
    | awk '$1 ~ /^[0-9]+(\.[0-9]*)?$/ && $2 ~ /^[0-9]+$/ { mt = $1; sz = $2; sub(/\..*/, "", mt); sub(/^[^ ]+ [^ ]+ /, ""); print mt " " sz " " $0 }'
}

# Every matching file counts here, also one list_kind leaves alone for its name: it takes the space all the same.
sum_kind() { # pattern dir... -> "<bytes> <count>"
  local pat=$1 dir
  shift
  for dir in "$@"; do
    [[ -d $dir ]] || continue
    find -H "$dir" -maxdepth 1 -type f -name "$pat" -printf '%s\n' 2>/dev/null
  done | awk '{ s += $1; n++ } END { printf "%.0f %d\n", s + 0, n + 0 }'
}

report_sizes() {
  local bb bf rb rf db df total ceiling_text
  if [[ $SCOPE == daily ]]; then
    read -r db df <<<"$(sum_kind 'daily-*.sql.gz' "${DAILY_DIRS[@]}")"
    total=$db
    if ((MAX_BYTES > 0)); then ceiling_text="ceiling $(fmt_gib "$MAX_BYTES")"; else ceiling_text="ceiling off"; fi
    say "backup prune: total $(fmt_gib "$total") ($total bytes; daily: $(fmt_gib "$db") / $df; $ceiling_text)"
  else
    read -r bb bf <<<"$(sum_kind 'bossman-*.sql.gz' "$BACKUP_DIR")"
    read -r rb rf <<<"$(sum_kind 'rebuild-*.sql.gz' "$BACKUP_DIR")"
    read -r db df <<<"$(sum_kind 'daily-*.sql.gz' "${DAILY_DIRS[@]}")"
    total=$((bb + rb + db))
    if ((MAX_BYTES > 0)); then ceiling_text="ceiling $(fmt_gib "$MAX_BYTES")"; else ceiling_text="ceiling off"; fi
    say "backup prune: total $(fmt_gib "$total") ($total bytes; bossman: $(fmt_gib "$bb") / $bf, rebuild: $(fmt_gib "$rb") / $rf, daily: $(fmt_gib "$db") / $df; $ceiling_text)"
  fi
}

if ((FACTS)); then
  [[ -d $BACKUP_DIR ]] || exit 0
  read -r bb bf <<<"$(sum_kind 'bossman-*.sql.gz' "$BACKUP_DIR")"
  read -r rb rf <<<"$(sum_kind 'rebuild-*.sql.gz' "$BACKUP_DIR")"
  read -r db df <<<"$(sum_kind 'daily-*.sql.gz' "${DAILY_DIRS[@]}")"
  printf '%s:%s:%s:%s:%s:%s:%s\n' "$bb" "$bf" "$rb" "$rf" "$db" "$df" "$MAX_BYTES"
  exit 0
fi

remove_file() { # reason path
  local reason=$1 f=$2
  if ((DRY)); then
    say "backup prune [dry-run]: would remove ($reason): $f"
  else
    say "backup prune: removing ($reason): $f"
    rm -f -- "$f"
  fi
}

now_s="$(date +%s)"

# Gather current lists (newest first).
daily_list="$(list_kind 'daily-*.sql.gz' "${DAILY_DIRS[@]}")"
bossman_list=""
rebuild_list=""
if [[ $SCOPE == all ]]; then
  bossman_list="$(list_kind 'bossman-*.sql.gz' "$BACKUP_DIR")"
  rebuild_list="$(list_kind 'rebuild-*.sql.gz' "$BACKUP_DIR")"
fi

# Guard 1: never delete anything while the newest daily dump is missing or older than DAILY_MAX_HOURS.
# The first line is cut in bash, here and below, never with "| head -n 1": head can leave before printf is done, and under
# pipefail the script then ends with 141, at random, with nothing removed.
newest_daily_line="${daily_list%%$'\n'*}"
if [[ -z $newest_daily_line ]]; then
  say "backup prune: skipped — no daily backup found in ${DAILY_DIRS[0]}${DAILY_DIRS[1]:+ or ${DAILY_DIRS[1]}} (nothing removed)"
  report_sizes
  exit 3
fi
newest_daily_mt="${newest_daily_line%% *}"
max_daily_age_s=$((DAILY_MAX_HOURS * 3600))
if ((now_s - newest_daily_mt > max_daily_age_s)); then
  say "backup prune: skipped — newest daily backup is older than ${DAILY_MAX_HOURS}h (nothing removed)"
  report_sizes
  exit 3
fi

# Track newest rebuild path (protected in Pass 1) and newest mtime across all kinds.
# Pass 2 and Pass 3 protect index 0 (newest) of every kind automatically.
newest_rebuild=""
newest_any_mt=$newest_daily_mt

if [[ -n $bossman_list ]]; then
  line="${bossman_list%%$'\n'*}"
  mt="${line%% *}"
  ((mt > newest_any_mt)) && newest_any_mt=$mt
fi
if [[ -n $rebuild_list ]]; then
  line="${rebuild_list%%$'\n'*}"
  mt="${line%% *}"
  newest_rebuild="${line#* * }"
  ((mt > newest_any_mt)) && newest_any_mt=$mt
fi

# Track files removed in dry-run (and real run) so subsequent passes do not double-count them.
declare -A REMOVED=()
mark_removed() { # reason path
  local reason=$1 f=$2
  [[ -z ${REMOVED[$f]:-} ]] || return 0
  REMOVED["$f"]=1
  remove_file "$reason" "$f"
}

# Pass 1 (all mode only): drop rebuild-*.sql.gz older than REBUILD_MAX_DAYS once a newer dump of any kind exists.
# Never removes newest_rebuild (the newest dump of each kind is always kept).
if [[ $SCOPE == all && -n $rebuild_list ]]; then
  rebuild_cutoff=$((now_s - REBUILD_MAX_DAYS * 86400))
  while IFS= read -r line; do
    [[ -n $line ]] || continue
    mt="${line%% *}"
    rest="${line#* }"
    f="${rest#* }"
    [[ $f == "$newest_rebuild" ]] && continue
    if ((mt < rebuild_cutoff && mt < newest_any_mt)); then
      mark_removed "rebuild older than ${REBUILD_MAX_DAYS}d" "$f"
    fi
  done <<<"$rebuild_list"
fi

# Pass 2: count cap (keep at most KEEP newest files of each kind; newest is index 1 so always kept).
prune_count() { # kind_label list
  local label=$1 list=$2 idx=0 line rest f
  [[ -n $list ]] || return 0
  while IFS= read -r line; do
    [[ -n $line ]] || continue
    rest="${line#* }"
    f="${rest#* }"
    [[ -n ${REMOVED[$f]:-} ]] && continue
    idx=$((idx + 1))
    if ((idx > KEEP)); then
      mark_removed "$label over count $KEEP" "$f"
    fi
  done <<<"$list"
}
prune_count "daily" "$daily_list"
if [[ $SCOPE == all ]]; then
  prune_count "bossman" "$bossman_list"
  prune_count "rebuild" "$rebuild_list"
fi

# Pass 3: byte ceiling (trim oldest non-newest files until total <= TRIM_TO). TRIM_TO leaves room for one more daily
# backup (the newest one's size, and at least a tenth of the ceiling), or a total that ends just under the ceiling would
# be over it, and raise the alert, as soon as the next daily backup lands. Never more than half the ceiling is left free.
if ((MAX_BYTES > 0)); then
  rest="${newest_daily_line#* }"; room="${rest%% *}"
  if ((room < MAX_BYTES / 10)); then room=$((MAX_BYTES / 10)); fi
  if ((room > MAX_BYTES / 2)); then room=$((MAX_BYTES / 2)); fi
  TRIM_TO=$((MAX_BYTES - room))
  # Build ordered arrays (newest first) of remaining files per kind.
  d_files=(); d_sizes=(); d_total=0
  b_files=(); b_sizes=(); b_total=0
  r_files=(); r_sizes=(); r_total=0

  load_remaining() { # list array_prefix
    local list=$1 prefix=$2 line rest sz f
    [[ -n $list ]] || return 0
    while IFS= read -r line; do
      [[ -n $line ]] || continue
      rest="${line#* }"
      sz="${rest%% *}"
      f="${rest#* }"
      [[ -n ${REMOVED[$f]:-} ]] && continue
      case $prefix in
        d) d_files+=("$f"); d_sizes+=("$sz"); d_total=$((d_total + sz)) ;;
        b) b_files+=("$f"); b_sizes+=("$sz"); b_total=$((b_total + sz)) ;;
        r) r_files+=("$f"); r_sizes+=("$sz"); r_total=$((r_total + sz)) ;;
      esac
    done <<<"$list"
  }
  load_remaining "$daily_list" d
  if [[ $SCOPE == all ]]; then
    load_remaining "$bossman_list" b
    load_remaining "$rebuild_list" r
  fi

  total=$((d_total + b_total + r_total))
  while ((total > TRIM_TO)); do
    # Index 0 in each array is the newest of that kind and is never removed.
    d_n=${#d_files[@]}
    b_n=${#b_files[@]}
    r_n=${#r_files[@]}

    if ((r_n > 1)); then
      idx=$((r_n - 1))
      f="${r_files[$idx]}"; sz="${r_sizes[$idx]}"
      unset 'r_files[idx]' 'r_sizes[idx]'
      r_total=$((r_total - sz)); total=$((total - sz))
      mark_removed "over size ceiling" "$f"
    elif ((b_n > 1 && d_n > 1)); then
      # Trim from whichever of bossman or daily uses more bytes (ties drop bossman first to preserve daily span).
      if ((b_total >= d_total)); then
        idx=$((b_n - 1))
        f="${b_files[$idx]}"; sz="${b_sizes[$idx]}"
        unset 'b_files[idx]' 'b_sizes[idx]'
        b_total=$((b_total - sz)); total=$((total - sz))
        mark_removed "over size ceiling" "$f"
      else
        idx=$((d_n - 1))
        f="${d_files[$idx]}"; sz="${d_sizes[$idx]}"
        unset 'd_files[idx]' 'd_sizes[idx]'
        d_total=$((d_total - sz)); total=$((total - sz))
        mark_removed "over size ceiling" "$f"
      fi
    elif ((b_n > 1)); then
      idx=$((b_n - 1))
      f="${b_files[$idx]}"; sz="${b_sizes[$idx]}"
      unset 'b_files[idx]' 'b_sizes[idx]'
      b_total=$((b_total - sz)); total=$((total - sz))
      mark_removed "over size ceiling" "$f"
    elif ((d_n > 1)); then
      idx=$((d_n - 1))
      f="${d_files[$idx]}"; sz="${d_sizes[$idx]}"
      unset 'd_files[idx]' 'd_sizes[idx]'
      d_total=$((d_total - sz)); total=$((total - sz))
      mark_removed "over size ceiling" "$f"
    else
      if ((total > MAX_BYTES)); then
        say "backup prune: warning — newest backup(s) alone ($(fmt_gib "$total")) exceed ceiling $(fmt_gib "$MAX_BYTES"); keeping newest of each kind"
      fi
      break
    fi
  done
fi

report_sizes
exit 0
