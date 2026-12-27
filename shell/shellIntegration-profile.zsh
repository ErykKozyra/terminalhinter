__is_use_own_zdotdir
if [[ -f ${ZDOTDIR:-$HOME}/.zprofile ]]; then
	. "${ZDOTDIR:-$HOME}/.zprofile"
fi
__is_use_thint_zdotdir
