# DRAFT (Deployable Reference Architecture Framework)

Open question for Dale: for adopters other than Frontline, is DRAFT

1. a hard requirement for Thanos to deploy,
2. an optional add-on that gives a supported deploy path when present, or
3. a pointer/recommendation only?

Tradeoff: without something like DRAFT, `aws-deploy` (and later deploy skills) must handle a wider range of
deployment targets. Until decided, this directory holds no contract; `aws-deploy` takes an adopter-declared target.
