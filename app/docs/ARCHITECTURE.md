# Architecture: guest portal with optional administration

The source copies in `app` and `admin` are intentional. Both production images must be buildable from their own folder alone. Only tests may pull in sources from the other service. Apply shared changes to both copies. The comparison tests check five modules, including the intended database identity of each service.

The guest portal does not need the administration. The `admin` profile adds it. On a normal start Compose makes the administration wait for a healthy portal. This is not a permanent runtime dependency: manual single starts outside Compose, or with `--no-deps`, bypass the start order. A failure of the administration must never stop the portal.

Run before every release, from the project root: `python3 deploy/check-isolation.py --images` (Python 3, Node 22+, Docker with Compose). Without `--images` it only compares sources, checks the Dockerfile rules and validates both Compose models with test values. With `--images` it additionally builds the images separately and inspects the runtime images without network access. The check covers known admin secrets and code characteristics, not arbitrary new variable names. Always add new credentials to the test and to the environment separation as well. Never put real secrets into build contexts.

The standalone stack uses separate runtime roles. Start guests with `docker compose up -d guest-portal`; add administration with `docker compose --profile admin up -d` after configuring authentication.
