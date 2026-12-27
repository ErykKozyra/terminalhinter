# the terminal this session runs in: a shell that inherits ISTERM but has another terminal (tmux, screen or VS Code
# opened from here) starts a terminalhinter of its own
export ISTERM_TTY=$TTY

if [[ -f $USER_ZDOTDIR/.zshenv ]]; then
	IS_ZDOTDIR=$ZDOTDIR
	ZDOTDIR=$USER_ZDOTDIR

	# prevent recursion
	if [[ $USER_ZDOTDIR != $IS_ZDOTDIR ]]; then
		. $USER_ZDOTDIR/.zshenv
	fi

	USER_ZDOTDIR=$ZDOTDIR
	ZDOTDIR=$IS_ZDOTDIR
fi
