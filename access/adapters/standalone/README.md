# Standalone adapter

For harnesses without the factory:

1. Read the app private key from the adopter's secrets manager (`SecretStore.get`) with the harness's workload identity.
2. Sign a JWT (issuer = app id, lifetime under 10 minutes) in memory.
3. Exchange it for an installation token scoped by `repositories` and `permissions`.
4. Refuse repos no registered product claims (`ProductRegistry`).
5. Cache the token in memory only until shortly before expiry. Never write it to disk, logs or model context.
6. Never ask for `administration`: the broker refuses it for every identity, so this adapter cannot create a repo.
   A person creates or picks the repo with their own GitHub sign-in (the factory's registration app).
7. After the product claims that repo, write
   `sdlc.yaml` as the first commit (`contents: write`), and record whether the Cody and Rev apps can see the repo.

Config the adopter supplies (in their own instance repo, never here): app ids per identity, installation ids per
org, the secret names. No values.
