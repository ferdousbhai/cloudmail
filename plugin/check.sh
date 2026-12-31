#!/bin/sh
# What the Cloudmail widget runs to learn how the mail stands: asked in one `cloudmail bar` call.
# The widget itself reaches nothing and passes no arguments.
#
#   check.sh
#
# Says `missing` where there is no cloudmail. Else emits four parts, each ended by the byte 0x1E
# (which cloudmail's JSON never holds raw): stdout, exit status, stderr (as JSON), and a line end.
set -u

command -v cloudmail >/dev/null 2>&1 || { echo missing; exit 0; }

# A command that hangs is stopped: the bar asks again later.
{ err=$(timeout 60 cloudmail bar --limit 100 --json 2>&1 >&3 3>&-); status=$?; } 3>&1
printf '\036%s\036%s\036\n' "$status" "$(printf '%s' "$err" | head -c 4000)"
exit 0
