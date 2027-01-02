@area-api
Feature: Calling a REST API
  As an Operator
  I want the agent to call a Host's REST API through an API profile, with the MCP server sending the Credential itself
  So that the agent can use the API without ever getting its Credential or Access token from a result

  Without an open Connection to the profile's Host, `id-tools-no-connection` applies.

  Design rule: API-agnostic.

  - The MCP server has no code, tools or rules for a specific product: no Keycloak tools, only `api_get` and `api_write`.
  - Every authentication method is a generic scheme that the API profile configures (bearer token, a token in a named header, basic auth, OAuth2 grants), never one vendor's scheme.
  - Everything specific to one API (base URL, token path, client id, header name, user name, blocked paths) is in its API profile in the config file.
  - More APIs are expected soon, so the profile's `auth.type` names the method and new methods are new types.

  @id-api-profile-unknown
  Scenario: A `profile` that is not in the config file
    Given `profile` is not in the config file
    Then the call fails without sending anything

  @id-api-request-from-mcp-server
  Scenario: The MCP server sends the request itself
    See ADR 0003.

    Known limit: with an `http` `base_url` the MCP server cannot check which program answers at that address. A program of the Login user that listens there gets the request, with the Credential or Access token in it. `ssh_connect` warns the Operator about each such profile (see `id-connect-http-profile-warning`).

    Given an `api_get` or `api_write` call
    Then the MCP server sends the HTTP request itself, from its own process on the local machine, through an SSH forward on the Host's Connection
    And no curl and no other process runs on the Host for the call
    And with an `https` `base_url`, no Credential or Access token is sent to a program on the Host that does not hold a valid certificate for the host name in `base_url`

  @id-api-forward
  Scenario: The forward on the Host's Connection
    Given an `api_get` or `api_write` call
    Then the forward is added to the existing master Connection (`ssh -O forward`): no new login, whatever `ControlMaster` `~/.ssh/config` sets (see `id-tools-ssh-o-forward-control-master`), and no new approval
    And its local end is a Unix socket in the MCP server's subfolder of the control socket folder, never a TCP port
    And its remote end is the address and port in the profile's `base_url`, as seen from the Host

  @id-api-forward-opens
  Scenario: The first API call of a profile opens the forward
    When the first API call of a profile needs the forward
    Then the MCP server opens it

  @id-api-forward-closes
  Scenario: The forward closes with the Connection
    Given the forward of a profile is open
    When its Connection closes
    Then the forward closes

  @id-api-forward-socket-unchecked
  Scenario: The socket of an open forward cannot be checked
    Given the profile's forward is open and its socket exists but cannot be checked
    Then the call fails before the Credential is read, nothing is sent, and no second forward is added
    And the error names the forward socket and the error code
    And on example-host-2, with the error code `EACCES`, the error is:
      """
      The forward socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/fwd-Qr78St90Uv12Wx34 on the Connection to 'example-host-2' cannot be checked: EACCES. Nothing was sent. The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld /tmp/ssh-secrets-mcp-501 /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78' (Operator-Guide.md, "A control socket cannot be checked").
      """
    And it ends with the sentence on what the Operator checks (see `id-unreadable-operator-check-sentence`)

  @id-api-new-forward-socket-unchecked
  Scenario: The socket of a new forward cannot be checked
    Known limit: the master keeps the forward until it exits.

    Given `ssh -O forward` succeeded
    When the new forward socket exists but cannot be checked
    Then the call fails, nothing is sent, the MCP server removes the socket file, and the forward does not count as open
    And for the forward to localhost:8080 on example-host-2, with the error code `EACCES`, the error is:
      """
      Added the forward to localhost:8080 on the Connection to 'example-host-2', but its socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/fwd-Qr78St90Uv12Wx34 cannot be checked: EACCES. Nothing was sent. The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld /tmp/ssh-secrets-mcp-501 /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78' (Operator-Guide.md, "A control socket cannot be checked").
      """
    And it ends with the sentence on what the Operator checks (see `id-unreadable-operator-check-sentence`)

  @id-api-host-header
  Scenario: The `Host` header and the TLS SNI value
    Given an `api_get` or `api_write` call
    Then the request carries the `Host` header (and, for `https`, the TLS SNI value) of `base_url`

  @id-api-https-verify
  Scenario: The certificate of an `https` API is always verified
    A `ca_file` outside `~/.config/ssh-secrets-mcp/` makes the profile bad (see `id-api-ca-file-elsewhere`).

    Given an API profile with an `https` `base_url`
    Then the certificate is always verified against the host name in `base_url`, with the CAs that Node trusts (its own list, `NODE_EXTRA_CA_CERTS` and the system's trusted CAs) plus, if set, the profile's optional `ca_file` (a CA certificate for internal or self-signed certificates, inside `~/.config/ssh-secrets-mcp/`)
    And there is no option to turn verification off

  @id-api-https-verify-fails
  Scenario: Verification of the certificate fails
    Given an API profile with an `https` `base_url`
    And verification fails
    Then the call fails, naming the reason (for example "certificate has expired" or "name does not match")
    And no Credential is sent

  @id-api-https-untrusted-ca
  Scenario: No CA that the MCP server trusts signed the certificate
    The MCP server already trusts the system's CAs, so the hint changes nothing.

    Given an API profile with an `https` `base_url`
    And verification fails because no CA the MCP server trusts signed the certificate (OpenSSL's `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `UNABLE_TO_GET_ISSUER_CERT`, `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `SELF_SIGNED_CERT_IN_CHAIN` or `DEPTH_ZERO_SELF_SIGNED_CERT`)
    Then the error also says what the Operator changes
    And it never passes on the hint that recent Node versions add, to run Node with `--use-system-ca`
    And for the API profile `example-host-2-app` at `https://localhost:8443` on example-host-2 the error is:
      """
      The request to API profile 'example-host-2-app' (https://localhost:8443, as seen from 'example-host-2') failed: unable to verify the first certificate. Trust the CA in the system store, or set ca_file in the profile.
      """

  @id-api-https-other-reasons
  Scenario: Other reasons get no advice
    Trusting a CA does not fix them.

    Given an API profile with an `https` `base_url`
    And verification fails for another reason, such as an expired certificate or a wrong name
    Then the error gets no advice

  @id-api-https-token-request
  Scenario: Verification fails on the token request
    Given a `client_credentials` profile with an `https` `base_url`
    And verification fails on its token request
    Then the token request fails the same way, with the same advice, as in `id-api-https-verify-fails`, `id-api-https-untrusted-ca` and `id-api-https-other-reasons`

  @id-api-ca-file-forms
  Scenario: The three forms of `ca_file`
    For example, `ca_file: ca.pem`, `ca_file: ~/.config/ssh-secrets-mcp/ca.pem` and `ca_file: /Users/example-user/.config/ssh-secrets-mcp/ca.pem` all name `/Users/example-user/.config/ssh-secrets-mcp/ca.pem`; `ca_file: certs/ca.pem` names the file in its `certs` folder.

    Given a `ca_file`
    Then it is written in one of three forms:
      | Form                     | What it names                                                                                                   |
      | An absolute path         | that path                                                                                                       |
      | A path starting with `~/` | a path where `~` is the home folder whose `.config/ssh-secrets-mcp/` the config file was read from            |
      | A relative path          | a path resolved against `~/.config/ssh-secrets-mcp/`; a bare file name names a file in that folder             |

  @id-api-ca-file-elsewhere
  Scenario: A `ca_file` outside the config folder
    Given a `ca_file` that names a file outside `~/.config/ssh-secrets-mcp/`, links resolved
    Then the profile is bad

  @id-api-ca-file-tilde-other
  Scenario: A `ca_file` that starts with `~` in another form
    Given `ca_file` starts with `~` in any other form (`~other/ca.pem`, a quoted `"~"`)
    Then the profile is bad, and the error names the three forms
    And for `~other/ca.pem` in the API profile `example-host-2-app` the error is:
      """
      API profile 'example-host-2-app' is not usable: /Users/example-user/.config/ssh-secrets-mcp/config.yaml: api.example-host-2-app.ca_file: '~other/ca.pem' starts with ~ but not ~/; write ca_file as an absolute path, a path starting with ~/, or a path relative to /Users/example-user/.config/ssh-secrets-mcp. Fix the file and restart the MCP server.
      """

  @id-api-ca-file-empty
  Scenario: A `ca_file` with no value
    Given `ca_file` has no value (`ca_file:`, or an unquoted `ca_file: ~`, which YAML reads as no value)
    Then the profile is bad, also on an `http` base URL
    And the error says it is empty and names the three forms
    And for the API profile `example-host-2-app` the error is:
      """
      API profile 'example-host-2-app' is not usable: /Users/example-user/.config/ssh-secrets-mcp/config.yaml: api.example-host-2-app.ca_file: is empty (YAML reads a bare ~ as empty); write it as an absolute path, a path starting with ~/, or a path relative to /Users/example-user/.config/ssh-secrets-mcp. Fix the file and restart the MCP server.
      """

  @id-api-auth-bearer
  Scenario: `bearer` authentication
    The supported authentication of version 1 has one `auth.type` per way of sending the Credential: `id-api-auth-bearer`, `id-api-auth-header`, `id-api-auth-basic` and `id-api-auth-client-credentials`.

    Other authentication methods (the `password` grant, refresh tokens, session cookies) are added only when an API needs them.

    Given a `bearer` profile
    Then the entry holds the Credential, sent as `Authorization: Bearer <Credential>`

  @id-api-auth-header
  Scenario: `header` authentication
    For example, `auth: { type: header, name: X-API-Key, entry: … }`.

    Given a `header` profile
    Then the profile names the header (`name`), and the entry holds the Credential, sent as `<name>: <Credential>`

  @id-api-auth-header-reserved
  Scenario: A `header` profile that names `Authorization`, `Cookie` or `Host`
    Given a `header` profile whose `name` is `Authorization`, `Cookie` or `Host` (in any letter case)
    Then the profile is bad (see `id-config-bad-profile`)

  @id-api-auth-header-framing
  Scenario: A `header` profile that names a header that frames the request
    A Credential there would replace the body's type or length, or break the request.

    Given a `header` profile whose `name` is a header that controls how the request is framed or carried, in any letter case: `Content-Type`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `Upgrade`, `TE`, `Trailer` or `Expect`
    Then the profile is bad too

  @id-api-auth-basic
  Scenario: `basic` authentication
    For example, `auth: { type: basic, user: svc-reader, entry: … }`.

    Given a `basic` profile
    Then the profile names the user name (`user`), and the entry holds the password, sent as `Authorization: Basic base64(user:password)`

  @id-api-auth-basic-colon
  Scenario: A `basic` user name that contains `:`
    Basic auth separates the user name from the password with `:`.

    Given a `basic` profile whose `user` contains `:`
    Then the profile is bad

  @id-api-credential-header-character
  Scenario: A Credential with a character that an HTTP header cannot carry
    `basic` and `client_credentials` profiles can send any character: they encode the Credential.

    Given a `bearer` or `header` profile whose Credential holds a character that an HTTP header cannot carry, such as a control character or a character outside ASCII
    Then the call fails and nothing is sent
    And for the API profile `example-host-2-app` with the entry `example-user/example-host-2/api/example-host-2-app` the error is:
      """
      The Credential of API profile 'example-host-2-app' holds a character that an HTTP header cannot carry, so it cannot be sent. Nothing was sent. The Operator checks the first line of pass entry example-user/example-host-2/api/example-host-2-app.
      """

  @id-api-auth-client-credentials
  Scenario: `client_credentials` authentication
    Given a `client_credentials` profile (the OAuth2 grant)
    Then the MCP server trades the client secret stored in `pass` for an Access token at the profile's `token_path`
    And then it sends `Authorization: Bearer <Access token>`
    And no refresh token is used

  @id-api-token-through-forward
  Scenario: The token request goes through the forward
    See ADR 0003.

    Given a `client_credentials` profile needs an Access token
    Then the MCP server sends the token request itself, through the forward, like any API call

  @id-api-token-client-secret-basic
  Scenario: The client authenticates with `client_secret_basic`
    `client_secret_post` is added only when an API's provider needs it.

    Given a `client_credentials` profile needs an Access token
    Then the client authenticates with `client_secret_basic` only: `Authorization: Basic base64(urlencode(client_id):urlencode(secret))`, as RFC 6749 section 2.3.1 requires

  @id-api-token-memory-only
  Scenario: The Access token stays in memory
    Given the MCP server holds an Access token
    Then it stays in MCP server memory only, is never written to disk, and is never returned to the agent

  @id-api-token-expired
  Scenario: The Access token has expired
    Given a `client_credentials` profile
    When the Access token has expired
    Then the MCP server requests a new one before the call
    And expiry counts from when the token request was sent

  @id-api-token-no-expires-in
  Scenario: A token response without `expires_in`
    Given a `client_credentials` profile
    And its token response has no `expires_in`
    Then the Access token is used until the API answers 401

  @id-api-token-expires-in-wrong
  Scenario: A token response with a wrong `expires_in`
    A wrong value counts as no value, as in `id-api-token-no-expires-in`.

    Given a `client_credentials` profile
    And its token response has an `expires_in` that is 0, negative or not a number
    Then the Access token is used until the API answers 401

  @id-api-token-401-held
  Scenario: 401 to an Access token held from an earlier call
    Given the API answers 401 to an Access token held from an earlier call
    Then the MCP server requests a new one, once, and repeats the call once

  @id-api-token-401-fresh
  Scenario: 401 to an Access token fetched for this call
    A new Access token would not help.

    Given the API answers 401 to an Access token fetched for this call
    Then that 401 is the result

  @id-api-token-request-fails
  Scenario: The token request fails
    Given the token request fails
    Then the API call fails with the token endpoint's HTTP status
    And the response body is subject to `features/withheld.feature`

  @id-api-token-no-access-token
  Scenario: A successful token response without a usable `access_token`
    Given the token endpoint answers with success
    And the `access_token` in its response is missing, empty, not text, or holds a space or a character outside printable ASCII
    Then the API call fails, and the API request is not sent
    And for the API profile `example-host-2-keycloak` and the HTTP status 200 the error is:
      """
      The token endpoint of API profile 'example-host-2-keycloak' answered HTTP 200 without a usable access_token; its response is not shown.
      """

  @id-api-token-type-other
  Scenario: A successful token response with a `token_type` other than Bearer
    Letter case is ignored, and a missing `token_type` counts as Bearer.

    Given the token endpoint answers with success and a usable `access_token`
    And the `token_type` in its response is not `Bearer`
    Then the API call fails, and the API request is not sent
    And for the API profile `example-host-2-keycloak` and the HTTP status 200 the error is:
      """
      The token endpoint of API profile 'example-host-2-keycloak' answered HTTP 200 with a token_type other than Bearer; its response is not shown.
      """

  @id-api-agent-sets-only
  Scenario: What the agent can set
    Given an `api_get` or `api_write` call
    Then the agent sets only `path` (with its query string), and for `api_write` the method, the body and `Content-Type`
    And it cannot set any other header, so it cannot set, read or replace `Authorization` or `Cookie`

  @id-api-write-body-text
  Scenario: The body of `api_write` is text only
    Given an `api_write` call with a body
    Then the body is text only; binary request bodies are not supported

  @id-api-write-body-default-type
  Scenario: A body with no `content_type`
    Given an `api_write` call with a body and no `content_type`
    Then `Content-Type` is `application/json`

  @id-api-write-empty-body
  Scenario: An empty string is a body
    Given an `api_write` call whose body is an empty string
    Then it is a body

  @id-api-write-content-type-invalid
  Scenario: A `content_type` without a body, or outside printable ASCII
    Given an `api_write` call with `content_type` without a body, or with a character outside printable ASCII
    Then the call fails without sending anything

  @id-api-write-method
  Scenario: The methods of `api_write`
    Given an `api_write` call
    Then its `method` is exactly `POST`, `PUT`, `PATCH` or `DELETE`

  @id-api-write-method-get
  Scenario: `api_write` with `GET`
    Given an `api_write` call with the method `GET`
    Then the call fails, saying to use `api_get`

  @id-api-write-method-lower-case
  Scenario: `api_write` with a method in lower case
    Given an `api_write` call with a method in lower case
    Then it fails, giving the method in capitals

  @id-api-no-redirects
  Scenario: No redirects
    Given an `api_get` or `api_write` call
    Then the MCP server's HTTP client follows no redirects

  @id-api-http-https-only
  Scenario: Only `http` and `https` base URLs
    Given an API profile
    Then the MCP server's HTTP client accepts only `http` and `https` base URLs

  @id-api-base-url-bad
  Scenario: A `base_url` with a user name, password, query string or fragment
    Given a `base_url` with a user name or password, a query string or a fragment
    Then the profile is bad (see `id-config-bad-profile`)

  @id-api-base-url-path
  Scenario: A path in `base_url`
    Given a path in `base_url` (for example `http://localhost:8080/api`)
    Then it goes in front of every request's `path`

  @id-api-request-timeout
  Scenario: The timeout of an HTTP request
    Given an `api_get` or `api_write` call
    Then each HTTP request, including the token request, times out after 15 s

  @id-api-connection-vanished
  Scenario: The Connection vanished, and its sockets are still there
    A killed ssh master leaves its sockets behind. So after a request that failed, the MCP server asks the master with `ssh -O check`, as in `id-tools-exit-255-check`.

    Given an API profile whose forward is open
    When the ssh master of its Connection is killed, and its sockets stay
    Then the next `api_get` or `api_write` call on it fails, nothing is sent, and ssh does not log in again
    And the error on the API profile `example-host-2-app` is:
      """
      The Connection to 'example-host-2' vanished; the request to API profile 'example-host-2-app' was not sent, and ssh did not log in again. Call ssh_connect to open a new Connection.
      """
    And the Connection no longer counts as open
    And when the master is killed during the request, the error says `may not have been sent` instead of `was not sent`

  @id-api-timeout-connection-vanished
  Scenario: A request times out, and its Connection vanished
    The error does not say that one caused the other: the MCP server cannot know it.

    Given an `api_get` or `api_write` request timed out, and its Connection vanished
    Then for the API profile `example-host-2-app` at `http://localhost:8080` the error is:
      """
      The request to API profile 'example-host-2-app' (http://localhost:8080, as seen from 'example-host-2') timed out after 15 s, and the Connection to 'example-host-2' vanished. ssh did not log in again. Call ssh_connect to open a new Connection.
      """
    And for `api_write` it also says that the API may still have applied the change

  @id-api-request-aborted
  Scenario: The tool call is aborted
    Given an `api_get` or `api_write` call
    When the tool call is aborted
    Then the request is cancelled

  @id-api-write-may-have-applied
  Scenario: An `api_write` request fails after it may have reached the API
    Given an `api_write` request fails after it may have reached the API (it timed out, the connection dropped, or the Connection vanished)
    Then the error says the API may still have applied the change
    And it does not say so when the MCP server is sure that the request was not sent, for example when the check of the API's certificate failed, or when the request timed out or the connection dropped before that check was complete
    And in case of doubt, it says so

  @id-api-write-aborted-warning
  Scenario: An `api_write` call is aborted
    Given an `api_write` call is aborted
    Then MCP returns no result to the agent, so the tool's description carries the same warning as `id-api-write-may-have-applied`

  @id-api-request-fails-socket-unchecked
  Scenario: A request fails, and the control socket cannot be checked
    Given a request fails and the control socket of its Connection cannot be checked
    Then the error gives the request's own failure
    And it does not say the Connection vanished

  Rule: Path checks

    @id-api-path-bad
    Scenario: A `path` that does not start with `/`, or holds a control character or a space
      For example, `"/users\noutput = /home/example-user/.ssh/authorized_keys"` is refused.
      For example, `"@evil.example/"` is refused. Without the leading `/` it would make `http://localhost:8080@evil.example/` and send the request to another host; that is why the leading `/` is required.

      Given `path` does not start with `/`, or contains a control character (including a newline) or a space
      Then the call fails without sending anything

    @id-api-path-url-backstop
    Scenario: The built URL goes to another scheme, host or port
      This is a backstop: once `path` starts with `/`, no known input changes the host.

      Given the URL is built
      And its scheme, host or port does not equal those of `base_url`
      Then the call fails without sending anything

    @id-api-path-normalised
    Scenario: `path` is normalised before `deny_paths` are matched
      Many web servers treat `\` and `//` as `/`, so without this a path could get past `deny_paths` and still reach what they block.
      For example, with `deny_paths: ["/secrets/**"]`, `"/public/../secrets/x"`, `"/public/%2e%2e/secrets/x"` and `"//secrets//x"` are refused.

      Given an `api_get` or `api_write` call
      Then the MCP server normalises `path` before matching `deny_paths`, and sends the normalised path
      And it turns each `\` into `/`, merges repeated `/`, and resolves `..` and percent-encoded dots

    @id-api-deny-paths-agent-path
    Scenario: `deny_paths` match the agent's `path`
      Given a profile whose `base_url` has a path
      Then `deny_paths` match the agent's `path`, not a path that `base_url` puts in front of it

    @id-api-path-climbs
    Scenario: `..` would climb above the agent's `path`
      For example, `"/../users"`, `"/%2e%2e/users"` and `"//../users"` are refused, naming the path and what to remove; `"/a/../users"` is sent as `/users`.

      Given `..` would climb above the agent's `path`
      Then the call fails without sending anything, naming the path

    @id-api-path-climbs-base-url-path
    Scenario: `..` would climb, and `base_url` has a path
      Given `..` would climb above the agent's `path`
      And `base_url` has a path
      Then the error also names `base_url`, as written in the config file, and says nothing above it can be reached
      And with `base_url: http://localhost:8080/api`, for `"/../users"`, the error is:
        """
        path '/../users' climbs above '/' with '..'. The path is relative to the profile's base_url, http://localhost:8080/api, and nothing above it can be reached. Remove the '..' that climbs. Nothing was sent.
        """

    @id-api-path-encoded-slash
    Scenario: An encoded `/` or `\`
      Web servers disagree on what these mean.

      Given `path` or its query string contains an encoded `/` (`%2F`) or `\` (`%5C`), in any letter case
      Then the call fails without sending anything

    @id-api-deny-paths-globs
    Scenario: `deny_paths` entries are globs
      `deny_paths` is a second guard: a web server may read a path in a way that the MCP server does not know. The first guard is a Credential with few rights in the API.
      For example, with `deny_paths: ["/admin/realms/*/clients/*/client-secret"]`, `"/Admin/realms/master/clients/abc/client-secret/?x=1"` is refused, and `"/admin/realms/master/clients/abc"` is allowed.

      Given a `deny_paths` entry
      Then it is a glob, not a regular expression: only `*` and `**` are special
      And the pattern matches the whole normalised, percent-decoded path, without the query string

    @id-api-deny-paths-other-spellings
    Scenario: A path that web servers can read as another path
      Web servers disagree on what these mean, as in `id-api-path-encoded-slash`, so one could get past `deny_paths`. An API that needs such a path cannot be called there.
      For example, with `deny_paths: ["/secrets/**"]`, `"/secrets;v=1/x"`, `"/public/..;/secrets/x"`, `"/%2573ecrets/x"`, `"/secrets%20/x"`, `"/secrets./x"` and `"/secrets%00/x"` are refused.

      Given an API profile whose `deny_paths` is not empty
      And `path`, without its query string, holds a `;` (also as `%3B`), an encoded `%` (`%25`), an encoded control character, or a segment that ends with a space or a dot (also encoded), in any letter case
      Then the call fails without sending anything, naming what the path holds
      And with `deny_paths: []`, or in the query string, they are allowed

    @id-api-deny-paths-star
    Scenario: `*` in a `deny_paths` entry
      Given a `deny_paths` entry with `*`
      Then `*` matches within one path segment (never a `/`)

    @id-api-deny-paths-double-star
    Scenario: `**` in a `deny_paths` entry
      Given a `deny_paths` entry with `**`
      Then `**` matches any number of segments, including none, so `/admin/secrets/**` also blocks `/admin/secrets`

    @id-api-deny-paths-trailing-slash
    Scenario: A trailing `/`
      Given a `deny_paths` entry
      Then a trailing `/` is ignored, on the pattern and on the path

    @id-api-deny-paths-letter-case
    Scenario: Letter case in `deny_paths`
      Some web servers ignore letter case too.

      Given a `deny_paths` entry
      Then letter case is ignored

  Rule: Responses

    @id-api-response-result
    Scenario: The result of an API call
      Given an API response
      Then the result is the HTTP status, then the response body as text

    @id-api-response-error-status
    Scenario: A 4xx or 5xx status
      Given an API response with a 4xx or 5xx status
      Then the result is an error result

    @id-api-response-headers
    Scenario: Response headers never reach the agent
      Known limits: after a `201` or a `3xx` the agent does not see `Location`, and it does not see paging headers such as `Link`. Specific headers are returned only when an API needs them.

      Given an API response
      Then its headers never reach the agent

    @id-api-response-output-limits
    Scenario: The output limits of a response
      Given an API response
      Then its output limits are as for `ssh_run` (2000 lines / 50 KB to the agent, 1 MB in memory; see `id-run-output-limits`)

    @id-api-response-binary
    Scenario: A binary response
      Given a binary response
      Then the call fails and suggests `ssh_get` for files

    @id-api-response-withheld
    Scenario: A response that holds a Credential or Access token
      Given the response contains any form of a Credential or Access token used in that call
      Then it is withheld (see `features/withheld.feature`)
      And the forms checked are:
        | `auth.type`          | Forms                                                                                                  |
        | `bearer`             | the Credential                                                                                         |
        | `header`             | the Credential                                                                                         |
        | `basic`              | the password, and `base64(user:password)`                                                              |
        | `client_credentials` | the client secret, `base64(urlencode(client_id):urlencode(secret))`, and the Access token             |

    @id-api-response-withheld-urlencoded-secret
    Scenario: A response holds the client secret as the token request encodes it
      For example, the client secret `p@ss` comes back as `p%40ss`.

      Given a `client_credentials` profile
      And a response contains `urlencode(secret)` (see `id-api-token-client-secret-basic`)
      Then it is withheld as in `id-api-response-withheld`

    @id-api-response-withheld-spaces
    Scenario: A Credential with white space at its start or its end
      HTTP drops the white space around the value of a header, and a program may print the Credential without it.

      Given the Credential of an API profile has white space at its start or its end
      Then the check of `id-api-response-withheld` also looks for the Credential without that white space
      But it does not look for a Credential of white space only, which almost every response holds

    @id-api-response-withheld-covers
    Scenario: What the check covers
      Given an API call
      Then the check of `id-api-response-withheld` covers the response body and the error text, of both the token response and the API response

    @id-api-token-response-success
    Scenario: A successful token response
      Given a successful token response
      Then it never reaches the agent

    @id-api-token-response-failed
    Scenario: A failed token response
      Given a failed token response
      Then it reaches the agent only if it passes the check of `id-api-response-withheld`

    @id-api-token-response-failed-names-token
    Scenario: A failed token response that names a token
      The token can be in any part of such a response.

      Given a failed token response names an `access_token`, a `refresh_token` or an `id_token` in its status text or its body
      Then the error shows its HTTP status, and of its body only the texts of `error`, `error_description` and `error_uri`
      And the error shows only the status code when the status text or one of these fields can hold the token
      And the error ends with the name of the token, for example:
        """
        The rest of its response is not shown: it names an access_token.
        """
      And the API profile is not blocked

    @id-api-response-withheld-truncation
    Scenario: The truncation rule applies to every form
      Given a truncated response
      Then the truncation rule of `features/withheld.feature` applies to every form of `id-api-response-withheld`

    @id-api-profile-blocked
    Scenario: A response leaked a Credential or Access token
      Given a response leaked a Credential or Access token
      Then the call fails as in `features/withheld.feature`, and that API profile is blocked until the MCP server process restarts
      And every later call on it fails
      And for the API profile `example-host-2-keycloak` the error of a later call is:
        """
        API profile 'example-host-2-keycloak' is blocked after a leaked Credential or Access token, until the MCP server restarts.
        """
      And the SSH Connection stays open, and other profiles are not affected
