#!/bin/zsh
set -eu
cd "${0:A:h}"
if [[ -d shift ]]; then cd shift; fi
export PATH="$PWD/../runtime:/opt/homebrew/bin:/usr/local/bin:$PATH"
if [[ "$(uname -m)" != arm64 ]]; then export PATH="/usr/local/bin:$PATH"; fi
if ! node -e 'process.exit(parseInt(process.versions.node)<24?1:0)' || ! ffmpeg -version >/dev/null; then
 echo '需要 Node.js 24+ 和 FFmpeg。若系统阻止运行，请按 macOS 提示检查应用来源。';exit 1
fi
export PORT="${PORT:-5181}"
export SHIFT_MODE="${SHIFT_MODE:-replay}"
if [[ "$SHIFT_MODE" == "live" && -z "${MODELBEST_API_KEY:-}" && -f "$HOME/.config/xijian/env.sh" ]]; then
  source "$HOME/.config/xijian/env.sh"
fi
url="http://127.0.0.1:$PORT"
ready(){ /usr/bin/curl --max-time 1 -fs "$url/health" | /usr/bin/grep -Fq "\"product\":\"shift-vision\",\"mode\":\"$SHIFT_MODE\""; }
launch_shift_browser(){ echo "${url}　$SHIFT_MODE"; if [[ "${SHIFT_HEADLESS:-0}" != 1 ]]; then /usr/bin/open "$url"; fi; }
if ready; then launch_shift_browser; exit 0; fi
node server.mjs &
serverpid=$!
trap 'kill "$serverpid" 2>/dev/null || true' EXIT
for attempt in {1..50}; do
 if ready; then launch_shift_browser; wait "$serverpid"; exit 0; fi
 if ! kill -0 "$serverpid" 2>/dev/null; then echo '启动失败，请检查端口、模式及运行环境。'; exit 1; fi
 sleep .2
done
echo '服务未就绪';exit 1
