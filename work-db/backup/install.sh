#!/usr/bin/env bash
# 백업 스크립트와 systemd 유닛을 이 계정에 복사한다. 켜지는 않는다.
set -euo pipefail
cd "$(dirname "$0")"
install -d -m 700 ~/.config/work-db ~/.local/share/work-db ~/.local/share/work-db/bin
install -d ~/.config/systemd/user
install -m 700 bin/*.sh bin/record.py ~/.local/share/work-db/bin/
install -m 600 bin/counts.sql ~/.local/share/work-db/bin/
install -m 644 systemd/* ~/.config/systemd/user/
[ -e ~/.config/work-db/backup.env ] || install -m 600 backup.env.example ~/.config/work-db/backup.env
echo '복사했어요. ~/.config/work-db/backup.env를 채운 뒤 README의 순서대로 켜 주세요'
