# 리드 기기가 멈추면 알리기 (IYEN-350)

리드 기기가 꺼지거나, 인터넷이 끊기거나, 수신 프로그램(텔레그램·Slack) 중 하나라도 멈추면 다른 서버가 텔레그램으로 "이연이가 멈췄어요"를 한 번 보냅니다. 돌아오면 "이연이가 돌아왔어요"를 한 번 보냅니다.

| 어디 | 파일 | 하는 일 |
|---|---|---|
| 리드 기기 (macOS) | `send.mjs`, `com.iyen.dori.lead-watch.plist` | 30초마다 두 수신 프로그램이 모두 살아 있던 마지막 시각을 SSH로 보냅니다. 하나라도 멈춰 있으면 보내지 않습니다. |
| 감시 서버 (Linux) | `receive.mjs`, `store.mjs` | 받은 시각을 검사해 `/var/lib/leadwatch/last-seen`에 저장합니다. |
| 감시 서버 (Linux) | `watch.mjs`, `store.mjs`, `leadwatch.service` | 30초마다 봅니다. 마지막 시각에서 210초가 넘으면 알립니다. 텔레그램으로 보내기만 하고 받지 않습니다. |

알린 상태는 `/var/lib/leadwatch/alert-state.json`에 남아서, 감시가 다시 떠도 같은 멈춤을 또 알리지 않습니다. 기록이 한 번도 없으면 알리지 않습니다.

## 한계

- **봇 열쇠는 "sudo 없이 읽으면 거절"까지만 보장합니다.** 감시 서버의 `ubuntu` 계정에는 비밀번호 없는 sudo가 있어서, 그 계정으로 들어온 사람이나 프로그램은 sudo로 열쇠를 읽을 수 있습니다.
- 감시 서버나 그 서버의 인터넷이 멈추면 알림이 오지 않습니다.
- 텔레그램이 글을 받았는데 그 응답이 끊기면 실패로 보고 다시 보냅니다. 이때는 같은 글이 두 번 올 수 있습니다. 글을 보낸 직후 상태를 저장하기 전에 감시가 강제로 꺼져도 같습니다.
- 두 기기의 시계가 맞아야 합니다. 리드 기기의 시계가 느리면 그만큼 일찍 알립니다.
- 감시는 시작하고 45초 뒤에 처음 봅니다. 감시 서버가 꺼졌다 켜진 직후에 옛 시각만 보고 잘못 알리지 않기 위해서입니다.

## 설치

`<...>`는 실제 값으로 바꿔 넣습니다. **주소, 대화 ID, 열쇠는 저장소에 넣지 않습니다.** 감시 서버를 먼저 합니다.

### 1. 감시 서버: 계정과 프로그램

`receive.mjs`, `store.mjs`, `watch.mjs`, `leadwatch.service`를 서버의 한 폴더에 복사하고, 그 폴더에서 실행합니다.

```sh
# Node 22 이상이 /usr/bin/node에 있어야 합니다. 다른 곳에 있으면 leadwatch.service와 3번의 /usr/bin/node를 그 경로로 바꿉니다.
# 홈 폴더 안에 설치된 node는 leadwatch 계정이 읽지 못합니다.
/usr/bin/node --version

# SSH로 정해진 명령을 실행하려면 셸이 있어야 하므로 nologin을 쓰지 않습니다. 비밀번호 로그인은 막힙니다.
sudo useradd --system --user-group --create-home --home-dir /var/lib/leadwatch --shell /bin/sh leadwatch
sudo usermod -p '*' leadwatch
sudo chmod 700 /var/lib/leadwatch

sudo install -d -o root -g root -m 755 /opt/leadwatch
sudo install -o root -g root -m 644 receive.mjs store.mjs watch.mjs /opt/leadwatch/
sudo install -o root -g root -m 644 leadwatch.service /etc/systemd/system/
```

### 2. 감시 서버: 봇 열쇠와 대화 ID

**처음에는 시험 대화의 ID를 넣습니다.** 아래 [확인](#확인)이 끝난 뒤 실제 대화로 바꿉니다.

```sh
sudo install -d -o root -g leadwatch -m 750 /etc/leadwatch
sudo install -o leadwatch -g leadwatch -m 400 /dev/null /etc/leadwatch/telegram.token
sudo install -o leadwatch -g leadwatch -m 400 /dev/null /etc/leadwatch/config.json
sudoedit /etc/leadwatch/telegram.token   # 봇 열쇠 한 줄
sudoedit /etc/leadwatch/config.json      # {"chatId": <시험 대화 ID>}
sudo ls -l /etc/leadwatch                # 두 파일 모두 -r-------- leadwatch leadwatch
```

### 3. 전용 SSH 키

리드 기기에서 만듭니다.

```sh
ssh-keygen -t ed25519 -N '' -C lead-watch -f ~/.dori/lead-watch.key
cat ~/.dori/lead-watch.key.pub
```

감시 서버에서 그 공개 키를 등록합니다. 이 키로는 시각 기록만 할 수 있습니다.

```sh
sudo install -d -o leadwatch -g leadwatch -m 700 /var/lib/leadwatch/.ssh
echo 'command="/usr/bin/node /opt/leadwatch/receive.mjs",restrict <공개 키 한 줄>' | sudo tee /var/lib/leadwatch/.ssh/authorized_keys >/dev/null
sudo chown leadwatch:leadwatch /var/lib/leadwatch/.ssh/authorized_keys
sudo chmod 600 /var/lib/leadwatch/.ssh/authorized_keys
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub   # 다음 단계에서 비교할 서버 지문
```

`sshd_config`에 `AllowUsers`나 `AllowGroups`가 있으면 `leadwatch`를 더합니다.

리드 기기에서 서버 지문을 등록하고, 키가 기록만 하는지 봅니다.

```sh
ssh-keyscan -t ed25519 <서버 주소> > /tmp/lead-watch-host
ssh-keygen -lf /tmp/lead-watch-host                # 위 서버 지문과 같을 때만 다음 줄로
cat /tmp/lead-watch-host >> ~/.ssh/known_hosts

date +%s | ssh -F /dev/null -T -i ~/.dori/lead-watch.key -o IdentitiesOnly=yes leadwatch@<서버 주소> id
```

마지막 명령은 **아무것도 출력하지 않아야** 합니다. `uid=...`가 나오면 `command=` 제한이 걸리지 않은 것이므로 멈추고 고칩니다. SSH를 authorized_keys 없이 처리하는 도구(예: Tailscale SSH)를 거치면 이렇게 됩니다.

### 4. 감시 서버: 감시 시작

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now leadwatch
sudo systemctl status leadwatch --no-pager
sudo cat /var/lib/leadwatch/last-seen     # 3번에서 보낸 시각
```

3번을 하고 5번까지 3분이 넘게 걸리면 시험 대화에 "이연이가 멈췄어요"가 올 수 있습니다. 5번이 끝나면 "이연이가 돌아왔어요"가 옵니다.

### 5. 리드 기기: 보내기 시작

이 폴더가 `~/.dori/runtime/lead-watch/`에, `bin/work-job`이 `~/.dori/bin/`에 반영된 뒤에 합니다. `~/.dori/lead-watch.json`을 만듭니다. `port`는 22가 아닐 때만 씁니다.

```json
{"target": "leadwatch@<서버 주소>", "port": 22, "identityFile": "<홈 폴더 전체 경로>/.dori/lead-watch.key"}
```

```sh
chmod 600 ~/.dori/lead-watch.json
/opt/homebrew/opt/node@24/bin/node ~/.dori/runtime/lead-watch/send.mjs && echo sent

agent=~/Library/LaunchAgents/com.iyen.dori.lead-watch.plist
node ~/work/iyen-live/runtime/plist.mjs ~/work/iyen-live/runtime/lead-watch/com.iyen.dori.lead-watch.plist > "$agent"
plutil -lint "$agent" && launchctl bootstrap "gui/$(id -u)" "$agent"
```

감시 서버에서 `sudo cat /var/lib/leadwatch/last-seen`의 값이 30초쯤마다 커지면 됩니다. 보내지 못한 이유는 리드 기기의 `~/.dori/state/lead-watch.log`에 남습니다. `receiver_not_alive`는 수신 프로그램이 멈춰 있어 보내지 않았다는 뜻입니다.

기본이 아닌 수신 설정 파일을 쓰면 plist의 `EnvironmentVariables`에 `DORI_TELEGRAM_CONFIG`, `DORI_SLACK_CONFIG`를 넣습니다.

## 확인

`config.json`이 **시험 대화**인지 먼저 봅니다. 대화 ID와 열쇠는 보낼 때마다 다시 읽으므로 바꿔도 감시를 다시 켤 필요가 없습니다. 감시 기록은 `sudo journalctl -u leadwatch -f`로 봅니다.

| 확인 | 하는 일 | 기대 |
|---|---|---|
| 신호 끊김 | 리드 기기에서 `launchctl bootout gui/$(id -u)/com.iyen.dori.lead-watch`, 35분 기다림 | 5분 안에 "이연이가 멈췄어요" 한 번, 그 뒤 조용함 |
| 돌아옴 | 5번의 `launchctl bootstrap`을 다시 실행 | 5분 안에 "이연이가 돌아왔어요" 한 번 |
| 감시 다시 켜기 | 멈췄다는 글이 온 뒤 `sudo systemctl restart leadwatch`, 2분 기다림 | 같은 글이 또 오지 않음 |
| 수신 프로그램만 멈춤 | 텔레그램 수신 서비스를 `launchctl bootout`으로 끄고 5분 뒤 다시 등록 | 멈췄다는 글 한 번, 돌아왔다는 글 한 번 |
| 정상 재시작 | 텔레그램과 Slack 수신 서비스를 `launchctl kickstart -k`로 한 번씩 다시 시작 | 아무것도 오지 않음 |
| 열쇠 | 감시 서버의 `ubuntu` 계정에서 `cat /etc/leadwatch/telegram.token` | `Permission denied` |
| 기록 | `sudo journalctl -u leadwatch --no-pager` | `started`, `sent down`, `sent up`, `tick_failed ...`뿐이고 열쇠와 대화 ID가 없음 |

수신 서비스를 끈 동안 온 글은 늦게 전달됩니다. 바쁘지 않은 때에 합니다.

모두 맞으면 `sudo cat /var/lib/leadwatch/alert-state.json`이 `{"down":false}`인지 보고(파일이 없어도 됩니다), `sudoedit /etc/leadwatch/config.json`으로 실제 대화 ID를 넣습니다.

자동 시험은 저장소에서 실행합니다. 네트워크에 나가지 않습니다.

```sh
node --test --test-concurrency=2 runtime/lead-watch/lead-watch.test.mjs
```

## 잠시 끄기

리드 기기를 일부러 오래 끌 때는 감시 서버에서 `sudo systemctl stop leadwatch`를 먼저 하고, 리드 기기가 다시 켜진 뒤 `sudo systemctl start leadwatch`를 합니다.

## 되돌리기

감시를 먼저 끕니다. 순서를 바꾸면 멈췄다는 글이 옵니다.

```sh
# 감시 서버
sudo systemctl disable --now leadwatch
sudo rm /etc/systemd/system/leadwatch.service
sudo systemctl daemon-reload

# 리드 기기
launchctl bootout "gui/$(id -u)/com.iyen.dori.lead-watch"
rm ~/Library/LaunchAgents/com.iyen.dori.lead-watch.plist ~/.dori/lead-watch.json ~/.dori/lead-watch.key ~/.dori/lead-watch.key.pub

# 감시 서버: 열쇠, 계정, 기록까지 지우기
sudo rm -r /etc/leadwatch /opt/leadwatch
sudo userdel -r leadwatch
```

`~/.ssh/known_hosts`에 더한 서버 지문은 다른 곳에서도 쓸 수 있으므로 남겨 둡니다.
