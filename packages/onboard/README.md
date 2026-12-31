# @botbadge/onboard

Local GitHub App manifest onboarding flow for BotBadge. Runs a loopback-only
`127.0.0.1` callback server with CSRF `state` validation, exchanges the
one-time manifest code with GitHub, validates the returned app metadata, and
never prints or renders the private key (PEM). Zero external runtime deps.

## License

[Apache License 2.0](LICENSE). The license covers the code, not the BotBadge name or logo: see [Trademarks](https://github.com/Project-Driver/botbadge/blob/main/TRADEMARKS.md).
