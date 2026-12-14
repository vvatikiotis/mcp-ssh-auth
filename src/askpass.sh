#!/bin/sh
# SSH_ASKPASS helper of ssh-secrets-mcp. ssh runs it with its prompt as $1; everything else comes from the
# environment the MCP server gives ssh:
#   SSH_SECRETS_MCP_EXPECT   <login-user>@<hostname>
#   SSH_SECRETS_MCP_PROXIED  non-empty when the Route has a ProxyJump or ProxyCommand
#   SSH_SECRETS_MCP_ENTRY    the pass entry of the Login user
#   SSH_SECRETS_MCP_PASS     pass, by absolute path
#   SSH_SECRETS_MCP_PATH     the fixed PATH pass runs with
#   SSH_SECRETS_MCP_HOME     HOME for pass
#   SSH_SECRETS_MCP_STORE    the pass store (PASSWORD_STORE_DIR)
#   SSH_SECRETS_MCP_TAG      a random tag for the lines this helper writes to stderr
#   SSH_SECRETS_MCP_ONCE     a folder created at the first answer: one password attempt per login
#   SSH_SECRETS_MCP_FAIL     if set, the entry cannot be read: report this instead of reading
#
# Only the plain password prompts for SSH_SECRETS_MCP_EXPECT are answered: "<user>@<host>'s password:" or
# "(<user>@<host>) Password:", and a bare "Password:" only without a proxy (a jump host could be asking).
# Anything else (another user or host, key passphrase, OTP, host key, new password) gets no answer (exit 1).
# The Credential is read with pass, never by running gpg here, and only ever goes to stdout, which ssh reads.

[ -n "$SSH_SECRETS_MCP_EXPECT" ] || exit 1

say() { printf 'ssh-secrets-mcp %s %s\n' "$SSH_SECRETS_MCP_TAG" "$1" >&2; }

# Strip the expected target literally (quoted, so no pattern matching), then check the rest.
case $1 in
"$SSH_SECRETS_MCP_EXPECT's "*) rest=${1#"$SSH_SECRETS_MCP_EXPECT's "} ;;
"($SSH_SECRETS_MCP_EXPECT) "*) rest=${1#"($SSH_SECRETS_MCP_EXPECT) "} ;;
*) [ -z "$SSH_SECRETS_MCP_PROXIED" ] || exit 1; rest=$1 ;;
esac
# The rest must be "password:" in any letter case, then only blanks, on one line.
nl='
'
tab=$(printf '\t')
cr=$(printf '\r')
case $rest in *"$nl"*) exit 1 ;; esac
case $rest in
[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]:*) after=${rest#????????:} ;;
*) exit 1 ;;
esac
case $after in *[!" $tab"]*) exit 1 ;; esac

# One password attempt: mkdir fails if an earlier prompt of this login was answered.
mkdir -- "$SSH_SECRETS_MCP_ONCE" 2>/dev/null || exit 1

if [ -n "${SSH_SECRETS_MCP_FAIL+set}" ]; then
  say "error $SSH_SECRETS_MCP_FAIL"
  exit 1
fi

say read-start
pw=$(/usr/bin/env -i HOME="$SSH_SECRETS_MCP_HOME" PATH="$SSH_SECRETS_MCP_PATH" \
  PASSWORD_STORE_DIR="$SSH_SECRETS_MCP_STORE" "$SSH_SECRETS_MCP_PASS" show -- "$SSH_SECRETS_MCP_ENTRY")
status=$?
say read-end
if [ "$status" -ne 0 ]; then
  say "error pass could not read entry $SSH_SECRETS_MCP_ENTRY (exit $status)."
  exit 1
fi
# First line only, without one trailing CR; never send an empty password.
line=${pw%%"$nl"*}
line=${line%"$cr"}
if [ -z "$line" ]; then
  say "error pass entry $SSH_SECRETS_MCP_ENTRY has an empty first line; nothing was sent."
  exit 1
fi
printf '%s\n' "$line"
