#!/bin/zsh
set -eu
# Keep inherited model credentials out of every child except server.mjs.
if [[ -n "${MODELBEST_API_KEY+x}" ]]; then typeset +x MODELBEST_API_KEY; fi
cd "${0:A:h}"
if [[ -d shift ]]; then cd shift; fi
export PATH="$PWD/../runtime:/opt/homebrew/bin:/usr/local/bin:$PATH"
if [[ "$(uname -m)" != arm64 ]]; then export PATH="/usr/local/bin:$PATH"; fi
if ! node -e 'process.exit(parseInt(process.versions.node)<24?1:0)' || ! ffmpeg -version >/dev/null; then
 echo '需要 Node.js 24+ 和 FFmpeg。若系统阻止运行，请按 macOS 提示检查应用来源。';exit 1
fi
export PORT="${PORT:-5181}"
export SHIFT_MODE="${SHIFT_MODE:-replay}"
if [[ "${SHIFT_VISION:-}" == local-seat ]]; then
  echo 'local-seat 已停用。请明确改为 SHIFT_MODE=live SHIFT_VISION=cloud，重新标定和授权后手动开始。'
  exit 1
fi
if [[ -n "${SHIFT_VISION+x}" && ( "$SHIFT_MODE" != live || "$SHIFT_VISION" != cloud ) ]]; then
  echo '仅实机模式接受 SHIFT_VISION=cloud。'; exit 1
fi
url="http://127.0.0.1:$PORT"
ready(){
  local expected="\"product\":\"shift-vision\",\"mode\":\"$SHIFT_MODE\""
  if [[ "$SHIFT_MODE" == live ]]; then expected+=',"protocol":"controlled-v1"'; fi
  curl --max-time 1 -fs "$url/health" | grep -Fq "$expected"
}
launch_shift_browser(){ echo "${url}　$SHIFT_MODE"; if [[ "${SHIFT_HEADLESS:-0}" != 1 ]]; then /usr/bin/open "$url"; fi; }
if ready; then launch_shift_browser; exit 0; fi
(if [[ -n "${MODELBEST_API_KEY+x}" ]]; then export MODELBEST_API_KEY; fi; exec node server.mjs) &
serverpid=$!
trap 'kill "$serverpid" 2>/dev/null || true' EXIT
for attempt in {1..50}; do
 if ready; then launch_shift_browser; wait "$serverpid"; exit 0; fi
 if ! kill -0 "$serverpid" 2>/dev/null; then echo '启动失败，请检查端口、模式及运行环境。'; exit 1; fi
 sleep .2
done
echo '服务未就绪';exit 1
