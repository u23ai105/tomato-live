#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 && "$PWD" == /opt/tomato ]] || { echo 'Run as root from /opt/tomato' >&2; exit 1; }
install_timer() {
  local job=$1 schedule=$2 command=$3
  cat >"/etc/systemd/system/tomato-$job.service" <<UNIT
[Unit]
Description=Tomato Live $job
After=docker.service network-online.target
Requires=docker.service

[Service]
Type=oneshot
WorkingDirectory=/opt/tomato
ExecStart=/bin/bash /opt/tomato/$command
TimeoutStartSec=15min
UNIT
  cat >"/etc/systemd/system/tomato-$job.timer" <<UNIT
[Unit]
Description=Schedule Tomato Live $job

[Timer]
OnCalendar=$schedule
Persistent=true
AccuracySec=15s

[Install]
WantedBy=timers.target
UNIT
}
install_timer check '*-*-* *:*:00' check.sh
install_timer backup '*-*-* 02:15:00 UTC' backup.sh
install_timer renewal '*-*-* 00,06,12,18:35:00 UTC' 'certificate.sh renew'
systemctl daemon-reload
systemctl enable --now tomato-{check,backup,renewal}.timer
