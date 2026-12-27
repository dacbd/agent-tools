# List the available recipes
default:
    @just --list

# Install dependencies
install:
    pnpm install

# Build every package, or one with what it depends on: `just build kubectl`
build package="*":
    pnpm --filter "@agent-tools/{{ package }}..." run --if-present build

# Run the unit tests of every package, or one
test package="*": (_dependencies package)
    pnpm --filter "@agent-tools/{{ package }}" run --if-present test

# Run the tests that need real services; what they need is downloaded on first use
test-integration package="*": (_dependencies package)
    pnpm --filter "@agent-tools/{{ package }}" --workspace-concurrency=1 run --if-present test:integration

# Check types
typecheck package="*": (_dependencies package)
    pnpm --filter "@agent-tools/{{ package }}" run typecheck

# Packages use the built versions of each other
_dependencies package="*":
    @pnpm --silent --filter "@agent-tools/{{ package }}^..." run --if-present build

# Check formatting and lint rules
lint:
    pnpm exec biome check .

# Fix formatting and whatever lint rules can be fixed automatically
fmt:
    pnpm exec biome check --write .

# Everything that should pass before committing
check: lint typecheck test test-integration

# Update the agent skills in .agents/skills to their latest versions
update-skills:
    npx --yes skills@1 update --project --yes
