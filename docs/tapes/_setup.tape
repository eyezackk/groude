# Shared hidden setup: isolated config, groude on PATH, no Rex/tmux (background backend), clean prompt.
Hide
Type "unset REX_BLOCK TMUX; export GROUDE_HOME=/tmp/groude-demo GB=$(mktemp -d); rm -rf /tmp/groude-demo; ln -sf $PWD/bin/groude.mjs $GB/groude; export PATH=$GB:$PATH; export PS1='\[\e[38;5;245m\]~/groude\[\e[0m\] \[\e[36m\]❯\[\e[0m\] '; clear" Enter
Sleep 500ms
Show
