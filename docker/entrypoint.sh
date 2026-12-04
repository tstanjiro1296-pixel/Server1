#!/usr/bin/env bash
set -euo pipefail

mkdir -p /workspace /root /home /tmp /opt /var/log
chmod 1777 /tmp

if ! grep -q "# >>> weblinux >>>" /root/.bashrc 2>/dev/null; then
  cat <<'EOF' >> /root/.bashrc

# >>> weblinux >>>
if [ -n "$PS1" ] || [[ $- == *i* ]]; then
  export TERM="${TERM:-xterm-256color}"
  export COLORTERM="${COLORTERM:-truecolor}"
  export PS1='\[\e[1;32m\]root@weblinux\[\e[0m\]:\[\e[1;34m\]\w\[\e[0m\]# '
  shopt -s checkwinsize histappend 2>/dev/null || true
  export HISTFILE="/root/.bash_history"
  export HISTSIZE=5000
  export HISTFILESIZE=10000
  export HISTCONTROL=ignoreboth
  alias ls='ls --color=auto'
  alias ll='ls -alF'
  alias la='ls -A'
  alias grep='grep --color=auto'
  if [ -f /usr/share/bash-completion/bash_completion ]; then
    . /usr/share/bash-completion/bash_completion
  fi
fi
# <<< weblinux <<<
EOF
fi

exec "$@"
