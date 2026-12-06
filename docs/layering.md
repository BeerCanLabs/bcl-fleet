# Layering: product, instance, harness, adopter

- **bcl-fleet (this repo):** the product. Process, skill contracts, access interface, harness contract.
- **agentic-sdlc:** the current implementation, coupled to the factory. Source for reuse (see reuse-audit.md).
- **submind-aws `config/sdlc-fleet/`:** the BCL instance (repos, agent ids, logins, models, board).
- **agent-factory:** the reference harness.
- **Other adopters (another company):** their own instance and harness in their own repos. Nothing of theirs
  comes into BeerCanLabs repos, and nothing BCL-instance-specific goes into this repo.

Test for any change: "Would a second adopter on a different harness need this?" Yes: it belongs here.
No: it belongs in an instance or harness repo.
