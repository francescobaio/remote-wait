#!/bin/sh
# Real checks against SLURM in a container (CI): a job that completes, one that
# fails, one held in the queue and then cancelled, and an id SLURM never had.
# Needs a container named "slurm" running nathanhess/slurm:base-root.
set -eu
try() { node --experimental-strip-types --no-warnings tools/try-check.mts docker:slurm "$1"; }
expect() { # name, kind, text the verdict must hold
  line=$(printf '%s\n' "$out" | grep "^$1 ") || { echo "no result for $1"; exit 1; }
  echo "$line"
  printf '%s' "$line" | grep -q "\"kind\":\"$2\"" || { echo "  expected $2"; exit 1; }
  printf '%s' "$line" | grep -q -- "$3" || { echo "  expected: $3"; exit 1; }
}
case_() { printf '["%s", {"kind": "slurm_job", "job_id": "%s"}]' "$1" "$2"; }

ok=$(docker exec slurm sbatch --parsable -o /root/ok.out --wrap 'echo epoch 1; sleep 20; echo RUN COMPLETE')
bad=$(docker exec slurm sbatch --parsable -o /root/bad.out --wrap 'echo start; sleep 5; echo Traceback; exit 3')
held=$(docker exec slurm sbatch --parsable --hold --wrap 'true')
sleep 4
out=$(try "[$(case_ ok "$ok"), $(case_ held "$held"), $(case_ never 999999)]")
expect ok not_yet 'RUNNING'
expect ok not_yet '"followLog":"/root/ok.out"'
expect held not_yet 'PENDING (JobHeldUser)'
expect never met 'no longer known to the scheduler'

docker exec slurm scancel "$held"
sleep 30
out=$(try "[$(case_ ok "$ok"), $(case_ bad "$bad"), $(case_ held "$held")]")
expect ok met "job $ok COMPLETED, exit code 0:0"
expect bad failed "job $bad FAILED, exit code 3:0"
expect held failed "job $held CANCELLED"

out=$(node --experimental-strip-types --no-warnings tools/try-check.mts docker:slurm "[[\"log\", {\"kind\": \"slurm_job\", \"job_id\": \"$ok\"}, 0, {\"path\": \"/root/ok.out\"}, -1]]")
expect log met 'RUN COMPLETE'
echo "SLURM checks passed"
