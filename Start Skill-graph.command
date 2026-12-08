#!/bin/bash

fail() {
  printf '\n%s\n' "$1" >&2
  if [[ -t 0 ]]; then read -r -p 'Press Return to close. '; fi
  exit 1
}

cd -- "$(/usr/bin/dirname "$0")" || fail 'Could not open the Skill-graph folder.'
tools_dir="$PWD/.skill-graph/tools"

node_ready() {
  node -e 'var v = process.versions.node.split(".").map(Number); process.exit(v[0] > 20 || (v[0] === 20 && v[1] >= 3) ? 0 : 1)' >/dev/null 2>&1 &&
    npm --version >/dev/null 2>&1
}

install_node() (
  set -e
  version=v24.23.0
  case "$(/usr/bin/uname -m)" in
    arm64) arch=arm64; checksum=fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6 ;;
    x86_64) arch=x64; checksum=fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666 ;;
    *) echo 'This launcher supports Apple silicon and Intel Macs.' >&2; exit 1 ;;
  esac
  distribution="node-$version-darwin-$arch"
  /bin/mkdir -p "$tools_dir"
  stage=$(/usr/bin/mktemp -d "$tools_dir/.download.XXXXXXXX")
  trap '/bin/rm -rf "$stage"' EXIT
  cd "$stage"
  echo "Downloading Node.js $version and npm for this copy of Skill-graph…"
  /usr/bin/curl --fail --show-error --silent --location --proto '=https' --proto-redir '=https' --retry 2 \
    --output node.tar.gz "https://nodejs.org/dist/$version/$distribution.tar.gz"
  printf '%s  node.tar.gz\n' "$checksum" | /usr/bin/shasum -a 256 --check
  /usr/bin/tar -xzf node.tar.gz
  PATH="$stage/$distribution/bin:$PATH" node_ready
  # Publish only a verified, complete runtime, also when two launches overlap.
  /bin/mv -n "$distribution" "$tools_dir/"
  /bin/ln -s "$distribution" selected-runtime
  /bin/mv -fh selected-runtime "$tools_dir/node"
)

if ! node_ready; then
  export PATH="$tools_dir/node/bin:$PATH"
  if ! node_ready; then
    # Run outside an if/OR list so errexit stops the installer at the first failure.
    install_node
    install_status=$?
    if (( install_status != 0 )); then
      fail 'Node.js setup failed. Check the message above, the internet connection and folder permissions, then reopen the launcher. You can also install Node.js LTS from https://nodejs.org/en/download.'
    fi
    node_ready || fail "The private Node.js runtime could not start. Install Node.js LTS from https://nodejs.org/en/download and reopen the launcher."
  fi
fi

npm run setup || fail 'The app packages could not be installed. Check the npm message above and reopen the launcher to retry.'

export PATH="$PATH:$tools_dir/codex/bin"
codex_cli=${CODEX_BIN:-codex}
if [[ -t 0 ]] && ! "$codex_cli" login status >/dev/null 2>&1; then
  read -r -p 'Set up Codex for AI workflows now? [Y/n] ' answer
  if [[ -z $answer || $answer == [Yy]* ]]; then
    if ! command -v "$codex_cli" >/dev/null && [[ -z ${CODEX_BIN:-} ]]; then
      npm install --global --prefix "$tools_dir/codex" --no-audit --no-fund @openai/codex ||
        echo 'Codex installation failed. You can retry by reopening the launcher.' >&2
    fi
    if command -v "$codex_cli" >/dev/null; then
      "$codex_cli" login || echo 'Codex sign-in was not completed. You can still explore the app.' >&2
    else
      echo 'Codex is unavailable. Starting the app so you can explore or use a local provider.' >&2
    fi
  fi
fi

exec node server.js --open
