# Standalone adapter

For harnesses without the factory:

1. Read the app private key from the adopter's secrets manager (`SecretStore.get`) with the harness's workload identity.
2. Sign a JWT (issuer = app id, lifetime under 10 minutes) in memory.
3. Exchange it for an installation token scoped by `repositories` and `permissions`.
4. Refuse repos no registered product claims (`ProductRegistry`).
5. Cache the token in memory only until shortly before expiry. Never write it to disk, logs or model context.

Config the adopter supplies (in their own instance repo, never here): app ids per identity, installation ids per
org, the secret names. No values.
