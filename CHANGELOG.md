# Changelog

## 0.1.0

- First cut: the gateway layer is split out from everything else, with New API as the reference
  implementation. Sign in with the site account, get a token automatically (reusing one by name
  when it already exists), and see models, quota and a four-check diagnostics page in the panel.
- The session is stored as an opaque `grant` in DSH's credential store, scoped per profile, with
  the pre-scoping reference adopted only after the gateway confirms the key belongs to the account.
- Context windows are never guessed: `/v1/models` carries nothing usable here, so an unknown model
  falls back to a configurable default and can be overridden per model in the panel. Over-claiming
  is the direction that breaks a long conversation.
- A password is refused outright on a non-loopback `http://` base rather than sent in the clear.
- Tests are offline and cover the framework: swap-ability of the gateway, token reuse, window
  resolution, session migration, and the route guards.
