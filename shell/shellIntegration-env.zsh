# the terminal this session runs in: a shell that inherits ISTERM but has another terminal (tmux, screen or VS Code
# opened from here) starts a terminalhinter of its own
export ISTERM_TTY=${TTY:-}

# zsh takes its startup files from $ZDOTDIR, a temporary folder until .zshrc. Your own files get the ZDOTDIR they have
# without terminalhinter, for most people none, and what they set stays: its flag and its value are kept here.
__is_zdotdir=${ZDOTDIR:-}
__is_own_zdotdir=()

__is_use_own_zdotdir() {
	builtin emulate -L zsh
	builtin unset ZDOTDIR
	(( $#__is_own_zdotdir )) && builtin typeset -g $__is_own_zdotdir[1] ZDOTDIR=$__is_own_zdotdir[2]
	return 0
}

__is_use_thint_zdotdir() {
	builtin emulate -L zsh
	__is_own_zdotdir=()
	if [[ ${(t)ZDOTDIR} == *export* ]]; then
		__is_own_zdotdir=(-x "$ZDOTDIR")
	elif (( ${+ZDOTDIR} )); then
		__is_own_zdotdir=(+x "$ZDOTDIR")
	fi
	ZDOTDIR=$__is_zdotdir
}

# With `export ZDOTDIR=~/.config/zsh` in ~/.zshenv, a new terminal reads that file first, while there is no ZDOTDIR yet.
# The shell outside has read it and hands ZDOTDIR down, so without this the rest of the file was lost.
__is_moved=
if [[ -n ${ISTERM_ZDOTDIR:-} ]]; then
	if [[ $ISTERM_ZDOTDIR != $HOME && -f $HOME/.zshenv && "$(<$HOME/.zshenv)" == *ZDOTDIR* ]]; then
		__is_moved=$ISTERM_ZDOTDIR
	else
		__is_own_zdotdir=(-x "$ISTERM_ZDOTDIR")
	fi
	unset ISTERM_ZDOTDIR
fi

__is_use_own_zdotdir
if [[ -f ${ZDOTDIR:-$HOME}/.zshenv ]]; then
	. "${ZDOTDIR:-$HOME}/.zshenv"
fi
if [[ -n $__is_moved && -z ${ZDOTDIR:-} ]]; then
	export ZDOTDIR=$__is_moved
fi
unset __is_moved
__is_use_thint_zdotdir
