# the terminal this session runs in: a shell that inherits ISTERM but has another terminal (tmux, screen or VS Code
# opened from here) starts a terminalhinter of its own
# (PowerShell 5.1 has no Platform, and Set-StrictMode in the profile makes an error of .Platform there)
if ($PSVersionTable['Platform'] -eq 'Unix' -and -not $env:ISTERM_TTY) { $env:ISTERM_TTY = tty }

$Global:__IsOriginalPrompt = $function:Prompt

function Global:__IsTestingPrompt() {
    return "PS > "
}
if ($env:ISTERM_TESTING -eq "1") {
    $Global:__IsOriginalPrompt = $function:__IsTestingPrompt
}

function Global:__IS-Escape-Value([string]$value) {
    [regex]::Replace($value, "[$([char]0x1b)$([char]0x07)\\\n;]", { param($match)
            -Join (
                [System.Text.Encoding]::UTF8.GetBytes($match.Value) | ForEach-Object { '\x{0:x2}' -f $_ }
            )
        })
}

# the environment variables, so the commands behind the lists (kubectl, aws, git) run with what this shell has, not
# with what terminalhinter saw when it started. Written to terminalhinter's private file when something changed, and
# only a short ENV goes through the terminal. 0x1e separates them.
function Global:__IS-Report-Env() {
    if (-not $env:ISTERM_ENV_FILE) { return "" }
    $Entries = foreach ($Var in Get-ChildItem env:) {
        if ($Var.Name -in @('_', 'PWD', 'OLDPWD', 'SHLVL')) { continue }
        "$($Var.Name)=$($Var.Value)"
    }
    # and the aliases and functions: one typed in full is a command, not the start of a longer name
    $Entries = @($Entries) + ":commands=$((Get-ChildItem alias:, function:).Name -join ' ')"
    $Joined = $Entries -join [char]0x1e
    if ($Joined -ceq $Global:__IsLastEnv) { return "" }
    try { [System.IO.File]::WriteAllText($env:ISTERM_ENV_FILE, $Joined) } catch { return "" }
    $Global:__IsLastEnv = $Joined
    return "$([char]0x1b)]6973;ENV`a"
}

function Global:Prompt() {
    # the exit code of the command that just ran, so a failed one can be offered a fix at the next prompt
    $IsOk = $?
    # Set-StrictMode in the profile would make an error of every variable below that has no value yet
    Set-StrictMode -Off
    $IsCode = $Global:LASTEXITCODE
    $IsStatus = if ($IsOk) { 0 } elseif ($IsCode) { $IsCode } else { 1 }
    $Result = "$([char]0x1b)]6973;EX;$IsStatus`a"
    $Result += __IS-Report-Env
    $Result += "$([char]0x1b)]6973;PS`a"
    # the prompt from the profile reads $? of the command that just ran: a hidden error sets it back
    if (-not $IsOk) { Write-Error "failure" -ErrorAction Ignore }
    $OriginalPrompt += $Global:__IsOriginalPrompt.Invoke()
    $Result += $OriginalPrompt
    $Result += "$([char]0x1b)]6973;PE`a"

    $Result += if ($pwd.Provider.Name -eq 'FileSystem') { "$([char]0x1b)]6973;CWD;$(__IS-Escape-Value $pwd.ProviderPath)`a" }
    return $Result
}