@area-withheld
Feature: Withheld output
  As an Operator
  I want the MCP server to withhold every result that holds a Credential or Access token used in the call
  So that a Misled agent never gets a Credential or Access token from a result, not even by comparing its printed guesses with what comes back

  `ssh_connect` and `ssh_connect_root` meet this rule differently: they return no text that can come from the Host (see `id-connect-no-host-text`), because the MCP server does not hold the login password to search for.

  After a sudo leak the Connection is closed, unless only a file that `ssh_get_sudo` downloads holds the sudo password (see `id-sudo-password-exposed` and `id-sudo-get-file-holds-password`). After an API leak the API profile is blocked until the MCP server restarts (see `id-api-profile-blocked`).

  @id-withheld-result @approved
  Scenario: A result holds a Credential or Access token used in the call
    Given any result (output, response body, error text) contains any form of a Credential or Access token used in that call
    Then the MCP server returns none of it
    And the call fails with an error saying the output was withheld because it contained a Credential or Access token

  @id-withheld-no-placeholder @approved
  Scenario: No placeholder, and nothing removed silently
    Either would tell the agent which of its printed guesses is the Credential or Access token.

    Given any result contains any form of a Credential or Access token used in that call
    Then the Credential or Access token is never replaced by a placeholder or removed silently

  @id-withheld-truncated-suffix @approved
  Scenario: Truncated output that starts with a part of the Credential or Access token
    Given the output was truncated
    Then it is also withheld if it starts with a suffix of that Credential or Access token of at least 4 characters
