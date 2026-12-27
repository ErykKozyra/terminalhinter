# the terminal this session runs in: a shell that inherits ISTERM but has another terminal (tmux, screen or VS Code
# opened from here) starts a terminalhinter of its own
if [[ "$OSTYPE" != msys* && "$OSTYPE" != cygwin* ]]; then
	export ISTERM_TTY=$(tty)
fi

# Everything is defined before the config is loaded: its aliases do not get into these functions, and a DEBUG trap it
# sets sees one command of terminalhinter, not all of them.

__is_prompt_start() {
	builtin printf '\e]6973;PS\a'
}

__is_prompt_end() {
	builtin printf '\e]6973;PE\a'
}

__is_escape_value() {
	# Process text byte by byte, not by codepoint.
	builtin local LC_ALL=C str="${1}" i byte token out=''

	for (( i=0; i < "${#str}"; ++i )); do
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

	builtin printf '%s\n' "${out}"
}

__is_update_cwd() {
	builtin local __is_dir=$PWD
	# Git Bash and Cygwin: the Windows path (C:\Users\...), since /tmp or /home are mounts that only bash knows
	if [[ "$OSTYPE" == msys* || "$OSTYPE" == cygwin* ]]; then
		if [[ "$PWD" != "${__is_cwd_seen:-}" ]]; then
			__is_cwd_seen=$PWD
			__is_cwd_win=$(builtin pwd -W 2>/dev/null || cygpath -w "$PWD" 2>/dev/null || builtin printf '%s' "$PWD")
		fi
		__is_dir=$__is_cwd_win
	fi
	builtin printf '\e]6973;CWD;%s\a' "$(__is_escape_value "$__is_dir")"
}

# the exit code of the command that just ran, so a failed one can be offered a fix at the next prompt
__is_report_status() {
	builtin printf '\e]6973;EX;%s\a' "$1"
}

# the exported variables, so the commands behind the lists (kubectl, aws, git) run with what this shell has, not with
# what terminalhinter saw when it started at the top of .bashrc. Written to terminalhinter's private file when
# something changed, and only a short ENV goes through the terminal.
__is_report_env() {
	[[ -n "${ISTERM_ENV_FILE:-}" ]] || return 0
	builtin local name out='' rs=$'\x1e' names
	names=$(builtin compgen -e; builtin printf ':'; builtin compgen -A alias -A function -X '_*' || :)
	for name in ${names%%:*}; do
		case $name in _|PWD|OLDPWD|SHLVL|BASH_*) continue ;; esac
		out+="${name}=${!name-}${rs}"
	done
	# and the aliases and functions: one typed in full is a command, not the start of a longer name
	out+=":commands=${names#*:}${rs}"
	[[ "$out" == "${__is_last_env:-}" ]] && return
	builtin printf '%s' "$out" >| "$ISTERM_ENV_FILE" 2>/dev/null || return 0
	__is_last_env=$out
	builtin printf '\e]6973;ENV\a'
}

__is_update_prompt() {
	if [[ "${__is_custom_PS1:-}" == "" || "$__is_custom_PS1" != "$PS1" ]]; then
		__is_original_PS1=$PS1
		if [[ "${ISTERM_TESTING:-}" == "1" ]]; then
			__is_original_PS1="> "
		fi
		__is_custom_PS1="\[$(__is_prompt_start)\]$__is_original_PS1\[$(__is_prompt_end)\]"
		PS1="$__is_custom_PS1"
	fi
}

__is_precmd() {
	__is_report_status "${1:-$?}"
	__is_report_env
	__is_update_cwd
	__is_update_prompt
}

__is_set_status() {
	return "${1:-0}"
}

# The prompt commands of the config find $? and PIPESTATUS as the command that just ran left them, as they do without
# terminalhinter. They run in this function (its own names all start with __is_), so that a DEBUG trap does not see
# them: starship starts its clock with one in the bash of macOS.
__is_prompt_command() {
	__is_status=$? __is_pipe_status=("${PIPESTATUS[@]}")
	builtin local __is_cmd __is_codes="__is_set_status $__is_status"
	if [[ "${__is_pipe_status[*]}" != "$__is_status" ]]; then
		builtin printf -v __is_codes ' | (exit %s)' "${__is_pipe_status[@]}"
		__is_codes=${__is_codes:3}
		# `! false | true`: the code is the opposite of the last one
		[[ "${__is_pipe_status[${#__is_pipe_status[@]}-1]}" == "$__is_status" || "$SHELLOPTS" == *pipefail* ]] || __is_codes="! $__is_codes"
	fi
	# with set -e an error on its own would end the shell here
	(( __is_status == 0 )) || __is_codes+=' && :'
	for __is_cmd in ${__is_original_prompt_command[@]+"${__is_original_prompt_command[@]}"}; do
		[[ -z "$__is_cmd" ]] || builtin eval "$__is_codes"$'\n'"$__is_cmd" || :
	done
	__is_precmd "$__is_status"
}

# from the prompt itself, for a PROMPT_COMMAND that nobody may change (readonly, on some company machines)
__is_report_in_prompt() {
	__is_report_status "$1"
	__is_report_env
	__is_update_cwd
	return "$1"
}

# with bash-preexec: a prompt command that ran after the precmd functions has set the prompt anew
__is_prompt_set_again() {
	[[ "$PS1" == "$__is_custom_PS1" ]] || __is_precmd "${__bp_last_ret_value:-0}"
}

__is_install() {
	if [[ -n "${bash_preexec_imported:-}${__bp_imported:-}" ]]; then
		# the config loads bash-preexec, which runs what is in precmd_functions
		precmd_functions+=(__is_precmd)
		# it sets itself up at the first prompt, with a line that has to stay the last one
		if [[ -n "${__bp_install_string:-}" && "${PROMPT_COMMAND:-}" == *"$__bp_install_string"* ]]; then
			PROMPT_COMMAND=${PROMPT_COMMAND%%"$__bp_install_string"*}$'__is_prompt_set_again\n'$__bp_install_string${PROMPT_COMMAND#*"$__bp_install_string"}
		fi
	elif [[ "$(builtin declare -p PROMPT_COMMAND 2>/dev/null)" =~ ^declare\ -[a-zA-Z]*r ]]; then
		__is_update_prompt
		PS1="\[\$(__is_report_in_prompt \$?)\]$PS1"
		return
	else
		__is_original_prompt_command=(${PROMPT_COMMAND[@]+"${PROMPT_COMMAND[@]}"})
		# several of them in an array came with bash 5.1, an older one runs the first
		(( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 501 )) || __is_original_prompt_command=("${PROMPT_COMMAND:-}")
		builtin unset PROMPT_COMMAND
		PROMPT_COMMAND=__is_prompt_command
	fi
	# a bash started from this one has none of these functions
	builtin export -n PROMPT_COMMAND
	__is_precmd
}

if [ -z "${ISTERM_LOGIN:-}" ]; then
	if [ -r ~/.bashrc ]; then
		. ~/.bashrc
	fi
else
	if [ -r /etc/profile ]; then
		. /etc/profile
	fi
	# execute the first that exists
	if [ -r ~/.bash_profile ]; then
		. ~/.bash_profile
	elif [ -r ~/.bash_login ]; then
		. ~/.bash_login
	elif [ -r ~/.profile ]; then
		. ~/.profile
	fi
fi

__is_install
