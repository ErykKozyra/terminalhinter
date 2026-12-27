# the terminal this session runs in: a shell that inherits ISTERM but has another terminal (tmux, screen or VS Code
# opened from here) starts a terminalhinter of its own
set --query ISTERM_TTY; or set --global --export ISTERM_TTY (tty)

function __is_copy_function; functions $argv[1] | sed "s/^function $argv[1]/function $argv[2]/" | source; end
function __is_prompt_start; printf '\e]6973;PS\a'; end
function __is_prompt_end; printf '\e]6973;PE\a'; end

__is_copy_function fish_prompt is_user_prompt

function __is_escape_value
	echo $argv \
	| string replace -a '\\' '\\\\' \
	| string replace -a ';' '\\x3b' \
	| string replace -a \e '\\x1b' \
	| string replace -a \a '\\x07' \
	| string split \n | string join '\x0a' \
	;
end
# the exported variables, so the commands behind the lists (kubectl, aws, git) run with what this shell has, not with
# what terminalhinter saw when it started. Written to terminalhinter's private file when something changed, and only
# a short ENV goes through the terminal.
function __is_report_env --on-event fish_prompt
	set -q ISTERM_ENV_FILE; or return
	set --local entries
	for name in (set --names --export)
		contains -- $name _ PWD OLDPWD SHLVL; and continue
		if string match -q -- '*PATH' $name
			set --append entries "$name="(string join : -- $$name)
		else
			set --append entries "$name="(string join ' ' -- $$name)
		end
	end
	# and the functions (aliases are functions here) and abbreviations: one typed in full is a command, not the start of
	# a longer name
	set --append entries ":commands="(string join ' ' -- (functions --names) (abbr --list))
	set --local joined (string join \x1e -- $entries)
	test "$joined" = "$__is_last_env"; and return
	printf '%s\x1e' $entries >$ISTERM_ENV_FILE 2>/dev/null; or return
	set --global __is_last_env $joined
	printf '\e]6973;ENV\a'
end
function __is_update_cwd --on-event fish_prompt; set __is_cwd (__is_escape_value "$PWD"); printf "\e]6973;CWD;%s\a" $__is_cwd; end

if [ "$ISTERM_TESTING" = "1" ]
	function is_user_prompt; printf '> '; end
	set -Ua fish_features no-query-term
end

# the exit code of the command that just ran, so a failed one can be offered a fix at the next prompt
function __is_report_status; printf '\e]6973;EX;%s\a' $argv[1]; end

function fish_prompt
	set --local __is_status $status
	# first of all: the prompt can show $status and $pipestatus of the command that just ran
	set --local __user_prompt (is_user_prompt)
	__is_report_status $__is_status
	__is_prompt_start
	# line by line as it came, the last one without a line end; as data, so a literal % is not a printf conversion
	set --query __user_prompt[2]; and printf '%s\n' $__user_prompt[1..-2]
	printf '%s' $__user_prompt[-1]
	__is_prompt_end
end
