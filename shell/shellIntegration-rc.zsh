# the temporary folder has done its part: zsh takes .zlogin and .zlogout from your own
__is_use_own_zdotdir
__is_home=${ZDOTDIR:-$HOME}

# /etc/zshrc on macOS puts HISTFILE, and the files of the sessions Terminal.app restores, into $ZDOTDIR. That is the
# temporary folder of this session: without this the history of the shell was not read and went away with the tab.
if [[ ${HISTFILE:-} == "$__is_zdotdir/.zsh_history" ]]; then
	HISTFILE=$__is_home/.zsh_history
	if [[ ${SHELL_SESSION_DIR:-} == "$__is_zdotdir"/* ]]; then
		for __is_name in ${(k)parameters[(I)SHELL_SESSION_*]}; do
			[[ ${(P)__is_name} == "$__is_zdotdir"/* ]] && typeset -g "$__is_name=$__is_home${(P)__is_name#$__is_zdotdir}"
		done
		unset __is_name
		command mkdir -m 700 -p "$SHELL_SESSION_DIR"
		# a window Terminal.app has restored goes on with its own history
		if [[ -s ${SHELL_SESSION_HISTFILE:-} ]] && (( ${+functions[shell_session_history_enable]} )); then
			fc -R "$SHELL_SESSION_HISTFILE"
			shell_session_history_enable
		fi
	fi
fi

if [[ -f $__is_home/.zshrc ]]; then
	. "$__is_home/.zshrc"
fi
unset __is_home __is_zdotdir __is_own_zdotdir
unfunction __is_use_own_zdotdir __is_use_thint_zdotdir

autoload -U add-zsh-hook

__is_prompt_start() {
	builtin printf '\e]6973;PS\a' > /dev/tty
}

__is_prompt_end() {
	builtin printf '\e]6973;PE\a' > /dev/tty
}

__is_escape_value() {
	builtin emulate -L zsh

	# Process text byte by byte, not by codepoint.
	builtin local LC_ALL=C str="$1" i byte token out=''

	for (( i = 0; i < ${#str}; ++i )); do
		byte="${str:$i:1}"

		# Escape backslashes and semi-colons
		if [ "$byte" = "\\" ]; then
			token="\\\\"
		elif [ "$byte" = ";" ]; then
			token="\\x3b"
		elif [ "$byte" = $'\n' ]; then
			token="\x0a"
		elif [ "$byte" = $'\e' ]; then
			token="\\x1b"
		elif [ "$byte" = $'\a' ]; then
			token="\\x07"
		else
			token="$byte"
		fi

		out+="$token"
	done

	builtin print -r "$out"
}

__is_update_cwd() {
	builtin printf '\e]6973;CWD;%s\a' "$(__is_escape_value "${PWD}")"
}

# Markers inside PS1 are printed every time zsh draws the prompt, including redraws from `zle reset-prompt`
# (oh-my-zsh async git info, themes that refresh the prompt). Without them the prompt end is only recorded
# once at zle-line-init, before the async part appears, and the late text is mistaken for the typed command.
__is_ps1_start=$'%{\e]6973;PS\a%}'
__is_ps1_end=$'%{\e]6973;PE\a%}'

__is_wrap_prompt() {
	[[ $PS1 == *$'\e]6973;PE'* ]] && return
	PS1="${__is_ps1_start}${PS1}${__is_ps1_end}"
}

# the exported variables, so the commands behind the lists (kubectl, aws, git) run with what this shell has, not with
# what terminalhinter saw when it started at the top of .zshrc. Written to terminalhinter's private file when something
# changed, and only a short ENV goes through the terminal.
__is_report_env() {
	[[ -n ${ISTERM_ENV_FILE:-} ]] || return 0
	builtin emulate -L zsh
	builtin local name out=''
	for name in ${(ok)parameters[(R)*export*]}; do
		case $name in _|PWD|OLDPWD|SHLVL) continue ;; esac
		out+="${name}=${(P)name}"$'\x1e'
	done
	# and the aliases and functions: one typed in full is a command, not the start of a longer name
	out+=":commands=${(kj: :)aliases} ${(kj: :)functions[(I)[^_]*]}"$'\x1e'
	[[ $out == "$__is_last_env" ]] && return
	builtin print -rn -- "$out" >| "$ISTERM_ENV_FILE" 2>/dev/null || return 0
	typeset -g __is_last_env=$out
	builtin printf '\e]6973;ENV\a'
}

__is_precmd() {
	__is_report_env
	__is_update_cwd
	if [[ ${ISTERM_TESTING:-} == "1" ]]; then
		PS1="%{$(__is_prompt_start)%}> %{$(__is_prompt_end)%}"
	fi
	__is_wrap_prompt
}

if (( ${+widgets[zle-line-init]} )); then
	zle -A zle-line-init __is_orig_zle_line_init
	__is_zle_line_init() {
		__is_prompt_start
		zle __is_orig_zle_line_init
		__is_prompt_end
	}
else
	__is_zle_line_init() {
		__is_prompt_start
		__is_prompt_end
	}
fi
zle -N zle-line-init __is_zle_line_init

add-zsh-hook precmd __is_precmd

# the exit code of the command that just ran, so a failed one can be offered a fix at the next prompt; it has to be
# the first precmd hook, the ones before it would change $?
__is_report_status() {
	builtin printf '\e]6973;EX;%s\a' "$?"
}
precmd_functions=(__is_report_status ${precmd_functions[@]:#__is_report_status})