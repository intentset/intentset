---
markset: true
intentset:
  spec: '0.4'
  profile: intentset/verification/0.4
  id: TEST-ARCH-PYTHON
  type: verification
  title: The architecture check reads a Python codebase from its source and pyproject.toml, and runs none of it
  status: draft
  owner: maintainers
  visibility: public
  audiences: [engineering, product]
  revision: 1
  links:
    verifies: [BEH-ARCH-PYTHON]
  verification:
    method: automated
    locator: packages/architecture/test/units.test.ts
    selector: BEH-ARCH-PYTHON
---

# The architecture check reads a Python codebase from its source and pyproject.toml, and runs none of it

## Procedure

`pnpm test` runs these tests with node:test: every import form with its line, and nothing inside a string or comment; type-only and local imports by the block they are in; a module's own names and what makes a star import unlistable; dynamic imports and unreadable statements; source roots from `pyproject.toml`, the profile and the fallbacks, with `setup.py` noted; the TOML reader; and what the reader says of packages, entrypoints and rules. The conformance cases of tests/vsa.json whose names start with PYTHON or PY cover the portable rules on Python code, each resolution form and each unresolved form through the whole check, and are not tagged here. The selector is the behavior's ID, which the title of the group the tests are in carries.

- `packages/architecture/test/units.test.ts`: the group "BEH-ARCH-PYTHON: the Python reader"

## Expected result

Every test whose title carries `BEH-ARCH-PYTHON` passes.
